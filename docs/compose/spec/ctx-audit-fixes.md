---
feature: ctx-audit-fixes
status: delivered
updated: 2026-12-17
source: feat/ctx-opt-integration
---

# Context-opt audit fixes

## Report

Delivered on `feat/ctx-opt-integration` on top of the pre-audit build (`4b4b6720`).
Every S2.1–S2.8 contract is implemented with regression tests, and five independent agy
review rounds were driven to a no-Major verdict.

- **Implementation (W-A/W-B/W-C + integration)**: checkpoint writer/watermark/validator
  fixes (seeded template markers, combined extraction reflections, `preStop` on the final
  turn, MEMORY-only publish attribution, monotonic watermark, Discovered duplicate-title
  semantics, prompt wording); prompt/processor overflow split (`provider-overflow` vs
  `threshold-overflow`), non-blocking rebuild, no-progress guard, split MCP gates,
  semantic-failure tail projection; provider timeout defaults (300 s header / 30 m request),
  tool-paused 480 s stream-idle bound, Codex-proxy `useResponsesApi` opt-out + ephemeral
  session-id omission, `explore` `mcp_tool_search`, bounded indexer stderr and tightened
  protected-heading rules.
- **Review**: rounds 1–2 and 5 by `claude-opus-5-5-medium`; rounds 3–4 by
  `gemini-4-carbon-high` (Claude 5-hour quota exhausted at the time). Rounds 1–4 each
  returned NOT READY with 1–2 Majors (stream-idle bound vs tool execution, Discovered
  carry-forward rejection, MEMORY attribution keyed on the child session, patch-mode
  zero-batch MEMORY-only fires, writer actorID collisions across sessions, settling-writer
  eviction of a queued successor) plus Medium/Minor findings — all fixed and re-reviewed.
  Round 5 (`974ce5cb`) returned **VERDICT: READY** with no Majors; its 1 Medium (one
  project-id source everywhere) and 2 Minors (settle-path test for the guarded remove,
  `ActorWaiter` synthetic filter test) were fixed in the follow-up commit.
- **Verification**: `bun run typecheck` exit 0; 40-file affected suite (checkpoint-*,
  checkpoint-splitover, memory-path-guard, memory-write-gate, prompt-overflow-classification,
  llm-stream-idle, llm, provider-timeout, actor/spawn, actor/group, actor/waiter,
  semantic-context) → 527 pass / 2 fail, the 2 being baseline-identical pre-existing
  spawn tool-list assertions (they fail before the audit too because the exp build's
  `exec` tool is in the legacy tool list). The new terminal-step semantic test and the
  settle-drain context test were mutation-checked (both fail when the fix is reverted).
  `test/tool/write.test.ts` "sets file permissions" fails on a 0664 vs 0644 umask
  difference (pre-existing, environment-dependent).
- **Release**: branch pushed to the fork (`feat/ctx-opt-integration` = `44a35978`); `fork/main`
  merged (`9f18ef4f`); `mimo-exp` rebuilt via `update-mimo-exp update` from `44a35978` →
  `~/.local/share/mimo-embedding-experimental/build-44a35978-20261217T025601Z-126091`
  (version `0.0.0-embedding-experiment.44a3597825c6.20261217T025605Z.126167`).

## [S1] Problem

The experimental harness build (`feat/ctx-opt-integration`) added the patch-mode checkpoint
writer, non-blocking auto rebuild, the no-progress overflow guard, semantic prompt
injection, provider timeout defaults and Codex-proxy cache routing. An independent agy
review (gemini-4-carbon-high, 2026-12-16, conversation `fa82791d-…`) found concrete
defects in those additions (8 concerns + 5 additional defects), all reproduced against the
live tree. This change fixes every finding that lives inside the experimental build.

Success criteria: each finding below has a regression test (or an observable check) and the
integrated build passes `bun run typecheck` plus the affected `bun test` files; an
independent agy review (`claude-opus-5-5-medium`) reports no Majors on the final tree.

## [S2] Design

### [S2.1] Checkpoint template seeds every validation marker
`CHECKPOINT_TEMPLATE` carries the markers the validators require, so a fresh session's
first fire cannot fail with `topic-missing` / `subsection-missing`:
- §1 body: `Topic: (initial session checkpoint)` followed by `(none yet)`.
- §7 body: `### Discovered` + `(none)`, `### Dead ends` + `(none)`.
- §9 body: `### Execution context`, `### Live resources`, `### Session metadata` (each
  `(none)`).
The writer prompt's REQUIRED MARKERS block keeps telling the writer to replace them.

