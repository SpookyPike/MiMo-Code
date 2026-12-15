#!/usr/bin/env python3
"""Version-controlled companion for local memory/history semantic indexes.

The process writes immutable generations and atomically switches a current pointer.
Incremental refresh re-embeds changed chunks and drops deleted/empty sources.
"""

from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
try:
    import fcntl
except ImportError:
    fcntl = None
import hashlib
import json
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import time
import uuid
import urllib.error
import urllib.request
from pathlib import Path

import numpy as np

# orjson parses the 45 MB trajectory metadata in 105 ms against json's 268 ms, and
# that parse is the largest cost left on the search path. Optional: the stdlib
# module is the fallback, so the tool still runs on a machine without the wheel.
try:
    import orjson
except ImportError:  # pragma: no cover - exercised by the fallback branch below
    orjson = None


def loads(data: str | bytes):
    return orjson.loads(data) if orjson is not None else json.loads(data)


def dumps(value) -> str:
    if orjson is not None:
        return orjson.dumps(value).decode()
    return json.dumps(value, ensure_ascii=False)

OLLAMA = os.environ.get("SEMINDEX_OLLAMA", "http://localhost:11434")
MODEL = os.environ.get("SEMINDEX_MODEL", "embeddinggemma2")
ROOT = Path(os.environ.get("SEMINDEX_HOME", Path.home() / ".local/share/semindex"))
# Сколько поколений хранить. Каждое поколение это ПОЛНЫЙ снапшот корпуса,
# поэтому история стоит одного полного копирования на каждый пересчёт.
KEEP_GENERATIONS = max(1, int(os.environ.get("SEMINDEX_KEEP_GENERATIONS", "1")))
DB = Path(os.environ.get("SEMINDEX_DB", Path.home() / ".local/share/mimocode/mimocode.db"))
MEMORY_DIR = Path(os.environ.get("SEMINDEX_MEMORY_DIR", Path.home() / ".local/share/mimocode/memory"))
LIT_ROOT = Path(os.environ["SEMINDEX_LIT_ROOT"]) if os.environ.get("SEMINDEX_LIT_ROOT") else None

QUERY_PREFIX = "task: search result | query: "
CHUNK_CHARS = 1200
CHUNK_OVERLAP = 150
MIN_CHUNK = 80
TRAJ_KINDS = ("user_text", "assistant_text", "summary_text", "compaction")
MAX_TRAJ_ROWS = 200_000
MAX_TRAJ_BODY_BYTES = 256 * 1024 * 1024
MAX_TRAJ_CHUNKS = 250_000
# Legacy search-index chunk ids (`<part>#<n>`) still name the same trajectory source.
LEGACY_CHUNK_ID = re.compile(r"^(.*)#\d+$")


# ── embeddings ───────────────────────────────────────────────────────────────


def embed(texts: list[str], batch: int = 64) -> np.ndarray:
    """Embed in batches, L2-normalised, so cosine is a plain dot product."""
    out: list[list[float]] = []
    for start in range(0, len(texts), batch):
        window = texts[start : start + batch]
        payload = json.dumps({"model": MODEL, "input": window}).encode()
        request = urllib.request.Request(
            f"{OLLAMA}/api/embed", data=payload, headers={"Content-Type": "application/json"}
        )
        for attempt in range(3):
            try:
                body = json.loads(urllib.request.urlopen(request, timeout=600).read())
                out.extend(body["embeddings"])
                break
            except (urllib.error.URLError, TimeoutError, KeyError) as error:
                if attempt == 2:
                    raise SystemExit(f"embedding failed at batch {start}: {error}")
                time.sleep(2 * (attempt + 1))
    vectors = np.asarray(out, dtype=np.float32)
    norms = np.linalg.norm(vectors, axis=1, keepdims=True)
    return vectors / np.clip(norms, 1e-9, None)


def embed_one(text: str) -> np.ndarray:
    return embed([QUERY_PREFIX + text])[0]


# ── chunking ─────────────────────────────────────────────────────────────────


def chunk(text: str) -> list[str]:
    """Split on paragraph boundaries, then hard-wrap anything still too long."""
    text = re.sub(r"\n{3,}", "\n\n", text.strip())
    if not text:
        return []
    parts: list[str] = []
    buffer = ""
    for block in text.split("\n\n"):
        if len(buffer) + len(block) + 2 <= CHUNK_CHARS:
            buffer = f"{buffer}\n\n{block}" if buffer else block
            continue
        if buffer:
            parts.append(buffer)
        if len(block) <= CHUNK_CHARS:
            buffer = block
            continue
        start = 0
        while start < len(block):
            parts.append(block[start : start + CHUNK_CHARS])
            start += CHUNK_CHARS - CHUNK_OVERLAP
        buffer = ""
    if buffer:
        parts.append(buffer)
    return [p for p in parts if len(p) >= MIN_CHUNK]


def title_of(meta: dict) -> str:
    for key in ("title", "path", "heading", "kind"):
        value = meta.get(key)
        if value:
            return str(value)[:160]
    return "untitled"


# ── sources ──────────────────────────────────────────────────────────────────
# Every collector yields (text, meta) where meta carries a stable `source` id and
# a `sig` signature. `update` keeps chunks whose sig is unchanged.


def docs_traj(since_ms: int | None, limit: int | None):
    """Session history, minus raw tool output (64% of the table and noise)."""
    connection = sqlite3.connect(f"file:{DB}?mode=ro", uri=True)
    try:
        connection.execute("begin")
        sql = (
            "select part_id, session_id, message_id, kind, time_created, body "
            "from history_fts where kind in (?,?,?,?) and length(body) >= 200"
        )
        params: list = list(TRAJ_KINDS)
        if since_ms:
            sql += " and time_created >= ?"
            params.append(since_ms)
        sql += " order by time_created"
        if limit:
            sql = f"select * from ({sql} desc limit {int(limit)}) order by time_created"
        else:
            sql += " limit ?"
            params.append(MAX_TRAJ_ROWS + 1)
        rows = connection.execute(sql, params).fetchall()
        if limit is None and len(rows) > MAX_TRAJ_ROWS:
            raise ValueError("trajectory reconciliation row bound exceeded")
        total_body_bytes = sum(len(row[5].encode("utf-8")) for row in rows)
        if total_body_bytes > MAX_TRAJ_BODY_BYTES:
            raise ValueError("trajectory reconciliation byte bound exceeded")
        source_rows = connection.execute(
            "select distinct part_id from history_fts where kind in (?,?,?,?) limit ?",
            (*TRAJ_KINDS, MAX_TRAJ_ROWS + 1),
        ).fetchall()
        if len(source_rows) > MAX_TRAJ_ROWS:
            raise ValueError("trajectory source reconciliation bound exceeded")
        sources = {row[0]: "present" for row in source_rows}
    finally:
        connection.close()

    return traj_items(rows), sources


def traj_items(rows: list[tuple]) -> list[tuple[str, dict]]:
    out: list[tuple[str, dict]] = []
    for part_id, session_id, message_id, kind, created, body in rows:
        for index, piece in enumerate(chunk(body)):
            if len(out) >= MAX_TRAJ_CHUNKS:
                raise ValueError("trajectory chunk reconciliation bound exceeded")
            out.append(
                (
                    piece,
                    {
                        "title": f"{kind} · {body[:70].replace(chr(10), ' ')}",
                        "source": part_id,
                        "sig": hashlib.sha1(piece.encode()).hexdigest()[:12],
                        "session_id": session_id,
                        "part_id": part_id,
                        "message_id": message_id,
                        "kind": kind,
                        "time": created,
                        "ordinal": index,
                    },
                )
            )
    return out


def docs_traj_parts(part_ids: list[str]) -> list[tuple[str, dict]]:
    """Targeted variant of docs_traj: only the named parts, without the reconciliation scan.

    A part absent from history_fts is not an error: it may not be indexable yet, and
    `update` treats the absence as "this source no longer contributes chunks".
    """
    if not part_ids:
        return []
    connection = sqlite3.connect(f"file:{DB}?mode=ro", uri=True)
    try:
        connection.execute("begin")
        rows: list[tuple] = []
        for start in range(0, len(part_ids), 500):
            window = part_ids[start : start + 500]
            placeholders = ",".join("?" * len(window))
            rows.extend(
                connection.execute(
                    "select part_id, session_id, message_id, kind, time_created, body "
                    f"from history_fts where part_id in ({placeholders}) "
                    "and kind in (?,?,?,?) and length(body) >= 200",
                    (*window, *TRAJ_KINDS),
                ).fetchall()
            )
    finally:
        connection.close()
    return traj_items(rows)


