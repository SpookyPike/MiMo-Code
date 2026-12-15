# This fork — what differs from upstream

This repository is a personal fork of
[XiaomiMiMo/MiMo-Code](https://github.com/XiaomiMiMo/MiMo-Code), which is itself a fork of
[OpenCode](https://github.com/anomalyco/opencode). Upstream's README, license and use
restrictions still apply.

- **Upstream base:** `0f3c9de4` — *fix(session): keep per-step diff summaries stats-only and
  bound patches (#2918)* (2026-12-15), merged into the build branch on 2026-12-15. Its
  predecessor `044040f9` (skill modernization) and `f53b01fd` (#2902) are in the same merge.
- **`main` here:** the build branch `feat/ctx-opt-integration`, merged with that upstream base
  and the three branch fixes below, plus commits adding this file and `harness/`.
- **Delta:** 202 commits ahead of upstream `main` at the time of writing, 343 files changed
  (+41,262 / −1,104).

Upstream #2918 supersedes the local summary-diff cap (the `capSummaryDiffs` helper this fork
carried); the merge takes the upstream stats-only summary and drops the cap and its test.

Three unmerged feature branches were merged into the build branch and `main`:

- `feat/checkpoint-patch-guard` — checkpoint patch-mode writer guard and preStop abandon.
- `feat/astra-native-audio` — native Astra audio input via the Responses API.
- `feat/semindex-meta-cache` — semindex metadata cache and generation guards on the cached
  search path.

Everything below is on top of upstream MiMoCode; none of it changes the upstream install
flow, provider support or permissions model.

## 1. Native embedding memory (semantic retrieval)

From `feat/native-embedding-p0p1`; opt-in, falls back to the existing lexical behaviour when
no compatible index generation is prepared.

- `packages/cli/script/semindex.py` — incremental, locked maintenance of the `semindex`
  store: source edit/deletion reconciliation, sealed generations, vector reuse for unchanged
  chunks.
- `packages/cli/script/semindex-semantic.py` — bounded helper: verifies model digest,
  dimension, normalization and format, filters by permitted source ids, returns top-k.
- `packages/cli/src/semantic/` — candidate provider with master and per-feature gates,
  bounded subprocess concurrency, timeout, cancellation, and failure-to-unavailable.
- Consumers: hybrid memory search, semantic session-history search, verified failed-attempt
  recall, checkpoint rebuild evidence selection, once-per-turn dynamic context injection.
- Gates: `MIMOCODE_SEMANTIC_ENABLED` and per feature
  `MIMOCODE_SEMANTIC_{MEMORY,HISTORY,FAILURE,REBUILD,INJECT,INDEX}`.
- Build and launcher: `script/build-embedding-experiment.sh` (Bun 1.3.14, detached
  worktree, requires overlay commit `b3a93f68`), `script/mimo-embedding-experiment` (sets
  the gates above), `script/update-mimo-exp.sh` (merge upstream main, rebuild, atomic symlink
  swap).
- Docs: `docs/architecture/EMBEDDING_*.md`; benchmark harness: `benchmarks/embedding-ab/`.

## 2. Context management (`feat/ctx-opt-*`, merged as `feat/ctx-opt-integration`)

- `checkpoint_patch` — atomic checkpoint publish plus a writer-scoped patch writer
  (validators run on the assembled in-memory content; the file on disk changes only at
  publish).
- `push_caps.rebuild_optional_total` — optional aggregate rebuild budget.
- Non-blocking automatic checkpoint rebuild: the auto overflow path starts the writer in
  the background and lets the turn proceed instead of waiting on it; a later pass rebuilds
  once the checkpoint publishes (manual `/rebuild` still waits).
- Tool-output pinning and retention bounds, telemetry, a no-progress overflow guard.
- Design record: `docs/context-opt/PLAN.md`, `docs/context-opt/ORCHESTRATION.md`.

## 3. Codex proxy prompt-cache fix (GPT-6.2+)

- `provider/transform.ts`: `isCodexProxyCacheable` routes `codex-proxy` + gpt-6.2+ through
  the Responses API (`@ai-sdk/openai`), with the system prompt as a leading `developer`
  input item.
- `session/llm.ts`: a stable `session-id: <sessionID>` header pins the proxy account.
- Measured 0.00% → 96.68% cache hit over turns 2–6: `final.md`,
  `docs/context-opt/gpt62-cache-ab.md`.

## 4. Ports of the local patch series

- `feat/actor`: subagents message peers and discover them (patch 0007).
- Ported as commits (0038–0046): codesearch Exa hosted MCP, write lock at begin, no forced
  tool choice for reasoning, non-string subagent type, title-case total, credential keys
  paired with endpoints, bound cleanup detached pipes, null finish reason is stop, honour
  the checkpoint writer model.
- Overlay commit `b3a93f68` carries the six build patches the installed binary was built
  with: sqlite busy timeout, non-object tool args, compaction date policy, summary diff cap,
  subagent send, actor argument coercion.

## Branches on this fork

`main` is the build that was installed and tested most recently. Each other branch is a
work-in-progress line on top of the same upstream base; `ahead` counts commits over upstream
`main`.

<!-- branch table -->
| branch | ahead of upstream main | tip |
|---|---|---|
| `feat/checkpoint-patch-guard` | 185 | 0a9d3d54 🐛 fix(checkpoint): abandon preStop with no attempt |
| `feat/astra-native-audio` | 184 | c45dd885 ✨ feat(provider): native Astra audio via Responses |
| `feat/ctx-opt-integration` | 192 | bbdf0cab merge(semindex): metadata cache + generation guards on the cached search path |
| `feat/ctx-opt-w2-writer-patch` | 159 | 5d8dc294 🐛 fix(checkpoint): drop stale batches when a re-snapshot loses a heading |
| `feat/ctx-opt-w4-rebuild` | 157 | 38a2991d ✨ feat(session): optional aggregate rebuild budget |
| `feat/ctx-opt-w5-gpt-cache` | 149 | 7d6e4d4b 📝 docs(context-opt): require step 1 acceptance before the cache numbers |
| `feat/semindex-meta-cache` | 148 | 48c2ae49 🐛 fix(semindex): keep load()'s generation guards on the cached search path |
| `feat/gpt62-cache-fix` | 148 | 48c2ae49 🐛 fix(semindex): keep load()'s generation guards on the cached search path |
| `feat/ctx-opt-w3-tool-actor` | 148 | 70815a00 🐛 fix(tool): check real output call sites |
| `feat/ctx-opt-w1-reliability` | 143 | 7c0a484b ✨ feat(session): telemetry and no-progress guard |
| `feat/native-embedding-p0p1` | 142 | ecc2510a fix(checkpoint): let a provider opt out of the writer pin |
| `feat/exp-run-auth` | 127 | b69a9ac8 🐛 fix(cli): authenticate the in-process run client and surface 401s |
| `feat/harness-plan-exp` | 126 | cb2e28da merge: item 5 terminal spill failure |
| `feat/exp-output-cap` | 112 | dbe2f71a 🐛 fix(tool): make a dead spill sink terminal and visible |
| `feat/exp-goal-check` | 112 | fed3c211 🐛 fix(run): pass command arguments unquoted |
| `feat/exp-actor-receipt` | 111 | 69f029c7 🐛 fix(actor): lift every operation key a stray envelope hides |
| `feat/semindex-prefilter` | 107 | 7c5f2bfd 📝 docs(semindex): say what rank returns and which chunks --path keeps |
| `feat/lit-multiroot-collector-draft` | 102 | 3a858dc0 Merge remote-tracking branch 'refs/remotes/origin/main' into feat/native-embedding-p0p1 |
| `feat/harness-hygiene` | 37 | 2a115844 ✨ feat(tui): show the Codex subscription quota in the sidebar |
| `feat/hygiene-context` | 31 | 8e3e2d81 🧪 test(debug): exercise the diagnostic without spawning the entry |
| `feat/hygiene-retention` | 28 | d2f34fea 🐛 fix(agent): write §9 before the notes reset, never after |
| `feat/hygiene-tokenizer` | 23 | 44122fd3 🐛 fix(session): keep the recovery pointer and fix long-line recovery |
| `feat/actor-peer-send` | 7 | 0d0c4477 docs(actor-peer-send): finalize the feature document |
| `feat/actor-subagent-send` | 1 | 79ae51f6 feat(actor): give subagents a send-only actor so a worker can report mid-run |

## Building

```bash
bun ci                     # install per lockfile (Bun 1.3.14 is pinned in package.json)
bun run dev                # run in development mode
bun run typecheck
bun run --cwd packages/cli test
```

Experimental embedding build from a detached worktree (does not touch your checkout):

```bash
./script/build-embedding-experiment.sh --ref main --artifact-dir /tmp/mimo-embedding
```

`docs/architecture/EMBEDDING_DEPLOYMENT_GUIDE.md` has the full sequence, including the
`--check-only` preflight.

## harness/

`harness/` holds the author's personal MiMoCode configuration copied from
`~/.config/mimocode` and `~/.local/bin`: skills, hooks, commands, reference docs and
`mimo-check`. It is optional for building the binary; `harness/README.md` says what each
item is and where it is installed.

## Not included

API keys, the personal `mimocode.jsonc` (holds credentials), local MCP server configs
(`repowise`, `searxng`, `telegram_notify`), and local data and indexes. `LICENSE` (MIT, both
Xiaomi and opencode copyrights) and `USE_RESTRICTIONS.md` are unchanged.
