# GPT-6.2 Sol prompt caching through codex-proxy

Two fresh sessions through the modified MiMoCode harness read **48,896 / 50,575 input tokens from cache (96.68%)** on turns 2–6. Two fresh Chat Completions controls read **0 / 50,630 (0.00%)**. The fix is in commit `43818114595d775e8bf46990417f5453b1e8290e` on `feat/gpt62-cache-fix`, based on `ecc2510aaa4f44cf0bc496b49543319e4ef9515f`.

## Root cause

- **Instruction placement caused the system-prefix misses.** The harness selected the Chat SDK for the configured proxy. The running image’s revision label confirmed codex-proxy v0.4.1 at `c1fad4345024318b0f6038862b0cb8ad5ae6f0af`. Its ordinary Chat translation joins both `system` and `developer` messages into top-level Responses `instructions` and drops them from `input`. Its Responses endpoint forwards the payload as supplied, except when rewriting a configured model alias. OpenAI documents that GPT-6.2 places top-level instructions after input and that reusable instructions should go in the first developer input item. The fresh controls reproduced zero hits with both translated Chat and native Responses `instructions`, even with a stable session header. [Pinned Chat translation](https://github.com/thezillo/codex-proxy/blob/c1fad4345024318b0f6038862b0cb8ad5ae6f0af/src/translate/request.rs#L137), [pinned Responses handler](https://github.com/thezillo/codex-proxy/blob/c1fad4345024318b0f6038862b0cb8ad5ae6f0af/src/server.rs#L586), [OpenAI prompt-caching guide](https://developers.openai.com/api/docs/guides/prompt-caching), [Codex issue #62312](https://github.com/openai/codex/issues/62312).
- **The session header mattered independently.** The proxy selects an account using `session-id`, then `thread-id`, then `prompt_cache_key`, then a hash of instructions, tools, and the first input item. The harness’s existing `x-session-affinity` is outside that lookup. Access logs matched by endpoint, model, affinity source and usage counts showed one pool account per raw control session, including the zero-hit sessions. Leading developer input with a body key alone produced zero hits in two sessions. A leading developer item with a stable `session-id` produced hits in the raw probe and in both harness runs. The proxy forwards that header upstream. The observations implicate the upstream session signal, but they do not identify the upstream cache replica or establish the cause of the one header-only raw miss. [Pinned affinity selection](https://github.com/thezillo/codex-proxy/blob/c1fad4345024318b0f6038862b0cb8ad5ae6f0af/src/affinity.rs#L103), [pinned upstream header allowlist](https://github.com/thezillo/codex-proxy/blob/c1fad4345024318b0f6038862b0cb8ad5ae6f0af/src/upstream.rs#L1346), [proxy affinity guidance](https://github.com/thezillo/codex-proxy).
- **Upstream implementation precedent.** OpenCode PR #64542 moved its Responses system prompt to a leading developer input. PR #64544 extended that approach to the other Responses routes and retained top-level instructions for the separate compaction endpoint. MiMoCode’s compaction generation remains in its existing harness path. [OpenCode PR #64542](https://github.com/anomalyco/opencode/pull/64542), [OpenCode PR #64544](https://github.com/anomalyco/opencode/pull/64544).

The original subagent observation was 120,064 cached out of 774,924 input tokens (15.49%), with 96.6% reported for GPT-6.1 Terra. Those are supplied historical measurements. The experiment below uses a synthetic fixed prefix and is a separate measurement.

## Fix and scope

The configured `codex-proxy/gpt-6.2-sol` Chat adapter now resolves to the existing OpenAI Responses SDK when a proxy base URL is configured. The SDK serializes system instructions in order as leading developer input items. The harness supplies its session ID as `session-id`. The two live harness treatment sessions cached without a `prompt_cache_key`, so the fix uses the header alone.

The Responses request uses `store: false`, full history, and encrypted reasoning and tool-result replay. The existing instruction assembly, compaction, and tool permission paths continue to feed the request. The transport switch is scoped by provider ID and upstream model ID, including configured model aliases. Alibaba token-plan routes, local compatible providers, and GPT-6.1 Terra retain their existing adapter.

| File | Change |
| --- | --- |
| `packages/cli/src/provider/provider.ts` | Select the Responses adapter for the configured proxy and model and recognize its reasoning capability by default. |
| `packages/cli/src/provider/transform.ts` | Share the exact provider and upstream model match. |
| `packages/cli/src/session/llm.ts` | Send a stable proxy session header on the selected route. |
| `packages/cli/test/provider/codex-proxy.test.ts` | Capture real SDK wire requests for the prefix, stable header, stateless continuation, encrypted reasoning replay, tool calls/results, and neighboring adapter selection. |
| `final.md` | Record the evidence and verification. |

## Fresh-prefix measurements

The live A/B ran through `LLM.stream` and the installed SDKs. The baseline used a fixture provider ID with the original Chat adapter and the same proxy, model and low reasoning effort. Each of the four six-turn sessions started with its own random nonce and about 4,900 input tokens of synthetic data. Each turn appended a new user message and the prior model reply. Every turn 1 had zero cached tokens. The table shows cached tokens / input tokens, with percentages weighted by input tokens across turns 2–6.

| Harness arm | Turn 2 | Turn 3 | Turn 4 | Turn 5 | Turn 6 | Total |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Chat A | 0/4,929 | 0/4,974 | 0/5,019 | 0/5,064 | 0/5,109 | 0/25,095 (0.00%) |
| Chat B | 0/5,011 | 0/5,059 | 0/5,107 | 0/5,155 | 0/5,203 | 0/25,535 (0.00%) |
| Responses A | 4,736/4,934 | 4,736/4,980 | 4,736/5,026 | 4,992/5,072 | 4,992/5,118 | 24,192/25,130 (96.27%) |
| Responses B | 4,736/5,005 | 4,992/5,047 | 4,992/5,089 | 4,992/5,131 | 4,992/5,173 | 24,704/25,445 (97.09%) |

Direct HTTP controls also used distinct synthetic prefixes, six turns each, and zero cached tokens on each first turn. Totals cover turns 2–6.

| Direct control | Sessions | Cache-hit turns | Cached / input tokens |
| --- | ---: | ---: | ---: |
| Sol Chat, derived affinity | 1 | 0/5 | 0/24,985 |
| Sol Chat, session header | 1 | 0/5 | 0/24,735 |
| Sol Chat, body key | 1 | 0/5 | 0/25,355 |
| Sol Responses, top-level instructions, header and body key | 1 | 0/5 | 0/25,215 |
| Sol Responses, leading developer, derived affinity | 1 | 0/5 | 0/24,900 |
| Sol Responses, leading developer, body key only | 2 | 0/10 | 0/50,055 |
| Sol Responses, leading developer, header only | 1 | 4/5 | 19,200/24,815 |
| Sol Responses, leading developer, header and body key | 2 | 10/10 | 48,384/50,195 |
| Terra Chat, derived affinity | 1 | 2/5 | 9,600/25,050 |

## Verification and residual risk

- `PATH="$HOME/.bun/bin:$PATH" bun run typecheck` passed across all workspaces and the root scripts.
- `bun test test/provider/ test/session/llm-request-prefix.test.ts test/session/turn-context-tail.test.ts test/session/compaction-projection.test.ts test/session/compaction-agent-scope.test.ts test/session/compaction-date-policy.test.ts` passed from `packages/cli` with 627 passed, 2 skipped, and 0 failed.
- The live SDK smoke test returned a synthetic tool call, sent its result in a second stateless request, and received the expected final text. Both harness A/B sessions on the fixed route hit on all five measured continuation turns.
- Cache hits still depend on a reusable prefix and upstream cache availability. The raw header-only control missed one turn on a stable pool account. Account failover, compaction that changes the prefix, and tool or instruction changes can reduce reuse. This experiment measured short synthetic sessions and did not quantify savings on production subagent workloads.
- The harness can bypass the pinned proxy’s Chat translation. A Chat-only client would need a proxy change that emits reusable GPT-6.2 instructions as leading developer input, keeps the session header end to end, and preserves the existing JSON-mode and tool translation rules.
- The full suite was outside the verification scope. Both local commit messages were checked with the git-workflow validator.
