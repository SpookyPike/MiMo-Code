# ORCHESTRATION — ctx-audit-fixes

Profile: lean (task ledger + this file). Workspace: `~/src/MiMo-Code-embedding-p0p1`
(`feat/ctx-opt-integration`). Spec: `docs/compose/spec/ctx-audit-fixes.md`.

## Roster and ownership (one writing worker per worktree)

| worker | actor | worktree | branch | owned surface |
|---|---|---|---|---|
| W-A checkpoint | general-3 | `~/src/wt-ctx-w1` | `feat/audit-a-checkpoint` | session/checkpoint*.ts, plugin/checkpoint-splitover.ts, agent/prompt/checkpoint-writer.txt, actor/spawn.ts (preStop), config/config.ts, checkpoint tests |
| W-B prompt/overflow | general-4 | `~/src/wt-ctx-w2` | `feat/audit-b-prompt` | session/prompt.ts, processor.ts, message-v2.ts, prompt/overflow/message tests |
| W-C provider/timeouts | general-5 | `~/src/wt-ctx-w3` | `feat/audit-c-provider` | provider/provider.ts, config/provider.ts, session/llm.ts, agent/agent.ts, semantic/indexer.ts, session/rebuild-files.ts, their tests |
| orchestrator | main | `~/src/MiMo-Code-embedding-p0p1` | `feat/ctx-opt-integration` | spec, this record, merges, gates, agy review, build/push |

Base for all three: `a6904b5d` (`feat/ctx-opt-integration` after the spec commit).
Workers never push or merge; orchestrator merges into `feat/ctx-opt-integration`.

Ownership amendment (T3): W-B was granted the minimal type widening in
`session/compaction.ts` and `session/classify.ts` (`provider-overflow | threshold-overflow`);
no other worker touches those files.

## Integration evidence (2026-12-16)

- Merges on `feat/ctx-opt-integration`: `7db1dd9c` W-A, `5ced6199` W-C, `0477bdaf` W-B.
- Post-merge hang in `test/actor/spawn.test.ts` (`Instance.disposeAll` timeouts) traced by
  codex `gpt-6.2-sol` (medium) to the async-generator idle wrapper in `session/llm.ts`;
  fixed in `a610df49` (idle deadline per Effect stream read).
- Typecheck: PASS (`bun run typecheck`, exit 0).
- Union suite (81 files, 1023 tests): 1008 pass / 8 skip / 7 fail — all 7 fail identically
  on baseline `a6904b5d` (8 baseline fails; `InboxController … provider overflow compaction
  summarizes the turn` now passes because of W-B). `test/actor/spawn.test.ts` standalone:
  34 pass / 2 baseline fails in 21 s.

## Contract decisions (agy design consult, conversation fa82791d-…, 2026-12-16)

1. semantic-failure at step>0 persists a synthetic text part on `lastAssistantMsg`
   (`metadata.tailUserReminder: true`), projected by `message-v2.ts` as a trailing
   synthetic `role:"user"` message; lastUser untouched.
2. MEMORY-only fire: publish accepted when `checkpointChanged || memoryChanged`
   (checkpoint change → atomic publish; MEMORY-only → recordPublish without rename;
   neither → no publish, no notes reset).
3. Timeouts: `DEFAULT_HEADER_TIMEOUT=300_000` universal; `DEFAULT_REQUEST_TIMEOUT=1_800_000`;
   stream event idle `DEFAULT_STREAM_IDLE_TIMEOUT=480_000` (provider chunkTimeout wins),
   `code:"ETIMEDOUT"` for retry classification.
4. Corrective rounds: `extract-required` exempt from `correctiveRounds` (own
   `PatchState.extractRounds < 1` cap), concurrent errors appended to the extraction
   reflection; template seeds the three marker blocks.
5. `writer_patch_max_batches`: distinct-sections semantics kept, default 3 → 11,
   `patchTokens` recomputed over the next batch set.
6. No-progress: processor returns `provider-overflow` vs `threshold-overflow`; fatal
   ContextOverflowError with persisted `handle.message.error` only on the hard path;
   soft overflow never compacts when noProgress and follows `classification.type`
   (continue only when the step is continuing).

## Gates (to be recorded verbatim after integration)

- `bun run typecheck` (root)
- affected `bun test` files (checkpoint, plugin, agent, actor, prompt, processor,
  message-v2, overflow, compaction, provider, llm, semantic, rebuild)
- agy review: `claude-opus-5-5-medium`, frozen commit diff vs spec, repeat until no Majors.