def file_sig(path: Path) -> str:
    stat = path.stat()
    return f"{stat.st_mtime_ns}:{stat.st_size}"


def docs_memory(limit: int | None, known: dict[str, str] | None = None):
    known = known or {}
    files: list[Path] = []
    def scan_error(error: OSError) -> None:
        raise error
    for directory, _, names in os.walk(MEMORY_DIR, onerror=scan_error):
        files.extend(Path(directory) / name for name in names if name.endswith(".md"))
    files.sort()
    if limit:
        files = files[-limit:]
    out: list[tuple[str, dict]] = []
    seen: dict[str, str] = {}
    for path in files:
        try:
            text = path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            # A failed read is not deletion. Fail the update and keep the last generation.
            raise
        sig = hashlib.sha256(text.encode("utf-8")).hexdigest()
        seen[str(path)] = sig
        if known.get(str(path)) == sig:
            continue
        out.extend(memory_items(path, text))
    return out, seen


def memory_items(path: Path, text: str) -> list[tuple[str, dict]]:
    heading = ""
    for line in text.splitlines():
        if line.startswith("#"):
            heading = line.lstrip("# ").strip()
            break
    out: list[tuple[str, dict]] = []
    for index, piece in enumerate(chunk(text)):
        out.append(
            (
                piece,
                {
                    "title": heading or path.name,
                    "path": str(path),
                    "source": str(path),
                    "sig": hashlib.sha1(piece.encode()).hexdigest()[:12],
                    "kind": "memory",
                    "ordinal": index,
                },
            )
        )
    return out


def docs_memory_paths(paths: list[str]) -> tuple[list[tuple[str, dict]], dict[str, str]]:
    """Targeted variant of docs_memory: only the named files, without the directory walk.

    A missing file yields no items and no signature, so `update` drops that source's
    chunks. A file that exists but cannot be read still fails the update, exactly as
    the full walk does.
    """
    out: list[tuple[str, dict]] = []
    seen: dict[str, str] = {}
    for raw in sorted(set(paths)):
        path = Path(raw)
        try:
            text = path.read_text(encoding="utf-8", errors="replace")
        except FileNotFoundError:
            continue
        except OSError:
            # A failed read is not deletion. Fail the update and keep the last generation.
            raise
        seen[str(path)] = hashlib.sha256(text.encode("utf-8")).hexdigest()
        out.extend(memory_items(path, text))
    return out, seen


def pdf_text(path: Path) -> str:
    try:
        return subprocess.run(
            # no -layout: two-column papers then read in reading order instead of
            # interleaving the columns into one line, which ruins retrieval snippets
            ["pdftotext", "-q", str(path), "-"],
            capture_output=True,
            text=True,
            timeout=120,
        ).stdout
    except (OSError, subprocess.TimeoutExpired):
        return ""


def docs_lit(limit: int | None, known: dict[str, str] | None = None):
    """PDFs and docs. Worktree copies are skipped, and a converted .md is dropped
    when the PDF it came from is indexed, so one paper yields one set of chunks."""
    if LIT_ROOT is None:
        raise ValueError("set SEMINDEX_LIT_ROOT to enable lit indexing")
    known = known or {}
    out: list[tuple[str, dict]] = []
    seen: dict[str, str] = {}
    pdfs = [
        path
        for path in sorted(LIT_ROOT.rglob("*.pdf"))
        if "/.worktrees/" not in str(path) and "/.git/" not in str(path)
    ]
    if limit:
        pdfs = pdfs[:limit]
    pending: list[Path] = []
    for path in pdfs:
        try:
            sig = file_sig(path)
            seen[str(path)] = sig
            if known.get(str(path)) == sig:
                continue  # unchanged: skip the expensive pdftotext pass
        except OSError:
            continue
        pending.append(path)
    # pdftotext is a subprocess per file, so the walk is I/O-bound: 198 library PDFs
    # take ~40 s one at a time and ~8 s with a handful of threads. pool.map keeps the
    # order, so the published chunk order does not depend on scheduling.
    if pending:
        with ThreadPoolExecutor(max_workers=min(8, os.cpu_count() or 1)) as pool:
            extracted = list(pool.map(pdf_text, pending))
        for path, text in zip(pending, extracted):
            # pdftotext separates pages with a form feed, so page attribution is free
            for page_number, page_text in enumerate(text.split("\f"), 1):
                for index, piece in enumerate(chunk(page_text)):
                    out.append(
                        (
                            piece,
                            {
                                "title": path.name,
                                "path": str(path),
                                "source": str(path),
                                "sig": hashlib.sha1(piece.encode()).hexdigest()[:12],
                                "kind": "pdf",
                                "page": page_number,
                                "ordinal": index,
                            },
                        )
                    )
    pdf_stems = {path.stem for path in pdfs}
    # `docs/` is always indexed. SEMINDEX_LIT_MD_DIRS adds colon-separated roots
    # relative to LIT_ROOT, for repositories that keep documentation beside the
    # code rather than under docs/ (flash/, hydro/docs/, .mimocode/skills/).
    md_roots = [LIT_ROOT / "docs"]
    extra_md = os.environ.get("SEMINDEX_LIT_MD_DIRS", "")
    if extra_md:
        md_roots += [LIT_ROOT / d.strip() for d in extra_md.split(":") if d.strip()]
    md_paths = set()
    for root in md_roots:
        if root.is_dir():
            md_paths.update(root.rglob("*.md"))
    for path in sorted(md_paths):
        if "/.worktrees/" in str(path):
            continue
        if path.stem in pdf_stems:
            # Marked, not merely skipped: an update must retire chunks this .md
            # had before its PDF arrived, and only the marker says "excluded"
            # rather than "the walk never got here".
            seen[str(path)] = SHADOWED
            continue  # duplicate of an indexed PDF
        try:
            sig = file_sig(path)
            seen[str(path)] = sig
            if known.get(str(path)) == sig:
                continue
            text = path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        for index, piece in enumerate(chunk(text)):
            out.append(
                (
                    piece,
                    {
                        "title": path.name,
                        "path": str(path),
                        "source": str(path),
                        "sig": hashlib.sha1(piece.encode()).hexdigest()[:12],
                        "kind": "doc",
                        "ordinal": index,
                    },
                )
            )
    return out, seen


COLLECTORS = {"traj": docs_traj, "memory": docs_memory}
if LIT_ROOT is not None:
    COLLECTORS["lit"] = docs_lit


def collect(
    corpus: str,
    since_ms: int | None = None,
    limit: int | None = None,
    known: dict[str, str] | None = None,
):
    if corpus == "traj":
        return docs_traj(since_ms, limit)
    return COLLECTORS[corpus](limit, known)


# ── storage ──────────────────────────────────────────────────────────────────


def paths(corpus: str, flat: bool = False) -> tuple[Path, Path, Path]:
    """Resolve the current generation, or the legacy flat files with flat=True."""
    ROOT.mkdir(parents=True, exist_ok=True)
    pointer = ROOT / f"{corpus}.current"
    # flat-файлы это легаси: их писал старый код. Если их нет, --flat просто
    # читает текущее поколение, чтобы флаг не ломался после чистки.
    flat_vectors = ROOT / f"{corpus}.npy"
    if pointer.exists() and (not flat or not flat_vectors.exists()):
        generation = pointer.read_text().strip()
        if not re.fullmatch(r"[a-f0-9]{32}", generation):
            raise ValueError("invalid current generation pointer")
        base = ROOT / "generations" / corpus / generation
        return base / f"{corpus}.npy", base / f"{corpus}.json", base / f"{corpus}.manifest.json"
    return (
        ROOT / f"{corpus}.npy",
        ROOT / f"{corpus}.json",
        ROOT / f"{corpus}.manifest.json",
    )


class Texts:
    """Chunk bodies, kept out of the metadata file and read one chunk at a time.

    Every search and every update parses the metadata, so carrying the bodies inside
    it made the cheap paths pay for the expensive one: a five-hit search parsed 30 MB
    of text (207 MB across `search all`) to print five of them. The bodies now sit in
    one concatenated blob beside an offset table, and a caller reads only what it
    shows.
    """

    def __init__(self, blob: Path, offsets: np.ndarray):
        self.blob, self.offsets = blob, offsets
        # Opened now, not on first use: an update that publishes a new generation
        # prunes the one it replaced, and an open handle keeps these bytes alive.
        self.stream = blob.open("rb")

    def __len__(self) -> int:
        return max(0, len(self.offsets) - 1)

    def __getitem__(self, index: int) -> str:
        start, end = int(self.offsets[index]), int(self.offsets[index + 1])
        self.stream.seek(start)
        return self.stream.read(end - start).decode("utf-8")

    def all(self) -> list[str]:
        self.stream.seek(0)
        data = self.stream.read()
        return [data[int(start):int(end)].decode("utf-8")
                for start, end in zip(self.offsets[:-1], self.offsets[1:])]


