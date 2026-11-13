# Native embedding implementation ledger

## Baseline and ownership

- Target: isolated `feat/native-embedding-p0p1` worktree based on installed commit `26d1f3a601ab29533a2eaf787895236b92c9aed7`; overlay commit `b3a93f68` contains six existing local patches. The production checkout, executable and existing indexes are not integration targets.
- Bun 1.3.14 is invoked explicitly; 44/44 overlay baseline tests passed. User prohibited push, pull and production binary replacement. External updater and installed CLI are not modified.
- Team uses persistent subagents and this file as the durable contract/ledger. Independent review will be performed by a worker who did not write the reviewed surface, on a frozen tree; if unavailable, report NOT INDEPENDENTLY REVIEWED.
- Infrastructure worker owns `packages/cli/src/semantic/**`, `packages/cli/script/semindex*`, and their focused tests; only this worker edits the shared semantic contract.
- Memory worker owns `packages/cli/src/memory/service.ts`, `packages/cli/src/tool/memory.ts`, `packages/cli/src/tool/memory*.txt` and its focused tests. History worker owns `packages/cli/src/history/service.ts`, `packages/cli/src/tool/history.ts`, `packages/cli/src/tool/history*.txt` and its focused tests. No shared edits. Agent-owned paths require coordination before another worker changes them.

## Frozen first-stage contract

Module `packages/cli/src/semantic/candidates.ts` exports:

```ts
export type SemanticFeature = "memory" | "history" | "failure" | "rebuild" | "inject"
export type SemanticCandidate = {
  source: string // canonical memory path or original history part ID
  text: string // chunk; always untrusted
  signature: string // chunk content fingerprint
  rank: number // one-based, never a calibrated confidence
  sessionID?: string
  messageID?: string
  partID?: string
  time?: number
  kind?: string
}
export type SemanticQuery = {
  corpus: "memory" | "traj"
  query: string
  allowed: readonly string[] // authoritative eligible source IDs, applied before top-k
  limit: number
  signal?: AbortSignal
}
export type SemanticResult = { status: "ok"; hits: SemanticCandidate[] } | { status: "unavailable" }
export function enabled(feature: SemanticFeature): boolean
export function search(input: SemanticQuery): Promise<SemanticResult>
```

`enabled` requires `MIMOCODE_SEMANTIC_ENABLED=true` and independent default-off flags `MIMOCODE_SEMANTIC_MEMORY`, `_HISTORY`, `_FAILURE`, `_REBUILD`, `_INJECT` (prefix `MIMOCODE_SEMANTIC` for each). `search` is bounded, cancellable, returns unavailable on all operational failures without throwing; never embeds in process, never builds an index on search, and does not log text. The provider filters allowed IDs before top-k, validates generation/model/vector compatibility, and refuses legacy unverified indexes. Every consumer also checks current authoritative DB row and current source content/scope immediately before display/injection. Exact identifiers and lexical path stay deterministic. Search text is untrusted evidence and outcome is unknown unless independently verifiable. No global implicit project widening. Memory `search` and History `search/around/get` retain existing signatures/semantics; hybrid outputs use separate internal types. Rank fusion never calls cosine or RRF a BM25 score. Source identity, time and message/part IDs are preserved.

## Evidence and decisions

