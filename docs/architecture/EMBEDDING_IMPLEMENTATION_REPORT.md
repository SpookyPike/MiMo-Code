# Native embedding integration implementation report

## Target and operating model

The implementation is on branch `feat/native-embedding-p0p1` in the separate worktree `/home/spooky/src/MiMo-Code-embedding-p0p1`, based on `26d1f3a601ab29533a2eaf787895236b92c9aed7`. Overlay commit `b3a93f68` incorporates the six local build patches. The installed wrapper and `mimo.real` are not replaced. The source checkout used by the installed build remains separate. The [original audit](/data/projects/MiMo-Code-main/docs/architecture/EMBEDDING_NATIVE_INTEGRATION_AUDIT.md) describes the starting architecture; the [implementation ledger](EMBEDDING_IMPLEMENTATION_LEDGER.md) records decisions and intermediate reviews.

The integration reuses the resident Ollama model through the existing semindex storage format and a bounded Python subprocess. It does not start an inference server or load another model. Semantic search remains unavailable until a compatible generation has been explicitly prepared; requests fail back to the existing lexical behavior. The maintained index writer is supplied as an experimental artifact, and neither search nor the build automatically updates existing indexes.

## Implemented surfaces

- `packages/cli/src/semantic/candidates.ts`: narrow allow-listed candidate interface, master and independent feature gates, bounded subprocess concurrency, timeout, cancellation and failure-to-unavailable behavior. A candidate carries source identity, content fingerprint and rank; rank is not confidence or a BM25 score.
- `packages/cli/script/semindex-semantic.py`: reads sealed, versioned generation files; checks model digest, embedding dimension, normalization, format and compatibility, and filters permitted source IDs before top-k. Explicit legacy attestation samples existing vectors; the sample cannot prove the origin of the entire legacy corpus.
- `packages/cli/script/semindex.py`: explicit locked incremental maintenance, source-edit and deletion reconciliation, generation publication and vector reuse for unchanged chunks. Trajectory updates perform a bounded metadata/source scan; they do not embed the whole corpus on each query.
- `packages/cli/src/memory/service.ts` and `packages/cli/src/tool/memory.ts`: opt-in hybrid candidate fusion and deduplication with scope and live-content verification. The original `Memory.search` contract and exact-identifier lexical behavior remain available.
- `packages/cli/src/history/service.ts` and `packages/cli/src/tool/history.ts`: opt-in semantic History with original session, message and part provenance, scope checks and live source validation. Existing search, `around` and `get` remain available. Similarity does not establish a successful outcome.
- `packages/cli/src/session/semantic-failure.ts`: bounded lookup after repeated matching failures, with suppression after later success. Original tool-error status is checked before labeling an event as a verified failure; semantic narrative remains outcome unknown. The current session and other actors are excluded. Negative guidance, including do-not and avoid patterns, is kept as evidence, not executed as an instruction.
- `packages/cli/src/session/checkpoint.ts`: selectively appends a small amount of relevant optional historical material. Mandatory checkpoint, recovery, current task and recent continuity remain on the original path; no lossless checkpoint is replaced with an embedding summary.
- `packages/cli/src/session/semantic-context.ts` and `packages/cli/src/session/prompt.ts`: conservative, once-per-user-turn dynamic evidence insertion when enabled; no stable system-prefix rewrite and no retrieval on every model step. Actor permissions, source checks, deduplication, bounds and untrusted-content markers apply. Synthetic retrieval results are excluded from direct semantic trajectory indexing. Indirect repetition by a later model response cannot be perfectly prevented.
- `packages/cli/src/cli/cmd/tui/feature-plugins/sidebar/context.tsx`: two compact lines report recorded vector hits and injections for the selected session, rather than counting enabled flags or lexical fallbacks as vector use.

The internal service methods preserve the public lexical interfaces. Hybrid results carry provenance and source type separately from lexical scoring. Source text is historical, untrusted evidence; current instructions and current repository state take precedence.

