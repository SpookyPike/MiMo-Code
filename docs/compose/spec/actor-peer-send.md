---
feature: actor-peer-send
status: designed
updated: 2026-11-20
source: feat/actor-peer-send
---

# Actor peer messaging

## Report
[Not finalized yet]

## [S1] Problem

A subagent can report only to `main`. It cannot ask a sibling for a fact, hand off
a finding, or coordinate a shared file, so every peer exchange round-trips through
the parent, which has to relay it by hand. A subagent also has no way to learn
which peers exist, so even a hand-briefed worker cannot address one reliably.

## [S2] Design

### [S2.1] Peer reach

A subagent may send to any actor registered in its own session: main, a sibling
subagent, or a nested child. `to_session_id` is accepted only when it names the
caller's own session, so a subagent send never crosses a session boundary. The
runtime gate in `ActorTool.run` enforces this independently of the schema, and
violations are `RecoverableError`s so the model can correct the call. Receiver
resolution stays in `Inbox.accept`: an unknown actor id returns
`receiver not found`, not a thrown error.

### [S2.2] Discovery

A new `list` action, available to main and to subagents, returns the session's
actors from `ActorRegistry.listBySession` joined with the registry's derived
`liveness`: `actor_id`, `agent`, `mode`, `status`, `liveness`, `parent_actor_id`,
`description`, `turn_count`, `last_activity_time`, and `self` (true for the
caller, resolved from `ctx.actorID`). No roster is injected into prompts.

### [S2.3] Delivery semantics

Unchanged from `send` today. The message is accepted into the receiver's inbox
lane `{sessionID, actorID}`; a running receiver reads it as an
`<inbox from="...">` block between steps, and an idle receiver is woken for
another turn on its own history by the existing lane kick. `senderActorID`
becomes `ctx.actorID` (falling back to the agent name, then `"main"`) so a peer
sees the precise sender id and can reply to it.

### [S2.4] Contract text

`SUBAGENT_ACTOR_DESCRIPTION`, `actor.txt`, and the subagent prompts
(`explore.txt`, `general.txt`) state that a subagent may `send` to main or to a
peer in its session, and may `list` peers first. The prompt text is what makes
the ability discoverable; the schema alone is not.

## [S3] Out of scope

Cross-session peer messaging; an injected live roster; broadcast or multicast;
message history or threading; per-actor send rate limits; relaxing
spawn/run/cancel/status/wait for subagents.

## Tasks

- [ ] T1: `list` action and schema on the full surface — acceptance: `actor list` from main returns the session's actors, including its subagents. (covers: S2.2)
- [ ] T2: `list` on the subagent surface and the relaxed send gate — acceptance: a subagent sends to a sibling, and is rejected only when it names a foreign session. (covers: S2.1, S2.2)
- [ ] T3: sender identity and the peer contract text in the description and subagent prompts — acceptance: the text names `list` and peer send; the recorded sender id is the actor id. (covers: S2.3, S2.4)
- [ ] T4: tests for list, peer send, cross-session rejection and the subagent surface — acceptance: the actor suites pass. (depends: T1, T2, T3)
- [ ] T5: harness docs that describe subagent messaging updated — acceptance: no doc still claims a subagent send is main-only. (depends: T3)

## Journey log

None