def load_texts(corpus: str, pinned: tuple[Path, Path, Path] | None = None,
               flat: bool = False) -> Texts | None:
    """The body blob, or None for a generation published before bodies moved out."""
    for attempt in (0, 1):
        vector_path = (pinned[0] if pinned else paths(corpus, flat)[0])
        blob, table = vector_path.parent / f"{corpus}.text", vector_path.parent / f"{corpus}.text.npy"
        if not (blob.exists() or table.exists()):
            return None
        try:
            offsets = np.load(table, allow_pickle=False, mmap_mode="r")
            if offsets.dtype != np.int64 or offsets.ndim != 1:
                raise ValueError("text offset table mismatch")
            return Texts(blob, offsets)
        except (FileNotFoundError, ValueError):
            # An update prunes the generation it replaced; if that landed between the
            # metadata read and here, the pointer already names the new one.
            if attempt or pinned:
                raise
    raise ValueError("body blob unavailable")


def validate_generation(corpus: str, vector_path: Path, meta_path: Path, manifest_path: Path,
                        vectors: np.ndarray, rows: int) -> None:
    """The guards every read of a generation must pass, cached or parsed.

    `search_index` reaches the vectors without going through `load()`, so this stands
    on its own: a tampered, truncated, writable or protocol-mismatched generation has
    to raise on the fast path exactly as it does on the slow one.
    """
    if vectors.dtype != np.float32 or vectors.ndim != 2 or vectors.shape != (rows, 768):
        raise ValueError("index shape or dtype mismatch")
    if not manifest_path.exists():
        return
    manifest = json.loads(manifest_path.read_text())
    if manifest.get("semantic_protocol") != 1:
        return
    if (manifest.get("model") != MODEL or manifest.get("dimension") != 768 or
        manifest.get("dtype") != "float32" or manifest.get("normalization") != "l2" or
        manifest.get("document_prefix") != "title-text-v1" or
        manifest.get("query_prefix") != "task-search-v1" or
        manifest.get("chunker") != "semindex-chars-1200-150-v1"):
        raise ValueError("index protocol mismatch")
    sealed = [vector_path, meta_path]
    sealed += [p for p in (vector_path.parent / f"{corpus}.text",
                           vector_path.parent / f"{corpus}.text.npy") if p.exists()]
    for path in sealed:
        expected = manifest.get("file_stats", {}).get(path.name, {})
        actual = path.stat()
        # Identity is content, not the inode. A copy, a restore or a chmod
        # changes inode, ctime and mtime without touching a byte, and keying
        # on them freezes the corpus for good: every later run reads a
        # generation whose recorded stats can never match again, so no run
        # can ever publish a fresh one. Size still catches truncation or a
        # foreign file, and a writable file still means "not sealed".
        if expected.get("size") is not None and expected["size"] != actual.st_size:
            raise ValueError(f"generation file size changed: {path.name} {expected['size']} != {actual.st_size}")
        if actual.st_mode & 0o222:
            raise ValueError(f"generation file is writable: {path.name} {oct(actual.st_mode & 0o777)}")


def load(corpus: str, pinned: tuple[Path, Path, Path] | None = None,
         flat: bool = False, with_text: bool = False) -> tuple[np.ndarray, list[dict]]:
    vector_path, meta_path, manifest_path = pinned if pinned else paths(corpus, flat)
    if not vector_path.exists():
        raise SystemExit(f"no index for {corpus}; run: semindex build {corpus}")
    # mmap keeps a 324 MB trajectory matrix out of the heap; nothing writes through it.
    vectors, meta = np.load(vector_path, allow_pickle=False, mmap_mode="r"), loads(meta_path.read_bytes())
    validate_generation(corpus, vector_path, meta_path, manifest_path, vectors, len(meta))
    if with_text:
        bodies = load_texts(corpus, pinned, flat)
        if bodies is not None:
            if len(bodies) != len(meta):
                raise ValueError("text blob does not match the metadata")
            for item, body in zip(meta, bodies.all()):
                item["text"] = body
    return vectors, meta


META_CACHE_PROTOCOL = 1

# Everything a cache directory must hold before it can be trusted: the per-corpus
# arrays, then the two shared files that carry no corpus prefix.
META_CACHE_SUFFIXES = ("meta", "meta.npy", "kind.npy", "time.npy", "source.npy", "path.npy")
META_CACHE_NAMES = ("strings.json", "ready.json")


def _meta_cache_ready(directory: Path, corpus: str, meta_path: Path) -> bool:
    """Whether `directory` was built from exactly this metadata file, and is complete."""
    try:
        if any(not (directory / f"{corpus}.{suffix}").exists() for suffix in META_CACHE_SUFFIXES):
            return False
        if any(not (directory / name).exists() for name in META_CACHE_NAMES):
            return False
        ready = loads((directory / "ready.json").read_bytes())
        chunks = len(np.load(directory / f"{corpus}.meta.npy", allow_pickle=False, mmap_mode="r")) - 1
        size = meta_path.stat().st_size
    except (OSError, ValueError):
        return False
    return (ready.get("protocol") == META_CACHE_PROTOCOL
            and ready.get("chunks") == chunks
            and ready.get("meta_size") == size)


def derive_meta_cache(corpus: str, vector_path: Path, meta_path: Path,
                      root: Path | None = None) -> Path:
    """Build the row-addressable cache for one generation, once, and return its directory.

    The generation name is unique per publication, so a cache directory belongs to
    exactly the generation it was built from and nothing needs invalidating when the
    pointer moves. `ready.json` re-checks the metadata size for the remaining case,
    a generation republished under a name that already has a cache.
    """
    directory = (ROOT if root is None else root) / ".meta-cache" / corpus / vector_path.parent.name
    if _meta_cache_ready(directory, corpus, meta_path):
        return directory

    meta = loads(meta_path.read_bytes())
    kinds = sorted({str(item.get("kind") or "") for item in meta})
    sources = sorted({str(item.get("source") or "") for item in meta})
    paths = sorted({str(item.get("path") or "") for item in meta})
    columns = (
        ("kind", kinds, [str(item.get("kind") or "") for item in meta]),
        ("source", sources, [str(item.get("source") or "") for item in meta]),
        ("path", paths, [str(item.get("path") or "") for item in meta]),
    )
    documents = [dumps(item).encode() for item in meta]
    offsets = np.zeros(len(documents) + 1, dtype=np.int64)
    offsets[1:] = np.cumsum([len(document) for document in documents])

    staging = directory.with_name(f"{vector_path.parent.name}.staging-{os.getpid()}")
    shutil.rmtree(staging, ignore_errors=True)
    # A build that died mid-write leaves its staging directory behind under a different
    # pid; sweep only ones old enough that no live build can still own them.
    for stale in directory.parent.glob(f"{vector_path.parent.name}.staging-*"):
        try:
            if time.time() - stale.stat().st_mtime > 600:
                shutil.rmtree(stale, ignore_errors=True)
        except OSError:
            continue
    staging.mkdir(parents=True)
    (staging / f"{corpus}.meta").write_bytes(b"".join(documents))
    np.save(staging / f"{corpus}.meta.npy", offsets)
    # A chunk without a timestamp stores 0, which `mask` reads as "cannot be excluded".
    np.save(staging / f"{corpus}.time.npy",
            np.fromiter((int(item.get("time") or 0) for item in meta), dtype=np.int64, count=len(meta)))
    for name, names, values in columns:
        table = {value: index for index, value in enumerate(names)}
        np.save(staging / f"{corpus}.{name}.npy",
                np.fromiter((table[value] for value in values), dtype=np.uint32, count=len(values)))
    (staging / "strings.json").write_bytes(
        dumps({"kinds": kinds, "sources": sources, "paths": paths}).encode())
    (staging / "ready.json").write_bytes(dumps({
        "protocol": META_CACHE_PROTOCOL,
        "chunks": len(meta),
        "meta_size": meta_path.stat().st_size,
    }).encode())
    directory.parent.mkdir(parents=True, exist_ok=True)
    shutil.rmtree(directory, ignore_errors=True)
    try:
        os.replace(staging, directory)
    except OSError:
        # Another process published the same generation's cache first.
        shutil.rmtree(staging, ignore_errors=True)
        if not _meta_cache_ready(directory, corpus, meta_path):
            raise
    return directory


