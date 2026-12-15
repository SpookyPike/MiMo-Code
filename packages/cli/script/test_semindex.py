#!/usr/bin/env python3
"""Runnable check for the search pre-filter: `python3 script/test_semindex.py`.

The filter used to run on the k*4 candidates instead of before selection, so a
filtered search returned fewer than k hits whenever the matching chunks sat outside
that pool, and a matching chunk outside it was lost entirely. These checks pin the
ranking rule, with no index and no embedding server in the loop.
"""

import pathlib
import sys

import numpy as np

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import semindex  # noqa: E402

POOL = 20  # rank() returns max(k * 4, 20) candidates per corpus, the caller trims to k


def corpus(count: int = 200):
    rng = np.random.default_rng(0)
    vectors = rng.normal(size=(count, 768)).astype(np.float32)
    vectors /= np.linalg.norm(vectors, axis=1, keepdims=True)
    meta = []
    for index in range(count):
        row = {
            "kind": "pdf" if index % 2 else "doc",
            # Every fifth chunk carries no timestamp: `since` must not exclude it.
            "time": 0 if index % 5 == 0 else 1000 + index,
        }
        # Every eleventh chunk carries no path: a prefix filter must not match it.
        if index % 11:
            row["path"] = f"/lit/{'pdfs' if index % 2 else 'notes'}/{index}.pdf"
        meta.append(row)
    return vectors, meta


def meta_cache_checks() -> None:
    """The row-addressable cache must answer what the JSON answers, and repair itself.

    `rank()` reads a `MetaIndex` instead of the parsed rows on the search path, so the
    two must agree row for row and filter for filter; a cache missing a file must be
    rebuilt rather than silently trusted.
    """
    import shutil
    import tempfile

    root = pathlib.Path(tempfile.mkdtemp())
    try:
        name = "memory"
        generation = "c" * 32
        source = root / "generations" / name / generation
        source.mkdir(parents=True)
        vectors, meta = corpus()
        meta = [dict(item, source=f"src/{index % 7}") for index, item in enumerate(meta)]
        vector_path, meta_path = source / f"{name}.npy", source / f"{name}.json"
        np.save(vector_path, vectors)
        meta_path.write_text(semindex.dumps(meta))

        directory = semindex.derive_meta_cache(name, vector_path, meta_path, root)
        index = semindex.MetaIndex(directory, name)
        assert len(index) == len(meta), len(index)
        assert all(index.row(i) == meta[i] for i in range(len(meta))), "row round-trip"

        combos = [(None, None, None), ("doc", None, None), (None, 1100, None),
                  (None, None, ("/lit/pdfs",)), ("pdf", 1200, ("/lit/pdfs",)),
                  ("compaction", None, None)]
        for kind, since, prefixes in combos:
            expected = semindex.search_mask(meta, kind, since, prefixes)
            actual = index.mask(kind, since, prefixes)
            if expected is None:
                assert actual is None, (kind, since, prefixes)
            else:
                assert (expected == actual).all(), (kind, since, prefixes)

        assert [int(i) for i in index.where_source({"src/3"})] == [
            i for i, item in enumerate(meta) if item["source"] == "src/3"
        ], "source filter"
        assert len(index.where_source({"absent"})) == 0, "unknown source must match nothing"

        # An incomplete cache is not trusted, so the next call rebuilds it.
        (directory / f"{name}.time.npy").unlink()
        assert not semindex._meta_cache_ready(directory, name, meta_path), "incomplete cache trusted"
        rebuilt = semindex.MetaIndex(
            semindex.derive_meta_cache(name, vector_path, meta_path, root), name)
        assert rebuilt.row(3) == meta[3], "rebuilt cache disagrees"
    finally:
        shutil.rmtree(root, ignore_errors=True)


