# GPT-6.2 cache A/B: chat/completions vs Responses

Status: **PENDING**. Runs after the 5h subscription window resets (23:31 UTC on
2026-12-13).

## Why the arms differ

`codex-proxy` v0.4.1 hoists every system or developer message in a Chat
Completions request into the top-level Responses `instructions` field and drops
it from `input` (`src/translate/request.rs`, `collect_instructions` and
`build_input`). GPT-6.2 never caches `instructions`, so the whole system prompt
is billed as fresh input on every step (openai/codex#62312). The proxy forwards
`/v1/responses` byte for byte, so the same prompt sent as a leading `developer`
item inside `input` stays cacheable.

Measured baseline on this machine, `providerID=codex-proxy`, hit rate computed as
`cache.read / (cache.read + input)`:

| agent, model | calls | uncached | cached | hit |
|---|---|---|---|---|
| main, gpt-6.1-terra | 558 | 4.38M | 124.7M | 96.6% |
| main, gpt-6.2-sol | 641 | 86.0M | 59.9M | 41.0% |
| architect-1, gpt-6.2-sol | 144 | 9.16M | 1.51M | 14.1% |

Per call, sol re-bills 99.8K tokens that were already in the previous request
(93% of its uncached input); terra re-bills nothing. Cold-start prompt is
30-37K tokens.

## Preconditions

1. `codexproxy_account_quota_used_percent{account="data",window="5h"}` below 80.
   Abort and reschedule when it is higher.
2. `codexproxy_account_state{account="data",state="ready"} 1`.
3. Exactly one session talks to the proxy during the run. A second conversation
   changes the account pool's load and the cache's LRU state.
4. Budget: 12 calls per arm, 24 total. Stop at the budget even on a bad result.

## Arms

Arm A is the production entry `codex-proxy` (npm `@ai-sdk/openai-compatible`,
chat completions). Arm A stays exactly as it is.

Arm B is the scratch entry in `codex-proxy-responses.scratch.json` (npm
`@ai-sdk/openai`, same base URL, same API key). Place it in a scratch config,
never in the live `mimocode.jsonc`:

```sh
mkdir -p /tmp/example/ab && cp docs/context-opt/codex-proxy-responses.scratch.json /tmp/example/ab/mimocode.json
```

`@ai-sdk/openai` 3.0.113 sets `provider.languageModel = createResponsesModel`,
so this entry reaches `/v1/responses` with zero code change. The
`useResponsesApi` option exists for SDKs whose `languageModel` is chat (the
bundled copilot SDK); for `@ai-sdk/openai` it is redundant.

Hold every other variable fixed across the arms: model id `gpt-6.2-sol`,
`variant` `medium`, the same tool set, the same first user message, the same
conversation length.

The reasoning-effort fix and the transport change are separate effects. Both arms
send `reasoning_effort: medium` (the chat route maps it from the option, the
Responses route sends `reasoning.effort`), so a difference in cache behavior
belongs to the transport. Verify that in the payload check below rather than
assuming it.

## Step protocol

One conversation per arm, six steps, with compaction, retry and model switching
disabled:

1. Step 1 is a cold start: the same system prompt and the same first user
   message in both arms. Expect `cached_tokens = 0`, status 200, and the
   requested reasoning effort honoured. Step 1 doubles as the acceptance probe
   for moving the system prompt out of `instructions`: a 400, or a dropped
   effort, ends the run before the cache numbers mean anything.
2. Steps 2-6 each append one short user turn that asks for a fixed, small
   answer. Keep the appended text identical across arms and identical across
   steps.
3. Keep the steps read-only: no file edits, no state-mutating tools, no
   agent-initiated prompt changes. A changed system prompt invalidates the
   prefix and the run.

## Payload verification

The measurement that counts is the serialized request, not the harness's
intent. For each step record:

- the request body's top-level `instructions` field: absent in arm B, present in
  arm A;
- `input[0]`: a `developer` item in arm B, and in arm A the system text has
  already left `input`;
- `reasoning.effort` or `reasoning_effort`: `medium` in both arms;
- the tool schema list: identical JSON in both arms. `ProviderTransform.schema`
  runs per provider before the wire, and both arms take the same branch (the
  provider-specific ones key on google and gemini), so a difference here means a
  real divergence and the run stops.

Then record the provider-reported usage per step: `input_tokens`,
`input_tokens_details.cached_tokens`, `output_tokens`, and the wall-clock time
to first token and to completion.

Cross-check against the proxy, so a workload artifact stays distinguishable from
a cache effect:

```sh
curl -s --max-time 3 http://127.0.0.1:9090/metrics | grep -E 'codexproxy_tokens_total.*(6.2-sol)'
docker logs codex-proxy --since 30m 2>&1 | grep 'request completed' | tail -12
```

The proxy's `prompt_tokens` per step must match between arms. Equal prompt size
plus a different `cached_tokens` is the transport effect.

## Continuity checks

These carry the risk, and they run after the cache numbers are in.

1. **Encrypted reasoning replay.** The Responses route returns reasoning items
   whose `encrypted_content` is bound to the serving account. Send step 2 with
   step 1's items replayed and confirm the request is accepted. The proxy's
   `replay.rs` drops those items only after an `invalid_encrypted_content` 400,
   so a clean accept means replay works.
2. **Account affinity.** The proxy pins a conversation to one home account,
   keyed by the `session-id` header, else `prompt_cache_key`, else a hash of
   `instructions` + `tools` + the first `input` item. Arm B moves the system
   prompt out of `instructions`, which changes that hash. Confirm the access log
   reports the same `affinity` source and the same account across all six steps.
3. **Tool calls and results.** Run one step that issues a tool call and consumes
   its result. The custom-tool mapping differs between the two adapters, so a
   round trip is mandatory before any migration.
4. **Compaction.** Harness compaction runs client-side, so this path skips
   `/v1/responses/compact`. Confirm a compaction inside the scratch session
   produces a follow-up request that is still accepted.
5. **Checkpoint recovery.** Resume the scratch session from its checkpoint and
   confirm the next request is accepted and still reports cached tokens.
6. **Prefix stability.** The session prefix tests cover harness-level prefix
   construction and tool-surface determinism, not the wire shape, so a green run
   says nothing about the Responses route. Run `bun test
   test/session/llm-request-prefix.test.ts test/session/prefix-snapshot.test.ts
   test/session/fork-prefix-invariant.test.ts` for the harness invariant, then
   diff the two arms' serialized bodies for the wire one. If this route ever
   becomes the default, re-baseline the per-role prefix hash against the wire
   shape rather than the harness hash.

## Decision rule

Arm B succeeds when `cached_tokens / input_tokens` is at least 70% on steps 2-6
and arm A stays at or below 45% on the same steps, with equal prompt sizes.
Both arms must first pass the step 1 acceptance check: a captured body proves
what the harness sends, and only the live response proves the backend accepts a
`developer` item in place of `instructions`.

Report separately: ordinary input tokens, cached input tokens, output tokens,
time to first token, total latency, and weighted consumption. Weighted
consumption uses the account's cache-read rate, not a list price.

A success also needs the continuity checks above. Cache wins with a broken
replay path are a regression, not a win.

## Migration and rollback

Documented for a later, separately authorized change only.

Migration: add the scratch entry to the live config as a second provider, point
the agent and model-group assignments at it, and keep `codex-proxy` in place.
Rollback: revert the assignments; the production entry is untouched throughout,
so rollback is a config revert alone.

## Fallback

If the Responses transport fails a continuity check or misses the 70% target,
the remaining fix is the upstream one-line change in `thezillo/codex-proxy`:
keep the system prompt in `input` as `developer` items on the chat route. That
is a different repository and a pinned image, so it needs its own decision.