class MetaIndex:
    """Chunk metadata read one row at a time, with the filter columns already decoded.

    `traj` holds 120k chunks, so parsing its 45 MB metadata JSON to print eight hits
    cost 123 ms on every search, while the vectors themselves mapped in 0.2 ms. Rows
    now sit in one blob beside an offset table, the layout `Texts` already uses for
    bodies, and the columns a filter reads are separate arrays, so a search parses
    only the rows it returns.
    """

    def __init__(self, directory: Path, corpus: str) -> None:
        self.corpus = corpus
        # Opened now, not on first use: a later publication prunes the generation this
        # cache describes, and an open handle keeps these bytes alive.
        self.stream = (directory / f"{corpus}.meta").open("rb")
        self.offsets = np.load(directory / f"{corpus}.meta.npy", allow_pickle=False, mmap_mode="r")
        self.kind = np.load(directory / f"{corpus}.kind.npy", allow_pickle=False, mmap_mode="r")
        self.time = np.load(directory / f"{corpus}.time.npy", allow_pickle=False, mmap_mode="r")
        self.source = np.load(directory / f"{corpus}.source.npy", allow_pickle=False, mmap_mode="r")
        self.path = np.load(directory / f"{corpus}.path.npy", allow_pickle=False, mmap_mode="r")
        table = loads((directory / "strings.json").read_bytes())
        self.kinds: list[str] = table["kinds"]
        self.sources: list[str] = table["sources"]
        self.paths: list[str] = table["paths"]
        self._kind_code = {name: index for index, name in enumerate(self.kinds)}
        self._source_code = {name: index for index, name in enumerate(self.sources)}

    def __len__(self) -> int:
        return max(0, len(self.offsets) - 1)

    def row(self, index: int) -> dict:
        start, end = int(self.offsets[index]), int(self.offsets[index + 1])
        self.stream.seek(start)
        return loads(self.stream.read(end - start))

    def rows(self, indices) -> list[dict]:
        return [self.row(int(index)) for index in indices]

    def mask(self, kind: str | None = None, since_ms: int | None = None,
             path_prefixes: tuple[str, ...] | None = None) -> np.ndarray | None:
        """`search_mask`'s rule, read from the columns instead of the rows."""
        if not kind and not since_ms and not path_prefixes:
            return None
        keep = np.ones(len(self), dtype=bool)
        if kind:
            code = self._kind_code.get(str(kind))
            if code is None:
                return np.zeros(len(self), dtype=bool)
            keep &= self.kind == code
        if since_ms:
            # A chunk without a timestamp cannot be excluded by `since`.
            keep &= (self.time == 0) | (self.time >= since_ms)
        if path_prefixes:
            wanted = [index for index, path in enumerate(self.paths)
                      if path.startswith(tuple(path_prefixes))]
            if not wanted:
                return np.zeros(len(self), dtype=bool)
            keep &= np.isin(self.path, np.asarray(wanted, dtype=self.path.dtype))
        return keep

    def where_source(self, allowed) -> np.ndarray:
        """Row indices whose `source` is one of `allowed`, in corpus order."""
        codes = [self._source_code[str(name)] for name in allowed if str(name) in self._source_code]
        if not codes:
            return np.empty(0, dtype=np.int64)
        return np.flatnonzero(np.isin(self.source, np.asarray(codes, dtype=self.source.dtype)))


def cached_meta(corpus: str, vector_path: Path, meta_path: Path,
                expected: int | None = None, root: Path | None = None) -> "MetaIndex | None":
    """Row-addressable metadata for this generation, or None when it cannot be used.

    A cache that cannot be built or read is removed rather than left in place, so the
    next call rebuilds it instead of paying the JSON parse on every search from here on.
    """
    directory = (ROOT if root is None else root) / ".meta-cache" / corpus / vector_path.parent.name
    try:
        meta = MetaIndex(derive_meta_cache(corpus, vector_path, meta_path, root), corpus)
        if expected is not None and len(meta) != expected:
            raise ValueError(f"cache holds {len(meta)} rows, the vectors hold {expected}")
        return meta
    except (OSError, ValueError, KeyError) as error:
        shutil.rmtree(directory, ignore_errors=True)
        print(f"metadata cache unavailable for {corpus} ({error}); parsing the JSON", file=sys.stderr)
        return None


def search_index(corpus: str, flat: bool = False) -> tuple[np.ndarray, "MetaIndex | list[dict]"]:
    """Vectors plus row-addressable metadata, for the search path only.

    Falls back to the whole parsed metadata when the cache cannot be built or read,
    so a cache failure costs speed and never correctness.
    """
    vector_path, meta_path, manifest_path = paths(corpus, flat)
    if not vector_path.exists():
        raise SystemExit(f"no index for {corpus}; run: semindex build {corpus}")
    vectors = np.load(vector_path, allow_pickle=False, mmap_mode="r")
    meta = cached_meta(corpus, vector_path, meta_path, expected=len(vectors))
    if meta is None:
        return load(corpus, flat=flat)
    validate_generation(corpus, vector_path, meta_path, manifest_path, vectors, len(meta))
    return vectors, meta


def meta_row(meta, index: int) -> dict:
    """One metadata row, from a MetaIndex or from the fully parsed list."""
    return meta.row(index) if isinstance(meta, MetaIndex) else meta[index]


def _dir_bytes(path: Path) -> int:
    total = 0
    for root, _dirs, files in os.walk(path):
        for name in files:
            try:
                total += os.lstat(os.path.join(root, name)).st_size
            except OSError:
                pass
    return total


def _chmod_tree(path: Path) -> None:
    """Поколения публикуются с правами 0500/0400, удалять их так нельзя."""
    for root, dirs, files in os.walk(path):
        for name in dirs + files:
            try:
                os.chmod(os.path.join(root, name), 0o700)
            except OSError:
                pass
    try:
        os.chmod(path, 0o700)
    except OSError:
        pass


def prune_generations(corpus: str, keep: int | None = None,
                      dry_run: bool = False) -> tuple[int, int]:
    """Удалить все поколения корпуса, кроме текущего.

    Каждое поколение это полный снапшот всего корпуса, а не дельта, поэтому
    история стоит одного полного копирования на каждый пересчёт. Читается
    только то поколение, на которое указывает `*.current`: paths() резолвит
    корпус через указатель, старые снапшоты недостижимы, если не пиновать их
    по имени. Возвращает (сколько удалено, сколько байт освобождено).
    """
    if keep is None:
        keep = KEEP_GENERATIONS
    keep = max(1, keep)
    root = ROOT / "generations" / corpus
    if not root.is_dir():
        return (0, 0)
    pointer = ROOT / f"{corpus}.current"
    current = pointer.read_text().strip() if pointer.exists() else ""
    entries = []
    for entry in root.iterdir():
        if not entry.is_dir() or not re.fullmatch(r"[a-f0-9]{32}", entry.name):
            continue
        try:
            mode = entry.stat().st_mode
        except OSError:
            continue
        # Промежуточный каталог записи создаётся как 0700 и права записи владельца
        # сохраняет; опубликованное поколение chmod-ится в 0500 (старые версии
        # ставили 0555). Поэтому признак staging это бит записи владельца, а не
        # «есть права у группы»: иначе поколения от старых версий не удаляются.
        if mode & 0o200:
            continue
        entries.append(entry)
    entries.sort(key=lambda item: item.stat().st_mtime, reverse=True)
    others = [entry for entry in entries if entry.name != current]
    keep_others = keep - 1
    if current and not any(entry.name == current for entry in entries):
        # указатель битый: не вычищаем всё, оставляем самое свежее как запас
        keep_others = max(keep_others, 1)
    removed = freed = 0
    for entry in others[keep_others:]:
        # The generation's metadata cache is derived state for that exact publication,
        # so it goes with it rather than lingering as an orphan.
        cache = ROOT / ".meta-cache" / corpus / entry.name
        freed += _dir_bytes(entry) + _dir_bytes(cache)
        if not dry_run:
            _chmod_tree(entry)
            shutil.rmtree(entry, ignore_errors=True)
            shutil.rmtree(cache, ignore_errors=True)
        removed += 1
    return (removed, freed)


def duplicate_chunks(meta: list[dict]) -> int:
    """How many rows repeat a (source, sig) pair already present earlier in `meta`.

    The generation is keyed by that pair, so a repeat is a second copy of one chunk:
    the chunker emits it when a body repeats a block (a running header, a pasted
    log), and every later run would then keep both copies forever.
    """
    seen = set()
    repeats = 0
    for item in meta:
        key = (item.get("source"), item.get("sig"))
        if key in seen:
            repeats += 1
            continue
        seen.add(key)
    return repeats