def validation_checks() -> None:
    """A generation must be checked the same way whichever path reaches its vectors.

    `search_index` skips `load()`, so `validate_generation` has to reject a truncated,
    writable or protocol-mismatched generation on its own -- otherwise the fast path
    searches silently where the slow path raises.
    """
    import shutil
    import tempfile

    root = pathlib.Path(tempfile.mkdtemp())
    try:
        vectors, meta = corpus(30)
        vector_path, meta_path = root / "memory.npy", root / "memory.json"
        manifest_path = root / "memory.manifest.json"
        np.save(vector_path, vectors)
        meta_path.write_text(semindex.dumps(meta))
        manifest = {
            "semantic_protocol": 1,
            "model": semindex.MODEL,
            "dimension": 768,
            "dtype": "float32",
            "normalization": "l2",
            "document_prefix": "title-text-v1",
            "query_prefix": "task-search-v1",
            "chunker": "semindex-chars-1200-150-v1",
            "file_stats": {p.name: {"size": p.stat().st_size} for p in (vector_path, meta_path)},
        }
        manifest_path.write_text(semindex.dumps(manifest))
        for path in (vector_path, meta_path):
            path.chmod(0o400)

        loaded = np.load(vector_path, allow_pickle=False, mmap_mode="r")
        semindex.validate_generation("memory", vector_path, meta_path, manifest_path, loaded, len(meta))

        def rejects(label: str) -> None:
            try:
                semindex.validate_generation("memory", vector_path, meta_path, manifest_path, loaded, len(meta))
            except ValueError:
                return
            raise AssertionError(f"validate_generation accepted a {label} generation")

        meta_path.chmod(0o644)
        rejects("writable")
        meta_path.chmod(0o400)

        manifest["model"] = "some-other-model"
        manifest_path.write_text(semindex.dumps(manifest))
        rejects("protocol-mismatched")
        manifest["model"] = semindex.MODEL
        manifest_path.write_text(semindex.dumps(manifest))

        rejects_wrong_rows = None
        try:
            semindex.validate_generation("memory", vector_path, meta_path, manifest_path, loaded, len(meta) - 1)
        except ValueError as error:
            rejects_wrong_rows = str(error)
        assert rejects_wrong_rows == "index shape or dtype mismatch", rejects_wrong_rows
    finally:
        for path in root.iterdir():
            path.chmod(0o600)
        shutil.rmtree(root, ignore_errors=True)


def main() -> None:
    vectors, meta = corpus()
    query = vectors[3].copy()

    # No filter: the query's own row ranks first, and no mask is built at all.
    assert semindex.rank(vectors, meta, query, 1)[0][1] == 3
    assert semindex.search_mask(meta, None, None, None) is None

    # A filter keeps the candidate pool full instead of returning a short list.
    hits = semindex.rank(vectors, meta, query, 5, kind="doc")
    assert len(hits) == POOL, len(hits)
    assert all(meta[index]["kind"] == "doc" for _, index in hits)
    assert all(a[0] >= b[0] for a, b in zip(hits, hits[1:])), "pool is not score-ordered"

    # Path prefixes are prefixes, not equality, and stay ordered by score.
    hits = semindex.rank(vectors, meta, query, 5, path_prefixes=("/lit/pdfs",))
    assert len(hits) == POOL, len(hits)
    assert all(meta[index]["path"].startswith("/lit/pdfs") for _, index in hits)

    # The regression: two matching chunks that no unfiltered pool would ever reach.
    # Filtering after selection returned zero here; filtering before selection finds both.
    scores = vectors @ query
    far = [int(index) for index in np.argsort(scores)[:2]]
    for index in far:
        meta[index]["kind"] = "rare"
    hits = semindex.rank(vectors, meta, query, 5, kind="rare")
    assert [index for _, index in hits] == sorted(far, key=lambda i: -scores[i]), hits
    for index in far:
        meta[index]["kind"] = "pdf" if index % 2 else "doc"

    # `since` keeps chunks that carry no timestamp at all.
    hits = semindex.rank(vectors, meta, query, len(meta), since_ms=1100)
    assert all(meta[index]["time"] == 0 or meta[index]["time"] >= 1100 for _, index in hits)
    assert any(meta[index]["time"] == 0 for _, index in hits)

    # A filter that matches nothing returns nothing, not unfiltered hits.
    assert semindex.rank(vectors, meta, query, 5, kind="compaction") == []

    # The filtered ranking is the unfiltered ranking with non-matches removed.
    expected = [int(index) for index in np.argsort(-scores) if meta[int(index)]["kind"] == "pdf"]
    assert [index for _, index in semindex.rank(vectors, meta, query, len(meta), kind="pdf")] == expected

    print("semindex pre-filter checks passed")
    meta_cache_checks()
    validation_checks()
    print("semindex metadata cache and generation validation checks passed")


if __name__ == "__main__":
    main()