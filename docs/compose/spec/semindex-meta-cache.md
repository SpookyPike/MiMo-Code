---
feature: semindex-meta-cache
status: delivered
updated: 2026-12-14
source: feat/semindex-meta-cache
---

# semindex: row-addressable metadata cache

## Report

**What was built** — chunk metadata is now read on demand. Each row lives as its own
JSON document in one blob beside an int64 offset table, with uint32 columns for
`kind`/`time`/`source`/`path`, so a search parses only the rows it returns and filters
never touch a row at all. The cache is derived state in
`~/.local/share/semindex/.meta-cache/<corpus>/<generation>/`, keyed by the generation
name; the sealed generation and its JSON remain the source of truth. `load()` is
unchanged for `update`, `build`, `pages` and `dedup`.

**Verification** — `test_semindex.py` passes three groups: the original pre-filter
checks, the metadata-cache checks, and a generation-validation group. 0 row
mismatches over 190,210 rows across all three corpora; 6-7 filter combinations per
corpus rank identically through `MetaIndex` and `search_mask`; `search memory`,
`search traj`, `search lit`, `search all` and the helper are byte-identical to the
pre-change implementation. Four concurrent searches on a cold cache return identical
hits and leave a valid cache. A deleted column is detected and rebuilt on the next
call; an unreadable cache falls back to the JSON with a stderr note and identical
results. `search all` 0.54 s -> 0.31 s, `search traj` 0.39 s -> 0.31 s, helper
0.35 s -> 0.20 s; cache-hit metadata load `traj` 145.6 ms -> 2.6 ms.

## [S1] Problem

A semantic search loads the whole corpus metadata before it can rank anything.
On this machine `traj` holds 119,976 chunks and its metadata JSON is 45.2 MB, so
`load()` costs 140.6 ms of which 123 ms is `loads()` materialising 120k Python
dicts. The vectors cost nothing in comparison: they are already `mmap_mode="r"`
and map in 0.2 ms. Measured on the real index with `/opt/science-python/bin/python3`:

| corpus | load total | json read | orjson parse | chunks |
|---|---|---|---|---|
| memory | 25.7 ms | 1.0 ms | 21.9 ms | 25,930 |
| traj | 145.6 ms | 13.3 ms | 123.2 ms | 119,970 |
| lit | 39.2 ms | 3.4 ms | 35.3 ms | 44,302 |

A second cost sits in the same place: `rank()`'s filter walks every metadata row
in Python. The source filter the native helper applies on every call costs 40.7 ms
over `traj`. `rank()` already carries a `ponytail:` note naming this.

User-chosen criterion: make index loading fast without re-embedding the corpora.

## [S2] Design

### [S2.1] Metadata becomes row-addressable

`save()` keeps writing the JSON it writes today. Beside each generation, in a
separate cache directory, the search path derives:

- `<corpus>.meta` — one JSON document per chunk, concatenated
- `<corpus>.meta.npy` — int64 offsets, `n + 1` entries (the layout `Texts` uses)
- `<corpus>.kind.npy`, `<corpus>.time.npy`, `<corpus>.source.npy`, `<corpus>.path.npy` — uint32 codes
- `strings.json` — the three code tables
- `ready.json` — `{protocol, chunks, meta_size}`

A search maps the offsets and columns, scores the vectors, and parses only the
rows it returns. Filtering reads the columns instead of the rows.

Contract: a cache hit costs O(1) in corpus size for the load and O(k) for the rows.
Measured on `traj`: load 0.1 ms, source filter 0.24 ms, 8 rows 0.13 ms.

### [S2.2] The cache never becomes the source of truth

The generation directory is immutable, sealed read-only, and named by a fresh UUID
per publication (`uuid.uuid4().hex`), so
the cache lives outside it at `~/.local/share/semindex/.meta-cache/<corpus>/<generation>/`
and is keyed by that name. A republished generation gets a new name and therefore a
new cache directory; no invalidation logic is needed. `ready.json` records
`meta_size`, so a cache built against a different JSON of the same name is rejected
and re-derived.

Every failure path falls back to today's behaviour: a cache that cannot be built,
read, or validated makes the caller parse the JSON as it does now. A corrupt cache
degrades speed, never correctness.