- Stage 0: isolated worktree created; six overlays applied and committed. Baseline test command: seven overlay test files; 44 passed, 0 failed.
- The git-workflow skill was invoked after overlay baseline commit. Its request to fetch/push/open a PR conflicts with the user's explicit prohibition; all further local commits use the skill's checker and gitmoji convention, with no push.
- Direct application-code edits by integration authority: none. Independent reviewer has not yet reviewed a frozen artifact.
- Remaining capabilities: P0 infrastructure and Memory; P1 History, failure, rebuild, automatic injection; integrated tests, isolated build, documentation.
- Decision 1: `signature` is SHA-1 of UTF-8 chunk text, truncated to 12 lowercase hex characters, matching existing semindex metadata; all consumers revalidate against the live authoritative source. This is a content fingerprint, not a security signature.
- Decision 2: installed legacy manifests cannot establish model provenance; semantic access fails closed until an explicit safe snapshot/attestation creates a compatible generation. A bounded sample can provide evidence, not proof that every historic vector used the same model. Never mutate or re-embed the existing corpus as an automatic search side effect.
- Stage 1 provider commit `570ca1df`: reviewed adapter/helper, independently ran 7 focused tests successfully. A subsequent ctime/mode integrity hardening was made after that snapshot and requires its own tests/review before integration.
- Stage 1 Memory commit `ca30dd19`: reviewed service, tool and fixtures; independent focused suite 16 passed. Current `Memory.search` remains unchanged; default-off tool path uses scoped hybrid search. Review found and worker corrected duplicate-chunk rank inflation, unconditional tool description changes, incomplete exact-ID bypass and fixture cleanup.
- History combined suite had 16 pass/1 fail in an independent run, despite separate files passing for worker; test preload isolates separate processes, so combined-file interaction is under investigation. Do not treat the slice as integrated until reproduced and fixed.
- Stage 3 rebuild assigned to the Memory worker with separate file ownership; all mandatory checkpoint and recovery sections must remain unchanged.
- Provider hardening commit `fb7fd8bb`: immutable generation file mode/ctime verification added; independently reran 7 focused provider tests successfully.
- Review of the initial incremental writer found unverified legacy vectors could acquire a current model digest, potential mixed-model updates, old trajectory deletion/edit gaps and pointer-read races. Writer remains unaccepted; owner is correcting and adding tests. Existing legacy index remains untouched.
- Preliminary History review found unchanged-off prompt/format regressions, potential expensive legacy-chunk join, exact-identifier gaps and stale source validation against FTS rather than original part. Owner is correcting. One combined test invocation had a failure; separate process isolation rules out the earlier hypothesis of cross-process database collision.
- History commit `44b3cddf`: independent combined history suites 20 passed. Review corrected FTS event time versus original part creation time, stale preview races, project filtering and combined-fixture cleanup. Semantic outcomes are explicitly unknown.
- Rebuild commit `49a5196e`: independent focused and existing renderer suites 14 passed, one pre-existing writer test skipped (fixture cannot start writer). Mandatory context and default-off behavior are retained; semantic evidence is scoped, bounded and direct synthetic trajectory indexing excluded.
- Maintained index commit `c1704559`: independent semantic suite 14 passed, including legacy/model/version refusal, scoped pre-top-k, cancellation, 5-second process timeout, incremental updates, deletion and fault after pointer publication. Existing legacy indices were not modified. Full bounded trajectory source scan occurs on update; vector inference remains incremental.
- Stage 3 ownership: Memory worker owns prompt/reminder/automatic context plus integration with failure module; History worker owns the separate repeated-failure module. Infrastructure worker owns isolated build scripts, launcher and deployment guide. No agents edit the same application files.
- Bounded local experiment: in a disposable directory with read-only links to the existing legacy memory files, attestation copied/validated a separate generation; 3 model samples had minimum cosine 1.0, elapsed 0.721 s. A single-source scoped query returned 3 chunks in 0.413 s. One warm observation each; no relevance judgments and no production index writes. Sample compatibility does not establish every vector's provenance.
- Failure module commit `763a1c7d`: independent combined failure/History suite 27 passed, including repeated error detection, later success suppression, outcome unknown, live source scope, abort and 2.5-second deadline.
- User requested two compact vector-usage lines in the TUI right sidebar. History worker owns UI and minimal optional tool-result activity metadata; counts must reflect actual session results/injected evidence, never flags or fallback as usage. Impeccable context resolved this as a narrow refinement of existing TUI; no PRODUCT/DESIGN file exists. Drive-mimo isolation is mandatory for any TUI test.
- All three workers hit a shared usage limit at 14:04 local time; their uncommitted files remained in place. The user asked to resume them; existing sessions were reactivated without resetting the worktree.
- User clarified negative experience and explicit avoid/do-not patterns must be used. Current vectors exclude `tool_error`, so semantic narrative recall alone is insufficient. History worker is adding bounded project-scoped lexical retrieval of previous errors, with original terminal tool status verification, explicit failure vs unknown labels, source IDs and no claims of success. Prompt worker will preserve negative wording and evidence provenance.
- Independent read-only review at frozen commit `763a1c7d` found P1: failure retrieval had no runtime caller. Accepted; prompt worker is wiring it, and the finding remains OPEN until a real failure-only prompt integration test passes. No other material findings reported for that frozen scope.
- Build/launcher/guide commit `ba0cc688`: independently ran `bash -n` and `script/test-embedding-experiment.sh` successfully; actual build remains unrun until final tree. Experimental launcher defaults to isolated data and disabled flags; shared-data mode is explicit.
- Initial 17-file integration run: 81 pass, 1 fail because vector activity fixture chose the first allowed file from residual global fixtures; source freshness validation correctly rejected it. Fixed fixture to select its explicit valid source and clean its own files. Independent rerun: 84 pass, 0 fail, 400 assertions across 17 files, prior to last actor-isolation follow-up; must rerun on final snapshot.
- Workspace `bun run typecheck` passed once on the integration tree before the final follow-up. Two-line TUI component renderer passed at 42 columns; actual first-run TUI was stopped at Terms & Privacy without acceptance. Impeccable detector on changed sidebar returned `[]`.
- Negative experience: current implementation explicitly checks live tool-error status and signature, scopes project and excludes current session before limiting, labels verified failure versus unknown narrative, and preserves a slot for a semantic warning. Additional same-project actor-isolation check is in progress.
- Independent packaging review found build.ts smoke test could initialize/clear shared cache under inherited home. Accepted; build-script owner is fixing scratch-home isolation and adding a regression test. Do not build until fixed.
- Independent packaging review found shared-cache initialization risk in the build smoke. Fixed in `7b1457eb`: build/smoke use isolated scratch HOME, MIMOCODE_HOME, XDG/config/index paths; fake-build regression passed. Installed binary hash remains unchanged.
- Negative evidence commit `d3c39ebd`: raw failed attempts are verified against current source parts, current session and actor are filtered before ranking, old empty actor IDs normalize to main, and related do-not guidance is kept distinct from verified failure. Independent focused suite 33 passed.
- Sidebar commit `996e86a4`: two compact rows count recorded semantic Memory/History hits and explicitly tagged context/rebuild injections. Independent UI/tool/rebuild suite 15 passed; fallback does not increment semantic counters.
- Prompt integration commit `5e5e064b`: independent prompt/negative/prefix suite 90 passed, including real spawned peer with context:none and subagent isolation. Full-context peer continuation after spawn remains unverified because existing fork context is cleared, producing `missing fork context`.
- The prior independent finding (failure retrieval lacked a runtime caller at `763a1c7d`) is closed in `5e5e064b`, subject to final integrated gates.
- Final frozen `bed58d81` gate: 85 integration tests passed across 17 files, 68 prompt lifecycle tests passed, workspace typecheck passed, and isolated fake-build checks passed. No paid tests were run.
- Independent reviewers found (1) unsanitized checkpoint source paths, (2) unquoted multiline hybrid tool snippets and unsanitized path display, and (3) missing parent-directory fsync on first generation publication. Owners assigned adversarial tests and fixes; findings remain OPEN until reviewed and tested.
- First real experimental build at `bed58d81` failed before publication because detached workspace packages did not receive their own dependency overlays. No artifact was published. Packaging owner is extending the overlay and test; the installed executable remains unchanged.

