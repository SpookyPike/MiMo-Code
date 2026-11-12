#!/usr/bin/env python3
"""Bounded source-scoped lookup and explicit attestation for semindex generations."""
import hashlib
import json
import os
import shutil
import sys
import time
import urllib.request
import uuid
from pathlib import Path

import numpy as np


def digest(path):
    h = hashlib.sha256()
    with path.open("rb") as f:
        for block in iter(lambda: f.read(1024 * 1024), b""):
            h.update(block)
    return h.hexdigest()


def embed(texts, model, ollama):
    payload = json.dumps({"model": model, "input": texts}).encode()
    req = urllib.request.Request(ollama.rstrip("/") + "/api/embed", payload, {"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=2.0) as response:
        body = json.loads(response.read(1_000_000))
    vectors = np.asarray(body["embeddings"], dtype=np.float32)
    if vectors.ndim != 2 or len(vectors) != len(texts) or not np.isfinite(vectors).all():
        raise ValueError("embedding response shape")
    norms = np.linalg.norm(vectors, axis=1)
    if np.any(norms <= 0):
        raise ValueError("embedding response norm")
    return vectors / norms[:, None]


def model_digest(model, ollama):
    req = urllib.request.Request(ollama.rstrip("/") + "/api/tags")
    with urllib.request.urlopen(req, timeout=1.5) as response:
        tags = json.loads(response.read(1_000_000))
    match = next((item for item in tags.get("models", [])
                  if str(item.get("name", item.get("model", ""))).split(":", 1)[0] == model.split(":", 1)[0]), None)
    digest_value = match.get("digest") if match else None
    if not isinstance(digest_value, str) or not digest_value:
        raise ValueError("resident model digest unavailable")
    return digest_value


def attest_unlocked(corpus, root):
    if corpus not in ("memory", "traj"):
        raise ValueError("invalid corpus")
    paths = [root / f"{corpus}.{ext}" for ext in ("npy", "json", "manifest.json")]
    before = [(p.stat().st_size, p.stat().st_mtime_ns) for p in paths]
    manifest = json.loads(paths[2].read_text())
    model = os.environ.get("SEMINDEX_MODEL", "embeddinggemma2")
    if manifest.get("corpus") != corpus or manifest.get("model") != model:
        raise ValueError("legacy manifest identity mismatch")
    meta = json.loads(paths[1].read_text())
    vectors = np.load(paths[0], allow_pickle=False, mmap_mode="r")
    if vectors.dtype != np.float32 or vectors.ndim != 2 or vectors.shape != (len(meta), 768) or manifest.get("chunks") != len(meta):
        raise ValueError("index shape mismatch")
    if not np.isfinite(vectors).all():
        raise ValueError("non-finite index vector")
    norms = np.linalg.norm(vectors, axis=1)
    if len(norms) and not np.allclose(norms, 1.0, atol=0.015):
        raise ValueError("index vectors are not normalized")
    sample = [i for i, item in enumerate(meta) if isinstance(item.get("text"), str)][:3]
    if not sample:
        raise ValueError("empty index")
    phrases = [f"title: {str(meta[i].get('title') or meta[i].get('path') or meta[i].get('kind') or 'untitled')[:160]} | text: {meta[i]['text']}" for i in sample]
    ollama = os.environ.get("SEMINDEX_OLLAMA", "http://localhost:11434")
    resident_digest = model_digest(model, ollama)
    fresh = embed(phrases, model, ollama)
    cosine = np.sum(fresh * vectors[sample], axis=1)
    if np.any(cosine < 0.97):
        raise ValueError("sample embeddings do not match resident model")
    if before != [(p.stat().st_size, p.stat().st_mtime_ns) for p in paths]:
        raise ValueError("legacy files changed during attestation")
    generation = uuid.uuid4().hex
    genroot = root / "generations" / corpus / generation
    genroot.mkdir(parents=True)
    try:
        names = [f"{corpus}.npy", f"{corpus}.json"]
        for source, name in zip(paths[:2], names):
            shutil.copyfile(source, genroot / name)
        if before != [(p.stat().st_size, p.stat().st_mtime_ns) for p in paths]:
            raise ValueError("legacy files changed during snapshot")
        for name in names:
            (genroot / name).chmod(0o444)
        provenance = {name: digest(genroot / name) for name in names}
        out_manifest = {**manifest, "semantic_protocol": 1, "generation": generation,
                        "provenance": provenance, "attested_at": time.time(),
                        "sample_count": len(sample), "sample_min_cosine": float(np.min(cosine)),
                        "model_digest": resident_digest, "dimension": 768, "dtype": "float32",
                        "normalization": "l2", "document_prefix": "title-text-v1",
                        "query_prefix": "task-search-v1", "chunker": "semindex-chars-1200-150-v1",
                        "file_stats": {name: {"size": (genroot / name).stat().st_size,
                                               "mtime_ns": (genroot / name).stat().st_mtime_ns,
                                               "ctime_ns": (genroot / name).stat().st_ctime_ns,
                                               "inode": (genroot / name).stat().st_ino,
                                               "mode": (genroot / name).stat().st_mode & 0o777} for name in names}}
        (genroot / f"{corpus}.manifest.json").write_text(json.dumps(out_manifest))
        for name in [f"{corpus}.manifest.json"]:
            (genroot / name).chmod(0o444)
        genroot.chmod(0o555)
        pointer = root / f"{corpus}.current.{uuid.uuid4().hex}.tmp"
        pointer.write_text(generation)
        os.replace(pointer, root / f"{corpus}.current")
    except Exception:
        try:
            genroot.chmod(0o755)
            for child in genroot.iterdir():
                child.chmod(0o644)
        except OSError:
            pass
        shutil.rmtree(genroot, ignore_errors=True)
        raise
    print(json.dumps({"generation": generation, "sample_count": len(sample), "sample_min_cosine": float(np.min(cosine))}))


def attest(corpus, root):
    root.mkdir(parents=True, exist_ok=True)
    lock = root / f"{corpus}.attest.lock"
    descriptor = os.open(lock, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    try:
        os.write(descriptor, str(os.getpid()).encode())
        os.close(descriptor)
        attest_unlocked(corpus, root)
    finally:
        try:
            os.close(descriptor)
        except OSError:
            pass
        lock.unlink(missing_ok=True)


def search(request, root):
    corpus = request.get("corpus")
    allowed = set(request.get("allowed", []))
    if corpus not in ("memory", "traj") or not allowed or len(allowed) > 200_000:
        raise ValueError("invalid request")
    if any(not isinstance(source, str) or len(source.encode("utf-8")) > 512 for source in allowed):
        raise ValueError("invalid source id")
    pointer = root / f"{corpus}.current"
    generation = pointer.read_text().strip()
    if not generation or "/" in generation or ".." in generation:
        raise ValueError("invalid generation pointer")
    genroot = root / "generations" / corpus / generation
    manifest = json.loads((genroot / f"{corpus}.manifest.json").read_text())
    model = os.environ.get("SEMINDEX_MODEL", "embeddinggemma2")
    if manifest.get("semantic_protocol") != 1 or manifest.get("generation") != generation or not manifest.get("provenance"):
        raise ValueError("unverified generation")
    if manifest.get("corpus") != corpus or manifest.get("model") != model or manifest.get("dimension") != 768 or manifest.get("dtype") != "float32" or manifest.get("normalization") != "l2" or manifest.get("query_prefix") != "task-search-v1" or manifest.get("document_prefix") != "title-text-v1" or manifest.get("chunker") != "semindex-chars-1200-150-v1":
        raise ValueError("index identity mismatch")
    meta_path, vector_path = genroot / f"{corpus}.json", genroot / f"{corpus}.npy"
    # Publication hashes once, then seals files read-only. Per-query stat checks avoid
    # re-hashing hundreds of megabytes; owners who can alter the directory can bypass mode bits.
    for path in (meta_path, vector_path):
        expected = manifest.get("file_stats", {}).get(path.name, {})
        actual = path.stat()
        if (expected.get("size"), expected.get("mtime_ns"), expected.get("ctime_ns"), expected.get("inode"), expected.get("mode")) != (actual.st_size, actual.st_mtime_ns, actual.st_ctime_ns, actual.st_ino, actual.st_mode & 0o777) or actual.st_mode & 0o222:
            raise ValueError("generation file changed")
    meta = json.loads(meta_path.read_text())
    vectors = np.load(vector_path, allow_pickle=False, mmap_mode="r")
    if vectors.dtype != np.float32 or len(meta) != len(vectors) or manifest.get("chunks") != len(meta) or vectors.ndim != 2 or vectors.shape[1] != 768:
        raise ValueError("index shape mismatch")
    rows = [(i, item) for i, item in enumerate(meta) if item.get("source") in allowed]
    if not rows:
        print("[]")
        return
    query_text = request.get("query")
    if not isinstance(query_text, str) or not query_text.strip() or len(query_text.encode("utf-8")) > 16000:
        raise ValueError("invalid query")
    ollama = os.environ.get("SEMINDEX_OLLAMA", "http://localhost:11434")
    if model_digest(model, ollama) != manifest.get("model_digest"):
        raise ValueError("resident model digest changed")
    query = embed(["task: search result | query: " + query_text], model, ollama)[0]
    indices = np.asarray([i for i, _ in rows], dtype=np.int64)
    scores = vectors[indices] @ query
    order = np.argsort(-scores)[:min(max(1, min(int(request.get("limit", 8)), 50)), len(indices))]
    hits = []
    for rank, position in enumerate(order, 1):
        item = rows[int(position)][1]
        text, sig = item.get("text"), item.get("sig")
        if not isinstance(text, str) or not isinstance(sig, str) or hashlib.sha1(text.encode()).hexdigest()[:12] != sig:
            continue
        hits.append({"source": item["source"], "text": text, "signature": sig, "rank": rank,
                     "sessionID": item.get("session_id"), "messageID": item.get("message_id"),
                     "partID": item.get("part_id"), "time": item.get("time"), "kind": item.get("kind")})
    print(json.dumps(hits, ensure_ascii=False))


def main():
    root = Path(os.environ.get("SEMINDEX_HOME", Path.home() / ".local/share/semindex"))
    if len(sys.argv) == 3 and sys.argv[1] == "--attest":
        attest(sys.argv[2], root)
    elif len(sys.argv) == 1:
        raw = sys.stdin.buffer.read(32_000_001)
        if len(raw) > 32_000_000:
            raise ValueError("request too large")
        search(json.loads(raw), root)
    else:
        raise ValueError("invalid invocation")


if __name__ == "__main__":
    try:
        main()
    except Exception:
        sys.exit(1)