### [S2.2] Extraction reflections carry errors and do not spend corrective rounds
In `plugin/checkpoint-splitover.ts`:
- When a fire has both `extract-required` and `error` violations, the reflection is
  `buildExtractionReflection(extractRequired, { patchMode })` followed by
  `buildReflectionMessage(errors, …)` — the writer sees both in one round. Same combine in
  `runLegacyMode`.
- `extract-required` no longer increments `correctiveRounds`; it has its own cap
  `extractRounds < 1` on `PatchState` (a second extraction request is abandoned like a
  ceiling hit). `writer_patch_max_corrective_rounds` (default 1) now bounds only
  validation-error rounds.

### [S2.3] actor.preStop runs on the final allowed turn
`actor/spawn.ts`: the preStop hook validates/publishes after the last permitted turn too.
Only re-entry is capped: after `MAX_PRE_REACT` re-entries a continuing decision publishes
`HookEvent.ReActMaxReached` and ends the loop, but the final turn's preStop has already
run (so a valid final patch/legacy edit can still publish).

### [S2.4] Watermark is monotonic and a MEMORY-only fire counts as progress
- `CheckpointContext` gains `memoryHashAtStart`. Both publish paths (patch mode in
  `runPatchMode`, legacy in `recordLegacyPublish`) accept the fire as changed when
  `checkpointChanged || memoryChanged`, where `memoryChanged` counts only when the memory
  write guard attributed a checkpoint-writer edit to this attempt AND the file hash moved
  (a project-shared MEMORY.md edited by the main agent or another session's writer is not
  this fire's progress). Attribution is keyed by ACTOR + writer child session
  (`markMemoryWrite(actorID, writerSessionID)` via `findByActor`): the writer's tools run
  in its CHILD session while the attempt context is stored under the parent session + actor
  id, and actorIDs collide across sessions (each fire spawns a fresh child session, so the
  id is always `checkpoint-writer-1`) — the attempt records `writerSessionID` at spawn and
  `findByActor` / `markMemoryWrite` / the `checkpoint_patch` tool match on it.
  `CheckpointContext.remove(sessionID, actorID, writerSessionID)` is generation-guarded so
  a settling writer cannot evict a queued successor that reused the slot, and `set()`
  clears the slot's stale publish record; the writer's own removal runs before the pending
  writer is drained and again in the settlement `Effect.ensuring`. The project id is
  resolved from one source everywhere it matters — `InstanceState.context` (writer prompt,
  memory snapshot, write guard, rebuild loader), never the raw `Instance.current` ALS
  (absent or another project's on a detached fiber) and not the possibly stale session row.
  In patch
  mode a MEMORY-only fire sends no batch and still publishes (the empty-batch gate applies
  only when the memory hash did not move). A MEMORY-only publish skips the no-op rename, records the publish
  and does NOT reset notes (notes reset only when checkpoint.md itself changed); neither
  changed → no publish, no notes reset, `checkpoint.publish.no_change` telemetry. A bare
  notes drain alone is not enough.
- `tryStartCheckpointWriter` "no new covered range" check uses `endMessageID <=
  lastCheckpointMessageID` instead of `===`.
- The watermark DB write is guarded monotonic: set only when the column is NULL or `<
  endMessageID` (never move backward under non-blocking rebuild).
- `prompt.ts rebuildEnsuringCheckpoint`: when `rebuildFromCheckpoint` returns false and the
  second `hasCP && boundary` probe now sees a boundary (writer committed between the two
  reads), retry `rebuildFromCheckpoint` once instead of returning `insert-failed`.

### [S2.5] Writer budgets, accounting and context registration
- `checkpoint-patch.ts`: `patch.patchTokens` is recomputed over the next unique-section
  batch set (`next.reduce(sum Token.estimate(body))`), not accumulated; a resent section
  stops double-counting. `writer_patch_max_batches` keeps its documented distinct-sections
  meaning; default changes 3 → 11 (schema text + code) so a full 11-section fire does not
  fall back.
- `checkpoint.ts`: `aggregateWriterCacheMetrics` is called with `writerChildSession.id`.
- `CheckpointContext.set` runs synchronously via `actor.spawn({ onActorID })` before the
  writer's first turn (prior titles loaded before spawn, base snapshot already captured).
- `checkpoint-validator.ts extractDiscoveredEntries` matches `### Discovered` anywhere in
  the document (multiline anchor; stops at the next `## ` or `### ` heading). The
  duplicate-title rule flags only genuinely duplicated entries: a carried-forward entry
  whose block is byte-identical to the prior document is not a duplicate, and an entry of a
  prior title refined in place (edited block) is only a `warn` (never blocks the publish);
  a title repeated within the candidate still errors.
- `File.Event.Edited` for `checkpointPath(sessionID)` is published from the checkpoint
  settle watcher (where `Bus.Service` is in scope) only when checkpoint.md itself changed
  (`PublishRecord.checkpointChanged`); a MEMORY-only publish is silent.
- Prompt wording: the writer prompt's tool list includes `checkpoint_patch` for patch-mode
  fires; `renderActiveIntent` keeps the verbatim instruction consistent with Rule 1.5
  (quote only when it is the commitment-style request being written into §1, and skip
  provenance/synthetic messages).

### [S2.6] Overflow classification, non-blocking rebuild and no-progress guard
- `processor.ts` returns distinct results: `"provider-overflow"` (agent-loop `halt` hit
  `ContextOverflowError`) and `"threshold-overflow"` (post-step usage ≥ trigger).
- `prompt.ts` post-step overflow handling:
  - main tries `rebuildEnsuringCheckpoint` regardless of `noProgress`; for
    `threshold-overflow` it is non-blocking (`waitForWriter:false`), for
    `provider-overflow` it waits (`waitForWriter:true`).
  - main `threshold-overflow`: rebuild → continue; else if `!noProgress` compact anyway
    (existing); else never compact and never fail a successful step — return `"continue"`
    only when `classification.type === "continue"`, else `"break"`.
  - `stopOnNoProgressOverflow` runs only on the hard `provider-overflow` path (main and
    subagents alike) and persists `handle.message.error = error.toObject()` before
    publishing the error event, so the actor is reported failed rather than success. A
    subagent `threshold-overflow` with no progress never compacts and never fails a
    successful step — it follows `classification.type` like main.
  - pre-call threshold check: `noProgress` gates only the compaction fallback, not the main
    rebuild path.
- MCP allowlist gate: separate `agentMcpOpen = agentToolAllowlist?.has("mcp:*")` from
  `actorMcpOpen = whitelist?.has("mcp:*")` — `available` uses the agent one, `searchable`
  and the execution rejection use the actor one. An explicit restricted actor whitelist is
  no longer widened by its agent's sentinel.
- `semantic-failure` injection at `step > 0` no longer mutates `lastUser`: it persists a
  `synthetic:true` text part on `lastAssistantMsg` with `metadata.tailUserReminder = true`
  (reminder marker dedupe preserved, untrusted metadata preserved), and `message-v2.ts`
  projects such parts as a trailing synthetic `role:"user"` message after that assistant
  message (same seam as `syntheticGroups`); the part is skipped from
  `assistantMessage.parts`. The block runs only after the terminal-step classification
  (`classifyAssistantStep`) lets the step continue — never on a step that is exiting — and
  actor `finalText` readers (`actor/spawn.ts`, `actor/group.ts`) ignore `synthetic` text
  parts, so a peer's deliverable/return header is never replaced by the recall.

### [S2.7] Provider timeouts and stream idle bound
- `provider.ts`: `DEFAULT_HEADER_TIMEOUT = 300_000` applies to every provider via
  `resolveHeaderTimeout(headerTimeout)` (number wins, `false` disables, unset → default);
  the built-in OpenAI loader's redundant headerTimeout option is removed. The header timer
  is cleared once headers arrive (existing `.finally`).
- `provider.ts`: `DEFAULT_REQUEST_TIMEOUT = 1_800_000` (30m total wall-clock from fetch
  start to stream EOF); explicit `timeout` number wins, `false`/0 disables. Schema
  descriptions in `config/provider.ts` updated.
- `llm.ts`: `DEFAULT_STREAM_IDLE_TIMEOUT = 480_000` bounds the gap between emitted
  `fullStream` events while no tool call is outstanding — the deadline is paused/reset
  while any tool call has been emitted and its result/error has not arrived (a long tool
  step must not trip the bound), and the provider's `chunkTimeout` is not inherited (it
  remains the HTTP body stall detector). On a genuine idle gap the attempt controller is
  aborted and the failure carries `code: "ETIMEDOUT"` so `fromLiveError` maps it to a
  retryable `APIError` and `SessionRetry` retries it.
- Codex-proxy: `provider.ts` only forces `@ai-sdk/openai` when `options.useResponsesApi !==
  false`; `llm.ts` sends the per-actor `session-id` header only for non-ephemeral requests.
- `agent.ts`: `explore`'s `toolAllowlist` gains `mcp_tool_search` alongside `mcp:*` (the
  permission rules still gate execution).

