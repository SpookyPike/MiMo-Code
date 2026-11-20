---
feature: actor-peer-send
status: delivered
updated: 2026-11-20
source: feat/actor-peer-send
---

# Actor peer messaging

## Report

**What was built** — a subagent's `actor` tool carries two actions instead of one.
`send` now reaches any actor registered in the caller's own session: main, a
sibling subagent, or a nested child. `to_session_id` is accepted only when it names
the caller's own session, and the runtime gate rejects anything else with a
`RecoverableError` even when the call bypasses the schema (exec gateway, a model
emitting a dropped action). `senderActorID` prefers `ctx.actorID`, so a peer sees
the precise id to reply to rather than the agent name.

A new `list` action, available to main and to subagents, returns the session's
actors — `actor_id`, `agent`, `mode`, `status`, `liveness`, `parent_actor_id`,
`description`, `turn_count`, `last_activity_time`, and `self` — and pages them by
keyset cursor (`after` → `next_after`) over `rowid` insertion order, with pages
bounded by bytes as well as row count. `ActorTool`'s spawn path now records
`parentActorID`, so the roster shows the link. Delivery semantics are unchanged
from the original send: the message lands in the receiver's inbox lane, a running
receiver reads it between steps, an idle receiver is woken for another turn.
The tool description, the subagent description and both subagent prompts state the
ability, since a schema alone is not discoverable to a model.

**Verification** — `bun run typecheck` at the worktree root: PASS (four
workspaces). From `packages/cli`, the fourteen actor/registry/tool suites:
189 pass, 1 skip, 0 fail, 937 `expect()` calls. Four review rounds via
`/codex-run` (`gpt-6.2-sol`, same session, `7c75e37e..2fb94862`); each round's
findings were reproduced host-side, fixed, and covered by a test. Negative
controls: reverting `senderActorID` fails the sender-identity assertion; routing an
explicit send to another session fails the delivery assertion; ignoring the
caller's cursor fails the walk assertion; removing the byte budget fails the
pathological-roster assertion; unbounding the allocator fails the id-length
assertion.

## [S1] Problem

A subagent could report only to `main`. It could not ask a sibling for a fact, hand
off a finding, or coordinate a shared file, so every peer exchange round-tripped
through the parent, which had to relay it by hand. A subagent also had no way to
learn which peers existed, so even a hand-briefed worker could not address one
reliably.

## [S2] Design

### [S2.1] Peer reach

A subagent may send to any actor registered in its own session. `to_session_id` is
accepted only when it names the caller's own session. The runtime gate in
`ActorTool.run` enforces this independently of the schema, and violations are
`RecoverableError`s so the model can correct the call. Receiver resolution stays in
`Inbox.accept`: an unknown actor id returns `receiver not found`, not a thrown
error.

### [S2.2] Discovery

`list` is available to main and to subagents. It returns the session's actors from
`ActorRegistry.listBySession`, joined with the registry's derived `liveness`, and
marks the caller's row with `self`. Because the tool wrapper replaces an oversized
output with truncated text, the response must stay parseable by construction:

- rows are ordered by `rowid` (insertion order), so a peer spawned between two
  requests can only append — ordering by `time_created` cannot promise that, since
  timestamps tie at millisecond granularity and a later insert may carry the
  cursor's own stamp;
- paging is a keyset cursor: request `after` (the `actor_id` of the last row seen),
  response `next_after`, and an unknown cursor is a `RecoverableError`;
- a page is bounded by `LIST_MAX_ACTORS` and by `LIST_BYTE_BUDGET` (24 KiB) of
  serialized rows, with `agent` capped at 64 and `description` at 160 characters,
  and one row always ships so a single pathological actor cannot stall the walk;
- `status`, `liveness`, `turn_count` and `last_activity_time` come from one read, so
  a row cannot claim "progressing" next to an activity age past the stall window.

`allocateActorID` bounds the id itself (a long agent name keeps a truncated prefix
plus a short hash), because the id is the address a peer copies out of `list`.

### [S2.3] Delivery semantics

Unchanged from `send` before this change. The message is accepted into the
receiver's inbox lane `{sessionID, actorID}`; a running receiver reads it as an
`<inbox from="...">` block between steps, and an idle receiver is woken for another
turn on its own history by the existing lane kick. `senderActorID` is
`ctx.actorID`, falling back to the agent name and then `"main"`.

### [S2.4] Contract text

`SUBAGENT_ACTOR_DESCRIPTION`, `actor.txt`, and the subagent prompts
(`explore.txt`, `general.txt`) state that a subagent may `send` to main or to a
peer and may `list` peers first. They name the parent rule explicitly: `main` when
the main agent spawned the worker, otherwise the `parent_actor_id` of its own row.
The TUI labels the action (`Listing actors...`, the roster title) instead of
falling through to "Delegating...".

## [S3] Out of scope

Cross-session peer messaging; an injected live roster; broadcast or multicast;
message history or threading; per-actor send rate limits; relaxing
spawn/run/cancel/status/wait for subagents.

## Tasks

- [x] T1: `list` action and schema on the full surface — acceptance: `actor list` from main returns the session's actors, including its subagents. (covers: S2.2)
- [x] T2: `list` on the subagent surface and the relaxed send gate — acceptance: a subagent sends to a sibling, and is rejected only when it names a foreign session. (covers: S2.1, S2.2)
- [x] T3: sender identity and the peer contract text in the description and subagent prompts — acceptance: the text names `list` and peer send; the recorded sender id is the actor id. (covers: S2.3, S2.4)
- [x] T4: tests for list, peer send, cross-session rejection and the subagent surface — acceptance: the actor suites pass. (depends: T1, T2, T3)
- [x] T5: harness docs that describe subagent messaging updated — acceptance: no doc still claims a subagent send is main-only. (depends: T3)

## Journey log

- **A row cap is not a bound.** The first cut capped the roster at 60 rows and
  called it safe; review showed the cap made the 61st peer unreachable, because the
  tool wrapper truncates rather than pages. Reachability needs a cursor, not a
  bigger cap.
- **Row count is not a byte bound.** Capping rows left the byte budget to the
  description and agent fields; a schema-valid long description pushed one page
  past the wrapper's ceiling. Pages are now budgeted on serialized bytes.
- **Wall-clock is not a paging key.** Offsets over `time_created` skipped a peer
  spawned mid-walk, because a later insert can carry the cursor's own millisecond.
  The cursor keys on `rowid`, which only appends.