- Independent findings closed: generation parent fsync in `473727eb`; detached package dependency overlays in `d9427651`; quoted tool evidence in `5aecf153`; quoted and separator-normalized checkpoint evidence in `5f829786`. Independent follow-up reviewers found no further concrete defects; an initial-root parent-fsync caveat is recorded in the reports.
- Final source `5f829786`: 87 integration tests passed, workspace typecheck and packaging checks passed, real detached build succeeded. Isolated launcher `--version` and `debug skill` passed, including the Codex marker and six updater-pruned skill names. Experimental binary path is recorded in the deployment guide; installed binary checksum remains unchanged.

- A subsequent scope review identified that unscoped FTS candidates in enabled hybrid Memory could include foreign projects/sessions before vector fusion. Fixed and independently reviewed in `3c8bbaee`; filters apply before lexical top-k and remain active during fallback, while `Memory.search` is unchanged. U+0085 and other separators in injected context were fixed in `f22e9c3b`.
- Delivered source `3c8bbaee`: final 17-file suite 89 passed / 0 failed / 443 assertions; prompt suite 68 passed; typecheck passed. Detached build and independent isolated launcher/skills smoke passed. Delivered artifact path and SHA-256 appear in the reports.
- Launcher guidance refreshed for the shared-data default: `mimo-exp` uses existing MiMo config/data, all six semantic gates default on with the master flag as kill switch, and `--isolated-data` is opt-in (`--shared-data` remains an alias). Launcher auto-update is disabled. Existing memory/traj snapshots are attested copies of legacy indexes; three sample documents per corpus had minimum cosine 1.0 (memory) and 0.99999988 (trajectory). The original indexes were not modified, search does not reindex, and manual `update` remains explicit. Memory/History model-facing descriptions and query schemas now match active semantic flags while preserving their original disabled descriptions. Thirty focused tests passed. Installed link `/home/spooky/.local/bin/mimo-exp` targets `/home/spooky/.local/share/mimo-embedding-experimental/build-16f73027/mimo-embedding-experiment`, built from `16f730276b39f11864b803fe44e712e455ea08b7`; no empirical task gains are claimed.

