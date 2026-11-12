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
