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
