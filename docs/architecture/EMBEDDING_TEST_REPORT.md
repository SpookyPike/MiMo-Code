# Native embedding integration test report

## Scope and method

All tests use the isolated implementation worktree and the existing Bun 1.3.14 installation. No paid model-comparison benchmark, full re-embedding, installer or production binary replacement was performed. Source and runtime checks are deterministic unless stated otherwise. Test data is synthetic except for the explicitly described, temporary, read-only-linked local index compatibility experiment.

## Baseline and final integration checks

- Six overlay patches: seven baseline test files, 44 passed, 0 failed, before feature work.
- Final integration snapshot `bed58d81`: 85 passed, 0 failed, 409 assertions across the 17-file suite below. This covered provider failure/cancellation, generation validation and maintenance, Memory and History lexical/hybrid paths, actor/session scope, failed experience, rebuild, prompt-prefix checks, sidebar rendering and tool activity. The snapshot preceded independent-review fixes; the final integrated rerun is recorded below.
- At `bed58d81`, `bun test --timeout 30000 ./test/session/prompt.test.ts`: 68 passed, 0 failed, 262 assertions. These are the existing prompt lifecycle tests; focused prompt/negative/prefix integration previously passed 90 tests.
- At `bed58d81`, `bun run typecheck`: passed across workspaces and script configuration.
- At `bed58d81`, `bash -n script/build-embedding-experiment.sh script/mimo-embedding-experiment script/test-embedding-experiment.sh` and `script/test-embedding-experiment.sh`: passed. The initial fake-build test did not detect missing package-local workspace dependency overlays: the first real build failed before artifact publication with unresolved imports. The packaging correction and successful real rebuild are recorded below.
- Existing checkpoint renderer/recovery suite: 14 passed, one existing writer fixture skipped because it does not initialize actor/SessionPrompt/tool setup. A skip is not counted as a pass.
- Sidebar component rendering was tested at 42 columns. An isolated real TUI was not operated past its Terms & Privacy screen; no acceptance was performed.

Run the principal suite from `packages/cli`:

```bash
PATH="$HOME/.bun/bin:$PATH" bun test --timeout 30000 \
  ./test/semantic/candidates.test.ts ./test/semantic/semindex-helper.test.ts \
  ./test/semantic/semindex-e2e.test.ts ./test/semantic/semindex-maintained.test.ts \
  ./test/memory/semantic-memory.test.ts ./test/memory/service.test.ts \
  ./test/history/semantic-history.test.ts ./test/history/service.test.ts \
  ./test/session/semantic-failure.test.ts ./test/session/semantic-context.test.ts \
  ./test/session/semantic-rebuild.test.ts ./test/session/prefix-snapshot.test.ts \
  ./test/cli/tui/sidebar-vector.test.tsx ./test/cli/tui/sidebar-context.test.tsx \
  ./test/tool/vector-activity.test.ts ./test/tool/memory.test.ts ./test/tool/history.test.ts
```

## Local model observation

A disposable directory with read-only links to the existing legacy memory files was used for an explicit compatibility sample and scoped search. Three sampled document vectors had minimum cosine 1.0 against the resident model; attestation took 0.721 s. One scoped search returned three chunks in 0.413 s. These single warm observations neither establish relevance quality nor prove model provenance for all existing vectors; source corpora and the original index were not modified.

## Known limits

The tests do not establish task completion improvements, token savings, prompt-cache provider hit rates, or retrieval precision over representative tasks. No paid LLM benchmark was run. Full-context peer continuation remains unverified because an existing actor fork lifecycle test encountered `missing fork context`; a peer spawned with `context:none` and subagent isolation were exercised. Model failure and missing or corrupt generation are tested as fallback cases, but real crashes or machine power loss cannot be fully reproduced with unit tests.

## Prior integration snapshot and independent review

Source commit `5f829786181d22acc8fd2f4c79351c1c44a85ca0` passed the principal suite: **87 passed, 0 failed, 426 assertions**, in 17 files (37.65 s). Workspace `bun run typecheck`, shell syntax and `script/test-embedding-experiment.sh` also passed on that source. The implementation authority reviewed the worker diffs; independent reviewers checked prompt/rebuild boundaries, failure/History/sidebar behavior, generation publication, helper/index semantics, packaging isolation and the final output-escaping fixes. Their findings were fixed and retested.

The first real build at `bed58d81` failed because the isolated worktree lacked the reference checkout's package-local dependencies. No artifact was published. The corrected build links each package's existing dependency tree into the detached worktree, with workspace links directed to that worktree; the fake packaging test checks these paths. The final real build succeeded with Bun 1.3.14 and its compiled `--version` smoke test. An independent launcher smoke in a disposable HOME and XDG tree passed `--version` and `debug skill`; the bundled Codex contract marker was present and the six updater-pruned skill names were absent. No interactive terms were accepted.

The experimental binary at that snapshot had SHA-256 `442f0f8cb3d0a0f3ca45ff18dcd877115f36009dce12e21098e92ded56bda5ac`. The installed `mimo.real` SHA-256 remained `d67dc0026b42ee594e657e531ed0f9758c5f67b9ab0da02ef4ea565c28ab11b1` before and after this work. The binary was compiled from the source commit above; later report-only commits do not change the binary source.

Independent review noted a narrow durability limitation: if the semindex root directory itself is created for the first time, its own parent is not explicitly fsynced; a power loss during initial creation could lose the entire root. Normal publication in an existing root fsyncs the generation hierarchy and pointer, and a missing index causes lexical fallback. This was not tested with a physical power failure.

## Delivered source and final rerun

After that snapshot, independent review found and corrected C1/Unicode separator handling in injected context (`f22e9c3b`). Integration review also found that the original unscoped Memory lexical path could admit other projects into enabled hybrid results. Commit `3c8bbaee` filters lexical scope in SQL before ranking and limit, including offline fallback, rejects unauthorized explicit project/session IDs when caller context is available, and retains the unchanged public lexical interface. A separate reviewer checked SQL binding and scope boundaries.

The delivered source commit `3c8bbaee9288eb970ae04d1143479c0ac2800cf1` passed **89 integration tests, 0 failures, 443 assertions** across 17 files (36.71 s); the existing prompt lifecycle suite passed **68 tests, 0 failures, 262 assertions** (22.19 s); workspace typecheck passed. The real detached build succeeded and its compiled `--version` smoke passed. An independent temporary-home launcher smoke again passed `--version` and `debug skill`; the bundled Codex marker was present and all six updater-pruned skill names were absent. The delivered binary SHA-256 is `f4f6fc957ea7d7f72d88e14941b1d8e00463b3fa1b4bb0083fe2cbce85cd7a9c`. The installed binary checksum remained unchanged.

## Agent guidance and default launcher follow-up

For source `8919c9aff1cc5765e02a00c5724b716af249052c`, six focused files passed 31 tests and 201 assertions, including enabled and disabled tool descriptions, independent feature gates, scope, source provenance and failure handling. Workspace typecheck, launcher fixture and the compiled build/version smoke passed. This follow-up did not run an embedding speed benchmark. Existing legacy index files remain intact; the prepared generation snapshots are sampled compatibility attestations, not proof of every vector's origin.