### [S2.8] Semantic indexer and rebuild-budget guards
- `semantic/indexer.ts`: updater `run()` captures a bounded stderr tail (≤ 2 KB) and logs
  it with the failure instead of `stdio: "ignore"`.
- `rebuild-files.ts`: `isProtectedHeading` matches only `## Rules` / `## Constraints`
  headings (`/^\s*##\s+(?:rules?|constraints?)\b/i`); `budgetProse` does not apply
  protection to a notes file (basename `notes.md`).

## [S3] Out of scope
- Backporting exp fixes (`b688a565`, `f0061595`, `9a69e4e6`, the fixes here) to the main
  build / `~/.local/share/mimo-main/patches` — project rule: harness changes land in the
  experimental build only; main checkout stays untouched.
- `rebuild_optional_total` not bounding mandatory blocks (documented design).
- Semantic retrieval timeout budgets (2.0–2.5 s) unchanged; only the fixes listed in S2.
- User-config permission overrides being able to relax `explore`'s read-only ruleset.
- Upstream `768055cd` (SQLite merge module) and any TUI display change.

## Tasks
- [x] T1: Checkpoint writer/watermark/validator fixes (W-A; S2.1, S2.2, S2.3, S2.4, S2.5)
  — acceptance: new/updated unit tests cover template markers, combined extraction
  reflection + extractRounds cap, preStop on final turn, MEMORY-only/unchanged publish
  rules, monotonic watermark guard + `<=` boundary check, patchTokens recompute + default
  11, child-session cache metrics, onActorID registration, Discovered regex, File.Event.Edited
  publish, prompt wording; affected `bun test` files + `bun run typecheck` pass.