def unique_chunks(vectors: np.ndarray, meta: list[dict]) -> tuple[np.ndarray, list[dict]]:
    """Drop repeated (source, sig) rows, keeping the first and its vector."""
    keep = []
    seen = set()
    for item in meta:
        key = (item.get("source"), item.get("sig"))
        keep.append(key not in seen)
        seen.add(key)
    if all(keep):
        return vectors, meta
    mask = np.array(keep, dtype=bool)
    return vectors[mask], [item for item, kept in zip(meta, keep) if kept]


def bodies_inline(corpus: str) -> bool:
    """True while the installed helper still expects bodies inside the metadata.

    The harness reads `semindex-semantic.py` from the build it is running, and that
    copy takes `text` out of `<corpus>.json`. Publishing a split generation from this
    checkout would make it silently return no hits, and the older writer — which knows
    nothing about a sidecar — would republish a metadata file whose bodies it dropped.
    So `memory` and `traj` keep the bodies inline until the installed helper is the one
    that knows the blob; `lit` is read only by this CLI and splits immediately.
    """
    if corpus not in ("memory", "traj"):
        return False
    helper = os.environ.get("MIMOCODE_SEMINDEX_HELPER")
    if not helper:
        return False
    try:
        source = Path(helper).read_text(encoding="utf-8", errors="replace")
    except OSError:
        return True
    return "def bodies_of(" not in source


def save(corpus: str, vectors: np.ndarray, meta: list[dict], extra: dict) -> None:
    if vectors.dtype != np.float32 or vectors.ndim != 2 or vectors.shape != (len(meta), 768):
        raise ValueError("invalid vector matrix")
    before_dedupe = len(meta)
    vectors, meta = unique_chunks(vectors, meta)
    if len(meta) != before_dedupe:
        print(f"dropped {before_dedupe - len(meta)} duplicate chunk(s) from {corpus}")
    if not np.isfinite(vectors).all():
        raise ValueError("non-finite vector matrix")
    if len(vectors) and not np.allclose(np.linalg.norm(vectors, axis=1), 1.0, atol=0.015):
        raise ValueError("vectors are not normalized")
    generation = uuid.uuid4().hex
    generations_root = ROOT / "generations"
    generation_root = ROOT / "generations" / corpus
    generations_root.mkdir(parents=True, exist_ok=True)
    fsync_path(ROOT, directory=True)
    generation_root.mkdir(exist_ok=True)
    fsync_path(generations_root, directory=True)
    # The generation name is unique and invisible until the atomic current pointer swap.
    stage = generation_root / generation
    # Keep unpublished files private too: staging may contain historical text.
    stage.mkdir(mode=0o700)
    vector_path, meta_path = stage / f"{corpus}.npy", stage / f"{corpus}.json"
    blob_path, table_path = stage / f"{corpus}.text", stage / f"{corpus}.text.npy"
    manifest_path = stage / f"{corpus}.manifest.json"
    np.save(vector_path, vectors)
    # The bodies leave the metadata here: one concatenated UTF-8 blob and an offset
    # table, so a search or an update parses ids and paths only.
    bodies = [item.pop("text", "") for item in meta]
    split = not bodies_inline(corpus)
    if split:
        encoded = [body.encode("utf-8") for body in bodies]
        offsets = np.zeros(len(encoded) + 1, dtype=np.int64)
        offsets[1:] = np.cumsum([len(body) for body in encoded])
        blob_path.write_bytes(b"".join(encoded))
        np.save(table_path, offsets)
    else:
        for item, body in zip(meta, bodies):
            item["text"] = body
    meta_path.write_text(json.dumps(meta, ensure_ascii=False))
    artefacts = (vector_path, meta_path) + ((blob_path, table_path) if split else ())
    for path in artefacts:
        path.chmod(0o400)
        fsync_path(path)
    model_digest = extra.get("model_digest") or resident_model_digest()
    manifest = {
        "corpus": corpus,
        "model": MODEL,
        "chunks": len(meta),
        "built_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
        "bytes": int(vectors.nbytes),
        "semantic_protocol": 1,
        "generation": generation,
        "model_digest": model_digest,
        "dimension": 768,
        "dtype": "float32",
        "normalization": "l2",
        "document_prefix": "title-text-v1",
        "query_prefix": "task-search-v1",
        "chunker": "semindex-chars-1200-150-v1",
        **extra,
    }
    manifest["provenance"] = {path.name: file_digest(path) for path in artefacts}
    manifest["file_stats"] = {path.name: {"size": path.stat().st_size, "mtime_ns": path.stat().st_mtime_ns,
                                          "ctime_ns": path.stat().st_ctime_ns, "inode": path.stat().st_ino,
                                          "mode": path.stat().st_mode & 0o777} for path in artefacts}
    manifest_path.write_text(json.dumps(manifest, indent=1))
    for name in [manifest_path.name]:
        (stage / name).chmod(0o400)
    stage.chmod(0o500)
    fsync_path(manifest_path)
    fsync_path(stage, directory=True)
    fsync_path(generation_root, directory=True)
    fsync_path(generations_root, directory=True)
    fsync_path(ROOT, directory=True)
    pointer_tmp = ROOT / f"{corpus}.current.{uuid.uuid4().hex}.tmp"
    with pointer_tmp.open("w") as pointer_file:
        pointer_file.write(generation)
        pointer_file.flush()
        os.fsync(pointer_file.fileno())
    os.replace(pointer_tmp, ROOT / f"{corpus}.current")
    fsync_path(ROOT, directory=True)
    print(f"published {corpus} generation ({vectors.nbytes / 1e6:.1f} MB), {len(meta)} chunks")
    removed, freed = prune_generations(corpus)
    if removed:
        print(f"pruned {removed} old {corpus} generation(s), freed {freed / 1e9:.2f} GB")