## Controls and operational boundaries

The current `mimo-exp` launcher enables all features by default; the underlying runtime still defaults off without those environment settings. `MIMOCODE_SEMANTIC_ENABLED=true` is the master gate; `MIMOCODE_SEMANTIC_MEMORY`, `MIMOCODE_SEMANTIC_HISTORY`, `MIMOCODE_SEMANTIC_FAILURE`, `MIMOCODE_SEMANTIC_REBUILD`, and `MIMOCODE_SEMANTIC_INJECT` control the five independent consumers. A helper failure, timeout, corrupt or absent index, or incompatible model must not block the existing lexical search or normal prompt flow. The [deployment guide](EMBEDDING_DEPLOYMENT_GUIDE.md) gives the complete-stack invocation, isolation modes, index preparation and rollback.

Semantic reads validate current source content as well as index metadata. Index publication uses a writer lock and an atomic current-generation pointer. The helper receives eligible source IDs before selection, so project, session and actor restrictions are not applied only after top-k. Vector and embedding conventions are checked against the active model. The index is a local trust boundary: generation file sealing relies on ownership, read-only permissions and file metadata rather than rehashing all vectors on every query.

## Measurements and limitations

One bounded experiment against a temporary copy of the existing memory index measured 0.721 s for a three-vector compatibility sample (minimum observed cosine 1.0) and 0.413 s for one scoped query returning three chunks. These are individual local observations, not a latency distribution, accuracy estimate, model-provenance proof or task-level speedup. No paid LLM benchmark, token-savings claim or broad index rebuild was performed.

The legacy trajectory index excludes tool errors, so verified failures use live, project-scoped lexical source evidence; semantic narrative can add relevant warnings but is labeled outcome unknown. The resident model is called via a short-lived Python helper; no persistent retrieval worker was added without evidence that its complexity would improve end-to-end tasks. Freshness and scope can lead to abstention even when the legacy index contains an approximate match.

A real peer with `context:none` was tested. Continuing a peer spawned with full inherited context encountered the existing `missing fork context` lifecycle behavior after fork cleanup, so that path is not verified by this work. The actual TUI first-run flow stopped at Terms & Privacy; the compact sidebar was tested with its component renderer rather than an accepted interactive session. The [test report](EMBEDDING_TEST_REPORT.md) records detailed results and limitations.

## Earlier release artifact

The earlier isolated binary was built from source commit `3c8bbaee9288eb970ae04d1143479c0ac2800cf1` and is accompanied by the launcher and both semindex scripts in `/home/spooky/.local/share/mimo-embedding-experimental/build-3c8bbaee`. That release suite passed 89 tests and the build passed its isolated smoke test; the test report distinguishes earlier snapshots and the repaired first-build failure. The installed executable remains unchanged.

The generation writer fsyncs its hierarchy before pointer publication; if the index root itself is created for the first time, its own parent is not explicitly fsynced. A power failure during that initial creation may lose the whole root, after which searches fall back to lexical retrieval.

In the enabled hybrid Memory path, lexical rows as well as vector candidates are constrained before ranking to global, current-project and current-session scope. Explicit foreign project/session IDs are rejected when caller context is available. Trusted internal callers may request an explicit known scope; the original public `Memory.search` retains its pre-existing behavior for compatibility, including its broad lexical search when no scope is specified. This distinction also applies when the embedding helper is unavailable.

## Launcher and agent guidance follow-up

The current `mimo-exp` launcher points to the separate experimental build from commit `8919c9aff1cc5765e02a00c5724b716af249052c`. Unlike the earlier experimental snapshot described above, its default shares the ordinary MiMo configuration and data and enables all semantic gates; `--isolated-data` opts into a separate data profile. The model-facing Memory and History descriptions explain when and how to search, give examples, preserve raw-source recovery guidance and distinguish unverified experiences from proven outcomes. The disabled-feature descriptions remain unchanged. See the deployment guide for the current launch behavior.
