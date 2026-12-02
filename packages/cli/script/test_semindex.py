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
        meta.append(
            {
                "kind": "pdf" if index % 2 else "doc",
                "path": f"/lit/{'pdfs' if index % 2 else 'notes'}/{index}.pdf",
                # Every fifth chunk carries no timestamp: `since` must not exclude it.
                "time": 0 if index % 5 == 0 else 1000 + index,
            }
        )
    return vectors, meta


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


if __name__ == "__main__":
    main()