def file_digest(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def fsync_path(path: Path, directory: bool = False) -> None:
    flags = os.O_RDONLY | (getattr(os, "O_DIRECTORY", 0) if directory else 0)
    descriptor = os.open(path, flags)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def resident_model_digest() -> str:
    request = urllib.request.Request(f"{OLLAMA.rstrip('/')}/api/tags")
    with urllib.request.urlopen(request, timeout=2.0) as response:
        tags = json.loads(response.read(1_000_000))
    def canonical(value: str) -> str:
        final_component = value.rsplit("/", 1)[-1]
        return value if ":" in final_component else f"{value}:latest"
    wanted = canonical(MODEL)
    matches = [item for item in tags.get("models", [])
               if canonical(str(item.get("name", item.get("model", "")))) == wanted]
    if len(matches) != 1:
        raise ValueError("resident model tag is missing or ambiguous")
    value = matches[0].get("digest")
    if not isinstance(value, str) or not value:
        raise ValueError("resident model digest unavailable")
    return value


def embed_items(items: list[tuple[str, dict]], label: str) -> np.ndarray:
    texts = [f"title: {title_of(meta)} | text: {piece}" for piece, meta in items]
    started = time.time()
    vectors = embed(texts)
    elapsed = time.time() - started
    print(f"embedded {len(texts)} {label} chunks in {elapsed:.1f}s ({len(texts) / elapsed:.1f}/s)")
    return vectors


def build(corpus: str, limit: int | None) -> None:
    print(f"collecting {corpus}…", flush=True)
    model_digest = resident_model_digest()
    items, seen = collect(corpus, limit=limit)
    if not items:
        raise SystemExit("nothing collected")
    print(f"{len(items)} chunks collected", flush=True)
    vectors = embed_items(items, corpus)
    if resident_model_digest() != model_digest:
        raise ValueError("resident embedding model changed during build")
    meta = [{**m, "chunk": hashlib.sha1(p.encode()).hexdigest()[:12], "text": p} for p, m in items]
    extra: dict = {"files": seen, "model_digest": model_digest}
    if corpus == "traj":
        extra["watermark"] = max((m["time"] for _, m in items), default=0)
    save(corpus, vectors, meta, extra)


SHADOWED = ""  # a source the collector saw and deliberately left out of the corpus


def source_vanished(source: str, seen: dict[str, str] | None) -> bool:
    """True when a source is no longer part of the corpus.

    A source the scan did not reach is only gone when the file is gone too: a
    directory walk returns FEWER paths and no error when a mount hiccups (a
    spinning disk, a fuseblk/NTFS mount, a network share), because `Path.rglob`
    swallows the OSError. Absence from the scan alone is therefore
    indistinguishable from a deletion, and treating it as one silently drops
    that part of the corpus from the published generation.
    """
    if seen is None:
        return False
    if source in seen:
        return seen[source] == SHADOWED
    return not Path(source).exists()


def update(corpus: str, sources: list[str] | None = None, drops: list[str] | None = None) -> None:
    """Re-embed only chunks whose source changed; drop the ones that vanished.

    `processed` is the set of sources this run actually re-read. A chunk survives
    when its source was not re-read (or was re-read and still yields the same
    text), and when the source still exists on disk for file-backed corpora.

    With `sources` the run is targeted: only those sources are re-read and only
    their chunks can disappear. Absence of any other source proves nothing, so a
    targeted run never prunes the rest of the generation. `drops` names sources
    the caller knows were removed.
    """
    vector_path, meta_path, manifest_path = paths(corpus)
    if not vector_path.exists():
        if (ROOT / f"{corpus}.current").exists():
            raise ValueError(f"{corpus}: published generation is incomplete")
        if (ROOT / f"{corpus}.npy").exists():
            raise ValueError(f"{corpus}: legacy index must be explicitly attested before update")
        raise ValueError(f"{corpus}: no index exists; run the explicit build command first")

    if not manifest_path.exists():
        raise ValueError(f"{corpus}: missing generation manifest")
    manifest = json.loads(manifest_path.read_text())
    if manifest.get("semantic_protocol") != 1 or not manifest.get("model_digest"):
        raise ValueError(f"{corpus}: legacy index must be explicitly attested before update")
    model_digest = resident_model_digest()
    if manifest.get("model") != MODEL or manifest.get("model_digest") != model_digest:
        raise ValueError(f"{corpus}: resident embedding model changed; refusing mixed generation")
    vectors, meta = load(corpus, (vector_path, meta_path, manifest_path), with_text=True)
    # A generation published before duplicates were collapsed still carries them;
    # any run that loads it republishes it deduplicated instead of keeping them.
    repeats = duplicate_chunks(meta)
    migrated = 0
    if meta and "sig" not in meta[0]:
        for item in meta:
            item.setdefault("source", item.get("part_id") or item.get("path") or item["chunk"])
            item["sig"] = item["chunk"]
            migrated += 1
        print(f"{corpus}: migrated {migrated} legacy chunks to chunk-level signatures")

    file_sigs = dict(manifest.get("files", {}))
    targeted = sources is not None or drops is not None
    requested = sorted(set(sources or []))
    if targeted:
        if corpus == "traj":
            items, seen = docs_traj_parts(requested), None
        else:
            items, seen = docs_memory_paths(requested)
    elif corpus == "traj":
        # Reconcile every current source/signature. Existing vectors are reused below;
        # only changed chunk signatures reach embed_items.
        items, seen = collect("traj", since_ms=None)
    else:
        items, seen = collect(corpus, known=file_sigs)

    processed = {m["source"] for _, m in items}
    if targeted:
        # A re-read source that now yields no chunks must lose the chunks it had.
        processed.update(requested)
    if drops:
        processed.update(drops)
    if targeted and corpus == "traj":
        # A targeted run on the base id must also retire any legacy `<part>#<n>`
        # chunks, which the exact-id collector above cannot see.
        bases = set(requested) | set(drops or [])
        processed.update(
            item["source"] for item in meta
            if (legacy := LEGACY_CHUNK_ID.match(item["source"])) and legacy.group(1) in bases
        )
    if not targeted and corpus == "memory" and seen is not None:
        processed.update(source for source, signature in seen.items() if file_sigs.get(source) != signature)
    elif not targeted and corpus == "traj" and seen is not None:
        processed.update(seen)
    incoming = {(m["source"], m["sig"]) for _, m in items}
    existing = {(m["source"], m["sig"]) for m in meta}
    existing_meta = {(m["source"], m["sig"]): m for m in meta}
    reusable = set(existing)
    fresh = []
    for piece, item in items:
        key = (item["source"], item["sig"])
        indexed = existing_meta.get(key)
        if indexed is None or title_of(indexed) != title_of(item):
            fresh.append((piece, item))
            reusable.discard(key)

    desired = set(incoming)
    for item in meta:
        source, sig = item["source"], item["sig"]
        if not targeted and source_vanished(source, seen):
            continue  # the file is gone
        if source in processed and (source, sig) not in incoming:
            continue  # re-read, and this chunk no longer exists
        desired.add((source, sig))

    keep_mask = np.array([(m["source"], m["sig"]) in desired and (m["source"], m["sig"]) in reusable
                          for m in meta], dtype=bool)
    kept_vectors = vectors[keep_mask]
    incoming_meta = {(m["source"], m["sig"]): {**m, "chunk": hashlib.sha1(p.encode()).hexdigest()[:12], "text": p}
                     for p, m in items}
    kept_meta = [incoming_meta.get((m["source"], m["sig"]), m)
                 for m, keep in zip(meta, keep_mask) if keep]
    original_kept_meta = [m for m, keep in zip(meta, keep_mask) if keep]
    metadata_changed = kept_meta != original_kept_meta
    dropped = int((~keep_mask).sum())

    if corpus == "memory" and seen is not None:
        if targeted:
            file_sigs.update(seen)
            for source in requested + sorted(drops or []):
                if source not in seen:
                    file_sigs.pop(source, None)
        else:
            file_sigs = {source: signature for source, signature in file_sigs.items()
                         if not source_vanished(source, seen)}
            file_sigs.update(seen)
    elif corpus == "traj":
        file_sigs = {}
    elif seen is not None:
        # lit: the manifest has to describe what the scan reached, or a source
        # whose chunks were dropped keeps its entry, every later run skips it as
        # unchanged, and its chunks cannot come back without a full build.
        file_sigs = {source: signature for source, signature in file_sigs.items()
                     if not source_vanished(source, seen)}
        file_sigs.update(seen)
    extra: dict = {"files": file_sigs, "model_digest": model_digest}
    if corpus == "traj":
        extra["watermark"] = max([manifest.get("watermark", 0)] + [m["time"] for _, m in items])
    manifest_changed = file_sigs != manifest.get("files", {})
    if corpus == "traj":
        manifest_changed = manifest_changed or extra["watermark"] != manifest.get("watermark", 0)

    # A generation published before the bodies moved out is republished once, so the
    # layout follows the code without waiting for a full build.
    layout_stale = not bodies_inline(corpus) and not (vector_path.parent / f"{corpus}.text.npy").exists()
    if (not fresh and not dropped and not migrated and not metadata_changed and not manifest_changed
            and not repeats and not layout_stale):
        print(f"{corpus}: already up to date ({len(meta)} chunks)")
        return

    if not targeted and dropped >= 8 and dropped * 2 > len(meta):
        # Publishing here prunes the only good generation (keep=1), and the repair
        # is a full re-embed. Losing most of a corpus between two runs is a mount
        # that went away or a root that changed, not an edit, so refuse and say so.
        raise ValueError(
            f"{corpus}: {dropped} of {len(meta)} chunks would be dropped — the corpus root is "
            f"probably unreachable; refusing. Run `semindex build {corpus}` if it really shrank."
        )

    scope = f"targeted {len(requested)} sources, " if targeted else ""
    print(
        f"{corpus}: {scope}{len(meta)} indexed, {dropped} dropped, {len(fresh)} to embed"
    )
    new_vectors = embed_items(fresh, corpus) if fresh else None
    if resident_model_digest() != model_digest:
        raise ValueError("resident embedding model changed during update")
    new_meta = [
        {**m, "chunk": hashlib.sha1(p.encode()).hexdigest()[:12], "text": p} for p, m in fresh
    ]
    if new_vectors is not None and len(kept_vectors):
        combined = np.vstack([kept_vectors, new_vectors])
    elif new_vectors is not None:
        combined = new_vectors
    else:
        combined = kept_vectors
    save(corpus, combined, kept_meta + new_meta, extra)


# ── commands ─────────────────────────────────────────────────────────────────


def snippet(text: str, limit: int = 700, full: bool = False) -> str:
    """Chunks are already paragraph-bounded; keep the breaks so context is readable."""
    body = text.strip()
    if full or len(body) <= limit:
        return body
    cut = body.rfind("\n\n", 0, limit)
    if cut < limit * 0.4:
        cut = body.rfind(". ", 0, limit)
    if cut < limit * 0.4:
        return body[:limit].rstrip() + " …"
    return body[:cut].rstrip() + " …"


def top_indices(scores: np.ndarray, n: int) -> np.ndarray:
    """Partial selection: no need to sort 105k scores to take 20."""
    n = min(n, len(scores))
    if n <= 0:
        return np.empty(0, dtype=np.int64)
    picked = np.argpartition(-scores, n - 1)[:n]
    return picked[np.argsort(-scores[picked])]


def search_mask(meta: list[dict], kind: str | None, since_ms: int | None,
                path_prefixes: tuple[str, ...] | None) -> np.ndarray | None:
    """Keep-mask over chunks, or None when no filter was asked for.

    A chunk without a timestamp cannot be excluded by `since`, and a chunk without a
    path cannot satisfy a path prefix; those two cases are the whole subtlety here.
    """
    if not kind and not since_ms and not path_prefixes:
        return None
    count = len(meta)
    keep = np.ones(count, dtype=bool)
    if kind:
        keep &= np.fromiter((item.get("kind") == kind for item in meta), dtype=bool, count=count)
    if since_ms:
        keep &= np.fromiter(
            (not item.get("time") or item["time"] >= since_ms for item in meta), dtype=bool, count=count
        )
    if path_prefixes:
        keep &= np.fromiter(
            (str(item.get("path") or "").startswith(path_prefixes) for item in meta), dtype=bool, count=count
        )
    return keep


def rank(vectors: np.ndarray, meta: "list[dict] | MetaIndex", query_vector: np.ndarray, k: int,
         kind: str | None = None, since_ms: int | None = None,
         path_prefixes: tuple[str, ...] | None = None) -> list[tuple[float, int]]:
    """Score-ordered candidates (up to max(k * 4, 20)), filtered before selection.

    The filter used to run on the k*4 candidates, so a filtered search returned fewer
    than k hits whenever the pool ran out, and a matching chunk outside the pool was
    lost. Masking the scores first costs one comparison per chunk and keeps the
    candidate pool full; the caller merges corpora and trims to k.
    """
    scores = vectors @ query_vector
    keep = (meta.mask(kind, since_ms, path_prefixes) if isinstance(meta, MetaIndex)
            else search_mask(meta, kind, since_ms, path_prefixes))
    depth = max(k * 4, 20)
    if keep is not None:
        matched = int(keep.sum())
        if not matched:
            return []
        scores = np.where(keep, scores, -np.inf)
        depth = min(depth, matched)
    return [(float(scores[index]), int(index)) for index in top_indices(scores, depth)]


def cmd_search(corpora: list[str], query: str, k: int, as_json: bool, kind: str | None,
               since: str | None, full: bool = False, flat: bool = False,
               path_prefixes: tuple[str, ...] | None = None) -> None:
    since_ms = None
    if since:
        since_ms = int(time.mktime(time.strptime(since, "%Y-%m-%d")) * 1000)
    query_vector = embed_one(query)

    # The metadata no longer carries chunk bodies, so a hit is (score, corpus,
    # position) and only the k printed rows are read out of the blob.
    hits: list[tuple[float, str, int, dict]] = []
    bodies: dict[str, Texts | None] = {}
    for corpus in corpora:
        vectors, meta = search_index(corpus, flat=flat)
        bodies[corpus] = load_texts(corpus, flat=flat)
        for score, index in rank(vectors, meta, query_vector, k, kind, since_ms, path_prefixes):
            hits.append((score, corpus, index, meta_row(meta, index)))
    hits.sort(key=lambda hit: -hit[0])
    hits = hits[:k]

    def body_of(corpus: str, index: int, item: dict) -> str:
        blob = bodies.get(corpus)
        return blob[index] if blob is not None else item.get("text", "")

    if as_json:
        rows = [
            {
                "score": round(score, 4),
                "corpus": corpus,
                "title": title_of(item),
                "path": item.get("path"),
                "session_id": item.get("session_id"),
                "part_id": item.get("part_id"),
                "kind": item.get("kind"),
                "time": item.get("time"),
                "page": item.get("page"),
                "text": body_of(corpus, index, item),
            }
            for score, corpus, index, item in hits
        ]
        print(dumps(rows))
        return

    for position, (score, corpus, index, item) in enumerate(hits, 1):
        print(f"\n{position}. [{score:.3f}] {title_of(item)}  ({corpus})")
        location = item.get("path") or (
            f"session {item.get('session_id')} part {item.get('part_id')}"
            if item.get("session_id")
            else ""
        )
        if location:
            page = f" p.{item['page']}" if item.get("page") else ""
            print(f"   {location}{page}")
        body = snippet(body_of(corpus, index, item), full=full)
        for line in body.splitlines():
            print(f"   {line}" if line.strip() else "   ")


LIT_IMG = os.environ.get("SEMINDEX_LIT_IMG", str(Path.home() / ".local/bin/lit-img"))
PAGE_DEPTH = int(os.environ.get("SEMINDEX_PAGE_DEPTH", "100"))


def image_rank(query: str, limit: int) -> list[dict]:
    """Page scores from the vision index. Empty when that index is not installed."""
    if not Path(LIT_IMG).exists():
        return []
    try:
        done = subprocess.run(
            [LIT_IMG, "rank", query, "--limit", str(limit)],
            capture_output=True, text=True, timeout=300,
        )
        if done.returncode != 0:
            print(f"lit-img rank failed: {done.stderr.strip()[:200]}", file=sys.stderr)
            return []
        return json.loads(done.stdout or "[]")
    except Exception as exc:
        print(f"lit-img rank unavailable: {type(exc).__name__}", file=sys.stderr)
        return []


def cmd_pages(query: str, k: int, as_json: bool, w_text: float, w_image: float,
              full: bool = False) -> None:
    """Rank literature pages, fusing text chunks with page images by reciprocal rank.

    Chunk cosine and image cosine are not on the same scale and cannot be added. One page
    is one result: text chunks collapse by max, so overlapping chunks never take two slots.
    Default weights 0.5/0.5 come from 92 labelled queries split by paper: fused MRR@10
    0.592 against 0.571 for text alone, recall@5 0.70 against 0.65.
    """
    vectors, meta = load("lit", with_text=True)
    scores = vectors @ embed_one(query)
    text_pages: dict[tuple[str, int], tuple[float, dict]] = {}
    for index in top_indices(scores, 400):
        item = meta[index]
        page = int(item.get("page") or 0)
        if page < 1:
            continue  # markdown notes have no page; `search lit` already covers them
        key = (str(item.get("path")), page)
        best = text_pages.get(key)
        if best is None or scores[index] > best[0]:
            text_pages[key] = (float(scores[index]), item)

    # Symmetric page depth on both sides, so an offline recomputation from the two
    # rankings reproduces this exactly.
    images = image_rank(query, PAGE_DEPTH) if w_image > 0 else []
    image_scores = {(str(p["path"]), int(p["page"])): float(p["score"]) for p in images}
    text_rank = {
        key: rank
        for rank, (key, _) in enumerate(
            sorted(text_pages.items(), key=lambda pair: -pair[1][0])[:PAGE_DEPTH], 1
        )
    }
    image_ranked = {
        key: rank for rank, key in enumerate(sorted(image_scores, key=lambda k: -image_scores[k]), 1)
    }

    fused = []
    for key in set(text_rank) | set(image_ranked):
        nt = 61 / (60 + text_rank[key]) if key in text_rank else 0.0
        ni = 61 / (60 + image_ranked[key]) if key in image_ranked else 0.0
        fused.append((w_text * nt + w_image * ni, key))
    fused = [pair for pair in fused if pair[0] > 0]
    # Tie-break on path then page: set iteration order varies with hash randomisation,
    # so without this the same query returns different rankings across runs.
    fused.sort(key=lambda pair: (-pair[0], pair[1][0], pair[1][1]))
    fused = fused[:k]

    if as_json:
        print(dumps([
            {
                "score": round(score, 4),
                "path": key[0],
                "page": key[1],
                "title": title_of(text_pages[key][1]) if key in text_pages else Path(key[0]).name,
                "text_score": round(text_pages[key][0], 4) if key in text_pages else None,
                "image_score": round(image_scores[key], 4) if key in image_scores else None,
                "evidence": "text+image" if key in text_pages and key in image_scores
                            else ("image" if key in image_scores else "text"),
                "text": text_pages[key][1]["text"] if key in text_pages else "",
            }
            for score, key in fused
        ]))
        return

    for position, (score, key) in enumerate(fused, 1):
        text_score = f"{text_pages[key][0]:.3f}" if key in text_pages else "   -  "
        image_score = f"{image_scores[key]:.3f}" if key in image_scores else "   -  "
        evidence = "text+image" if key in text_pages and key in image_scores else (
            "image" if key in image_scores else "text")
        head = f"text {text_pages[key][0]:.3f}" if w_image <= 0 else f"fused {score:.4f}"
        print(f"\n{position}. [{head}] p{key[1]} {Path(key[0]).name}")
        print(f"   text {text_score}  image {image_score}  {evidence}")
        if key in text_pages:
            for line in snippet(text_pages[key][1]["text"], full=full).splitlines():
                print(f"   {line}" if line.strip() else "   ")


def cmd_dedup(corpus: str, threshold: float, limit: int, as_json: bool) -> None:
    """Report near-duplicate chunks across files. Never deletes anything."""
    vectors, meta = load(corpus)
    pairs: list[tuple[float, int, int]] = []
    block = 2048
    for start in range(0, len(vectors), block):
        window = vectors[start : start + block] @ vectors.T
        for row in range(window.shape[0]):
            index = start + row
            for column in np.nonzero(window[row] > threshold)[0]:
                if column > index:
                    pairs.append((float(window[row, column]), index, int(column)))
    pairs.sort(reverse=True)

    seen: dict[tuple[str, str], float] = {}
    for score, left, right in pairs:
        a, b = meta[left], meta[right]
        if a.get("path") == b.get("path"):
            continue  # adjacent chunks of one file overlap by design
        key = tuple(sorted([a.get("path", a["chunk"]), b.get("path", b["chunk"])]))
        seen.setdefault(key, score)

    if as_json:
        print(
            json.dumps(
                [{"score": round(score, 4), "a": a, "b": b} for (a, b), score in list(seen.items())[:limit]],
                ensure_ascii=False,
            )
        )
        return
    for (a, b), score in list(seen.items())[:limit]:
        print(f"{score:.3f}  {a}\n       {b}")
    print(f"\n{len(seen)} distinct duplicate file pairs above {threshold}")


def cmd_status(as_json: bool) -> None:
    rows = []
    for corpus in COLLECTORS:
        vector_path, _, manifest_path = paths(corpus)
        if not vector_path.exists():
            rows.append({"corpus": corpus, "chunks": 0, "state": "not built"})
            continue
        vectors = np.load(vector_path, mmap_mode="r")
        manifest = json.loads(manifest_path.read_text()) if manifest_path.exists() else {}
        rows.append(
            {
                "corpus": corpus,
                "chunks": int(vectors.shape[0]),
                "mb": round(vectors.nbytes / 1e6, 1),
                "built_at": manifest.get("built_at"),
                "age_h": round((time.time() - vector_path.stat().st_mtime) / 3600, 2),
                "watermark": manifest.get("watermark"),
            }
        )
    if as_json:
        print(json.dumps(rows, indent=1))
        return
    for row in rows:
        if row.get("state"):
            print(f"{row['corpus']:8s} not built")
            continue
        print(
            f"{row['corpus']:8s} {row['chunks']:7d} chunks  {row['mb']:6.1f} MB  "
            f"{row['age_h']:6.2f}h old  built {row['built_at']}"
        )


@contextmanager
def corpus_lock(corpus: str):
    ROOT.mkdir(parents=True, exist_ok=True)
    lock = ROOT / f"{corpus}.writer.lock"
    if fcntl is None:
        raise RuntimeError("safe writer locking is unavailable on this platform")
    descriptor = os.open(lock, os.O_CREAT | os.O_RDWR, 0o600)
    try:
        fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        os.close(descriptor)
        raise RuntimeError(f"{corpus} writer is already active")
    try:
        os.ftruncate(descriptor, 0)
        os.write(descriptor, str(os.getpid()).encode())
        yield
    finally:
        fcntl.flock(descriptor, fcntl.LOCK_UN)
        os.close(descriptor)


def main() -> None:
    parser = argparse.ArgumentParser(prog="semindex", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)
    names = list(COLLECTORS)

    build_parser = sub.add_parser("build", help="full rebuild of one corpus")
    build_parser.add_argument("corpus", choices=names)
    build_parser.add_argument("--limit", type=int, default=None, help="cap source items")

    update_parser = sub.add_parser("update", help="incremental refresh (only new or changed sources)")
    update_parser.add_argument("corpus", nargs="?", default="all", choices=names + ["all"])
    update_parser.add_argument("--source", action="append", default=None,
                               help="targeted: re-read only this source (repeatable)")
    update_parser.add_argument("--drop", action="append", default=None,
                               help="targeted: drop this source's chunks (repeatable)")

    search_parser = sub.add_parser("search", help="semantic top-k")
    search_parser.add_argument("corpus", nargs="?", default="all", choices=names + ["all"])
    search_parser.add_argument("query")
    search_parser.add_argument("-k", type=int, default=8)
    search_parser.add_argument("--json", action="store_true")
    search_parser.add_argument("--kind", help="traj: user_text|assistant_text|summary_text|compaction; lit: pdf|doc")
    search_parser.add_argument("--since", help="YYYY-MM-DD, traj only")
    search_parser.add_argument("--path", action="append", default=None, metavar="PREFIX",
                               help="restrict to chunks whose path starts with PREFIX (repeatable, OR); "
                                    "chunks with no path are excluded")
    search_parser.add_argument("--full", action="store_true", help="print the whole chunk, not a 700-char cut")
    search_parser.add_argument("--flat", action="store_true", help="read the legacy flat files, not the generation")

    pages_parser = sub.add_parser("pages", help="literature pages, text+image fused")
    pages_parser.add_argument("query")
    pages_parser.add_argument("-k", type=int, default=8)
    pages_parser.add_argument("--json", action="store_true")
    pages_parser.add_argument("--full", action="store_true")
    pages_parser.add_argument("--w-text", type=float, default=0.5)
    pages_parser.add_argument("--w-image", type=float, default=0.5)

    dedup_parser = sub.add_parser("dedup", help="report near-duplicate chunks")
    dedup_parser.add_argument("corpus", nargs="?", default="memory", choices=names)
    dedup_parser.add_argument("--threshold", type=float, default=0.95)
    dedup_parser.add_argument("--limit", type=int, default=25)
    dedup_parser.add_argument("--json", action="store_true")

    status_parser = sub.add_parser("status", help="what is built and how fresh")
    status_parser.add_argument("--json", action="store_true")
    gc_parser = sub.add_parser("gc", aliases=["gen-gc"],
                               help="delete old generations, keep only the current one")
    gc_parser.add_argument("corpus", nargs="?", choices=names, default=None, help="one corpus, or all")
    gc_parser.add_argument("--keep", type=int, default=None,
                           help=f"generations to keep per corpus (default {KEEP_GENERATIONS})")
    gc_parser.add_argument("--dry-run", action="store_true", help="report what would be deleted")

    args = parser.parse_args()
    if args.command == "build":
        with corpus_lock(args.corpus):
            build(args.corpus, args.limit)
    elif args.command == "update":
        if (args.source is not None or args.drop is not None) and args.corpus not in ("memory", "traj"):
            raise SystemExit("--source/--drop require an explicit memory or traj corpus")
        targets = names if args.corpus == "all" else [args.corpus]
        for corpus in targets:
            with corpus_lock(corpus):
                update(corpus, args.source, args.drop)
    elif args.command == "search":
        cmd_search(
            names if args.corpus == "all" else [args.corpus],
            args.query,
            args.k,
            args.json,
            args.kind,
            args.since,
            args.full,
            args.flat,
            tuple(args.path) if args.path else None,
        )
    elif args.command == "pages":
        cmd_pages(args.query, args.k, args.json, args.w_text, args.w_image, args.full)
    elif args.command == "dedup":
        cmd_dedup(args.corpus, args.threshold, args.limit, args.json)
    elif args.command in ("gc", "gen-gc"):
        targets = names if args.corpus is None else [args.corpus]
        total_removed = total_freed = 0
        for corpus in targets:
            if args.dry_run:
                # без блокировки: ничего не меняем, а writer может быть активен
                removed, freed = prune_generations(corpus, args.keep, dry_run=True)
            else:
                with corpus_lock(corpus):
                    removed, freed = prune_generations(corpus, args.keep)
            verb = "would delete" if args.dry_run else "deleted"
            print(f"{corpus:8s} {verb}={removed} freed={freed / 1e9:.2f} GB")
            total_removed += removed
            total_freed += freed
        print(f"total: {'would delete' if args.dry_run else 'deleted'} "
              f"{total_removed} generation(s), {total_freed / 1e9:.2f} GB")
    else:
        cmd_status(args.json)


if __name__ == "__main__":
    main()
