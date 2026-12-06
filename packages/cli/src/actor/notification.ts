import { Effect } from "effect"
import { SYSTEM_SPAWNED_AGENT_TYPES } from "@/agent/config"
import { Bus } from "@/bus"
import { TuiEvent } from "@/cli/cmd/tui/event"
import type { Interface as Inbox } from "@/inbox/inbox"
import type { AdmissionGuard } from "@/inbox/controller"
import { renderActorNotification } from "@/inbox/render"
import type { MessageID, SessionID } from "@/session/schema"
import type { Service as SessionService } from "@/session/session"
import type { Interface as Registry } from "./registry"

export interface TerminalNotification extends AdmissionGuard {
  sessionID: SessionID
  actorID: string
  source: "spawn" | "continuation" | "pending"
  parentSessionID?: SessionID
  parentActorID?: string
  status: "completed" | "failed" | "cancelled"
  result?: string
  error?: string
  reportedStatus?: string
  reportedSummary?: string
  warnings?: string[]
}

export function makeTerminalNotifier(deps: {
  inbox: Inbox
  registry: Registry
  sessions: Pick<SessionService["Service"], "get">
}) {
  return (input: TerminalNotification) =>
    Effect.gen(function* () {
      const actor = yield* deps.registry.get(input.sessionID, input.actorID)
      if (!actor?.background) return
      if (input.source === "spawn" ? actor.agent === "checkpoint-writer" : SYSTEM_SPAWNED_AGENT_TYPES.has(actor.agent))
        return
      const parentSessionID =
        input.parentSessionID ??
        (actor.mode === "peer" ? (yield* deps.sessions.get(input.sessionID)).parentID : input.sessionID)
      if (!parentSessionID) return yield* Effect.fail(new Error("actor parent session missing"))
      // The registry row read above already carries this execution's terminal
      // stamp: every caller settles the row before notifying. Re-deriving the
      // key here (rather than at the call site) keeps one identity for a
      // duplicate delivery and a fresh one once the actor runs again.
      const receipt = yield* deps.inbox.accept({
        receiverSessionID: parentSessionID,
        receiverActorID: input.parentActorID ?? actor.parentActorID ?? "main",
        senderSessionID: input.sessionID,
        senderActorID: input.actorID,
        type: "actor_notification",
        idempotencyKey: terminalReceiptKey({
          sessionID: input.sessionID,
          actorID: input.actorID,
          ...(actor.resultMessageID ? { resultMessageID: actor.resultMessageID } : {}),
          ...(actor.time.completed !== undefined ? { completedAt: actor.time.completed } : {}),
        }),
        content: renderActorNotification({
          actorID: input.actorID,
          description: actor.description,
          status: input.status,
          ...(input.result !== undefined ? { result: input.result } : {}),
          ...(input.error !== undefined ? { error: input.error } : {}),
          ...(input.reportedStatus ? { reportedStatus: input.reportedStatus } : {}),
          ...(input.reportedSummary ? { reportedSummary: input.reportedSummary } : {}),
          ...(input.warnings?.length ? { warnings: input.warnings } : {}),
        }),
      }, { isCancelled: input.isCancelled, expectedEpoch: input.expectedEpoch })
      if (input.source === "continuation") return receipt
      yield* Effect.promise(() =>
        Bus.publish(TuiEvent.ToastShow, {
          message: `Child "${actor.description}" ${input.status}`,
          variant: input.status === "completed" ? "success" : input.status === "cancelled" ? "info" : "error",
        }),
      ).pipe(Effect.ignore)
      return receipt
    }).pipe(
      // Admission must never break the turn that just settled, so the receipt is
      // dropped on failure and the caller keeps only its own terminal outcome.
      Effect.matchCauseEffect({
        onFailure: (cause) =>
          Effect.logError(`actor terminal notification failed: ${input.sessionID}/${input.actorID}`, cause).pipe(
            Effect.as(undefined),
          ),
        onSuccess: (receipt) => Effect.succeed(receipt),
      }),
    )
}

/**
 * Identity of one settled execution of an actor: its session, its actor id and
 * the result message it persisted — or, when the execution produced none, the
 * terminal stamp the registry wrote for it. A duplicate notification of the
 * same execution re-derives the same key, so the parent admits one input; the
 * actor's next turn settles with a new message or stamp and earns its own
 * receipt.
 */
export function terminalReceiptKey(input: {
  sessionID: SessionID
  actorID: string
  resultMessageID?: MessageID
  completedAt?: number
}): string {
  return `actor-terminal:${input.sessionID}:${input.actorID}:${input.resultMessageID ?? `t${input.completedAt ?? 0}`}`
}