- [x] T2: Prompt/processor overflow, MCP gate, semantic-failure tail (W-B; S2.6, S2.4
  TOCTOU retry) — acceptance: processor returns `provider-overflow` vs
  `threshold-overflow`; tests cover writer-pending on continuing vs finished step,
  no-progress never fatal on soft overflow, `handle.message.error` set on hard no-progress
  stop, rebuild retried on TOCTOU, split MCP gates, tail reminder projected as synthetic
  user message; affected `bun test` files + `bun run typecheck` pass.
- [x] T3: Provider timeout/idle-bound, Codex/MCP headers, indexer/rebuild guards (W-C;
  S2.7, S2.8) — acceptance: tests cover universal headerTimeout default + disable +
  override, 30m request default, stream idle ETIMEDOUT retry classification, ephemeral
  session-id omission, useResponsesApi:false respected, explore allowlist entry, bounded
  stderr log, tightened protected headings + notes exemption; affected `bun test` files +
  `bun run typecheck` pass.
- [x] T4: Integrate T1–T3 into `feat/ctx-opt-integration`, run gates (depends: T1,T2,T3)
  — acceptance: `bun run typecheck` and the full affected `bun test` set green on the
  merged tree; cross-surface review of prompt.ts/checkpoint.ts interactions.
- [x] T5: Independent agy review, `claude-opus-5-5-medium`, until no Majors (depends: T4)
  — acceptance: review covers the frozen commit diff against the spec; every Major fixed
  and re-reviewed; final report has no open Major.
- [x] T6: Finalize spec, merge `fork/main`, build exp via `update-mimo-exp` (depends: T5)
  — acceptance: spec status delivered + Report filled; commits pushed; `mimo-exp` points
  at the new build.

## Journey log

- **2026-12-16** — agy review (gemini-4-carbon-high, conversation `fa82791d-…`) of exp
  @ `4b4b6720` vs main-built source (`0f3c9de4` + 46 patches) produced 8 concern verdicts
  and 5 additional defects; the same conversation then ruled on 6 design decisions
  (tail projection for semantic-failure, MEMORY-only publish rule, timeout split, extract
  rounds cap, distinct-section batches default 11, threshold vs provider overflow loop
  exit). All rulings are folded into S2.
- **2026-12-16** — main-build backport is out of scope by project policy (harness changes
  stay on the experimental build); recorded in S3.