- Latest follow-up `8919c9af`: opt-in Memory and History tool descriptions include schema-valid usage examples, exact-vs-conceptual query guidance, failure/success provenance and source verification. Off-mode descriptions retain their original text; feature gates were tested independently. Final focused suite: 31 passed; workspace typecheck and launcher tests passed; no embedding speed benchmark was run during this follow-up. `mimo-exp` now links to `build-8919c9af`; existing running processes were not interrupted.

- Experimental checkout merged upstream `c9c91d7b` in place at `24077d45`; no third branch was created. Subsequent fixes protect failure credentials, owner-restrict new vector generations while retaining legacy read compatibility, and preserve trusted internal subtask dispatch with the existing local subagent restrictions. The experimental 20-file suite passed 130 tests; typecheck passed. `a03c78d0` is the built source ref; `mimo-exp` points to its artifact and all six semantic defaults remain enabled. Existing memory/traj generations returned results using the new helper. The `update-mimo-exp` command was installed separately; its isolated tests and real `check` passed.

- Write-driven index maintenance added after `a03c78d0`. `semindex.py update` gained a targeted mode (`--source`, `--drop`) that re-reads only the named sources and never prunes from absence; a targeted run keeps the rest of the generation and the manifest intact, which the maintained-index suite asserts by following a targeted run with a full reconcile that must report `already up to date`. `packages/cli/src/semantic/indexer.ts` observes the completed lexical writes (`File.Event.Edited` under the memory root, `MessageV2.Event.PartUpdated`/`PartRemoved` for trajectory rows), coalesces them behind a three-second trailing debounce, and runs one serialized updater child per batch, falling back to a full reconcile above 400 targets. It is started detached from the instance bootstrap, is inert unless the master gate, `MIMOCODE_SEMANTIC_INDEX` and `MIMOCODE_SEMINDEX_UPDATER` are all present, and never runs on the search path. Launcher exports the updater path and defaults the new gate to `true`; the updater script and its isolated test now validate seven launcher gate defaults. Verification on this tree: semantic suites 42 passed with the gates unset, package typecheck passed, launcher and updater isolated tests passed.