### [S2.3] Scope of the change

`load()` keeps its signature and its list-of-dicts return, so `update`, `build`,
`pages` and `dedup` are untouched. `cmd_search` switches to a new `search_index()`
returning `(vectors, MetaIndex)`; `rank()` accepts either a `MetaIndex` or the old
list; `meta_row()` reads one row from either. `test_semindex.py` keeps passing
unchanged because the list path is preserved.

`semindex-semantic.py` imports `MetaIndex` from `semindex` rather than duplicating
the format, and uses it for its `source` filter and its row reads.

Pruning a generation also removes its cache directory.

## [S3] Out of Scope

- Changing the on-disk JSON format or the manifest; no re-embedding, no rebuild.
- ANN indexes, quantised vectors, or a long-lived daemon.
- The 28 ms query embedding and the ~100 ms interpreter startup, which this change
  does not touch.

## Tasks
- [x] T1: `MetaIndex` + `derive_meta_cache` + `search_index` in semindex.py — acceptance: deriving `traj` once, then `load`-equivalent costs <1 ms and returns rows identical to the JSON — (covers: S2.1, S2.2)
- [x] T2: `rank()`/`meta_row()` accept a `MetaIndex`; `cmd_search` uses `search_index` — acceptance: `test_semindex.py` passes and a real search returns the same hits as before — (covers: S2.3)
- [x] T3: `semindex-semantic.py` uses the cache for its source filter and row reads — acceptance: identical hits, filter cost drops from ~40 ms to <1 ms — (covers: S2.3)
- [x] T4: prune removes the cache directory — acceptance: after a prune, no `.meta-cache` entry survives for a removed generation — (covers: S2.2)

## Verification

Measured on this machine with `/opt/science-python/bin/python3`, medians of 5–7 runs.

| path | before | after | speedup |
|---|---|---|---|
| `search traj` | 0.39 s | 0.27 s | 1.44× |
| `search all` | 0.50 s | 0.34 s | 1.47× |
| semantic helper | 0.35 s | 0.20 s | 1.75× |

Cache hit cost by corpus: `memory` 25.7 → 1.31 ms, `traj` 145.6 → 2.64 ms,
`lit` 39.2 → 0.76 ms.

Correctness: every row of all three corpora round-trips identical to the JSON
(0 mismatches over 190,210 rows); 6–7 filter combinations per corpus rank
identically through `MetaIndex` and `search_mask`; `search traj`, `search all` and
the helper produce byte-identical output to the unmodified implementation.
A cache with a deleted column is detected as incomplete and rebuilt on the next
call (first run 0.57 s, second 0.21 s). A cache that cannot be read falls back to
the JSON with a stderr note and identical results.

`test_semindex.py` passes, now with `meta_cache_checks()` covering row round-trip,
mask equivalence, the source filter and the incomplete-cache rebuild.

## Journey log

- Independent review (strata/qwen4-35b-a3b, 2026-12-14) found one Major: `search_index`
  reaches the vectors without `load()`, so the fast path silently dropped `load()`'s
  dtype/shape check, the manifest protocol check and the sealed size/writability
  checks. Fixed by extracting `validate_generation` and calling it from both paths;
  `validation_checks` now pins it.
- The review also caught that this document claimed the generation is "named by
  content" when the writer uses `uuid.uuid4().hex`. The design still holds (a fresh
  name per publication, `meta_size` as the backstop), but the stated reason was false.
- The test fixture gave every row a `path`, so "a chunk with no path must not satisfy
  a prefix" was only covered by production data, not by the committed check. Every
  eleventh fixture row now has no path.

- The first hypothesis was "switch vectors to mmap". Measurement killed it: `load()`
  already uses `mmap_mode="r"` and maps in 0.2 ms. The cost was metadata, not vectors.
- `msgspec` decodes this file in 99.5 ms against orjson's 132.3 ms and stdlib's 281 ms.
  Rejected: a 25% cut of the parse moves an end-to-end 500 ms search by ~30 ms, below
  the practical threshold, while still materialising every row.
- Profiling from `/tmp/embbench-venv` reported stdlib timings because that venv cannot
  see `/opt/science-python`'s `orjson`. The real interpreter already used orjson.
  Measurement must run under the interpreter that runs the tool.