- **2026-12-16** — agy review round 1 (`claude-opus-5-5-medium`, commit `0f6f4856`):
  NOT READY — 2 Major, 1 Medium, 3 Minor. Major 1: the stream idle bound counted tool
  execution time (a tool gap of 8 min trips ETIMEDOUT and retries the tool) — fixed by
  pausing the deadline while tool calls are outstanding and dropping `chunkTimeout`
  inheritance. Major 2: the re-activated `### Discovered` parse made the duplicate-title
  rule reject carried-forward §7 entries — fixed by comparing carried-forward blocks
  instead of titles alone. Medium: MEMORY.md change attribution; Minor: leftover debug
  line, settle-watcher event location, subagent threshold-overflow still fatal. All fixed
  (spec updated above) before re-review.
- **2026-12-17** — agy review round 5 (`claude-opus-5-5-medium`, commit `974ce5cb`):
  **VERDICT: READY** — no Majors; 1 Medium (the project id was resolved from three
  different sources: session row, `InstanceState.context`, raw `Instance.current`) and 2
  Minors (no test that the settle path passes `writerSessionID` to the guarded remove;
  `ActorWaiter` synthetic filter untested). Fixed: one project-id source
  (`InstanceState.context`) in `tryStartCheckpointWriter` and the rebuild loader; a
  settle-plus-drain test with a repeated writer actorID (mutation-checked against the
  unguarded remove); a waiter fallback test with a trailing synthetic text part.
- **2026-12-16** — agy review round 4 (`gemini-4-carbon-high`, commit `feb6546f`):
  NOT READY — 1 Major, 1 Medium, 1 Minor. Major: writer actorIDs repeat across fires, so
  the settling writer's `Effect.ensuring` `CheckpointContext.remove(parent, actorID)`
  evicted a queued successor's context (and its publish record) — fixed by a
  generation-guarded `remove(..., writerSessionID)` + `set()` clearing stale publish
  records + removing the writer's own entry before draining the pending writer. Medium:
  `assertWriteAllowed` resolved `projectID` from the raw ALS (`Instance.current`), which
  on a detached/foreign-ALS fiber did not match the memory path and silently dropped
  MEMORY.md attribution — fixed to use `InstanceState.context` (and
  `sessionInfo.projectID` in `tryStartCheckpointWriter`). Minor: `ActorWaiter`'s fallback
  `finalText` extraction ignored `!synthetic` — fixed.
- **2026-12-16** — agy review round 3 (`gemini-4-carbon-high`, commit `cc35e27f`; opus
  5h limit was exhausted): NOT READY — 2 Major, 1 Medium, 1 Minor. Major 1: a patch-mode
  MEMORY-only fire sends zero batches, but `runPatchMode` rejected `batches.length === 0`
  before checking `memoryChangedSinceStart` — fixed by gating the no-batches corrective on
  `!memoryChanged`. Major 2: every checkpoint writer gets actorID `checkpoint-writer-1`
  (fresh child session per fire), so `findByActor`/`markMemoryWrite(actorID)` collided
  across concurrent sessions — fixed by recording `writerSessionID` on the attempt context
  and matching on it in `findByActor`, `markMemoryWrite` and the `checkpoint_patch` tool.
  Medium: failure-recall injection ran before `classifyAssistantStep`, so a terminal step
  could receive a synthetic reminder that peer actors read as their `finalText` — fixed by
  moving the block after classification and ignoring `synthetic` text parts in
  `actor/spawn.ts` and `actor/group.ts`. Minor: patch-mode §1 header contradicted Rule 1.5.
  All fixed with tests (incl. a mutation-checked terminal-step test and a cross-session
  actor-collision test) before re-review.
- **2026-12-16** — agy review round 2 (`claude-opus-5-5-medium`, commit `90dee226`):
  NOT READY — 1 Major, 1 Medium. Major: MEMORY.md attribution was keyed on the writer's
  child session, so the attempt context (keyed on parent + actor) was never marked and the
  MEMORY-only publish path was dead — fixed by attributing by actor id (`markMemoryWrite`
  via `findByActor`, guard takes `ctx.actorID`). Medium: refining a carried-forward
  Discovered entry (same title, edited block) was a hard error whose reflection told the
  writer to delete the entry — fixed by downgrading that case to a `warn` (only a title
  repeated in the candidate stays an error). Both covered by updated/new tests.
- **2026-12-16** — after merging W-A/W-B/W-C the tree hung `test/actor/spawn.test.ts`
  (`Instance.disposeAll` timeouts in afterEach). Debugged by codex `gpt-6.2-sol` (medium):
  the async-generator idle wrapper in `llm.ts` (from `ace0d018`) left Effect finalizers
  awaiting `generator.return()` behind a pending `next()` read, stalling cancellation
  before the abort controller ran. Fixed in `a610df49` — the idle deadline now applies per
  Effect stream read; the generator is not wrapped.
