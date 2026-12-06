import * as Tool from "./tool"
import { RecoverableError } from "./recoverable"
import { coerceActorArguments } from "./actor-args"
import DESCRIPTION from "./actor.txt"
import DESCRIPTION_CHECKPOINT from "./actor.checkpoint.txt"
import { withCheckpointDescription } from "./checkpoint-description"
import z from "zod"
import { Session } from "../session"
import { SessionID, MessageID, PartID } from "../session/schema"
import { MessageV2 } from "../session/message-v2"
import { Agent } from "../agent/agent"
import { Provider } from "../provider"
import { sortVisionModels } from "../provider/provider"
import type { SessionPrompt } from "../session/prompt"
import { Config } from "../config"
import { ActorRegistry } from "@/actor/registry"
import { terminalReceiptKey } from "@/actor/notification"
import type { Actor } from "@/actor/schema"
import { ActorWaiter } from "@/actor/waiter"
import { spawnRef } from "@/actor/spawn-ref"
import { TaskRegistry } from "@/task/registry"
import { SYSTEM_SPAWNED_AGENT_TYPES } from "@/agent/config"
import { TaskID } from "@/task/schema"
import { EffectBridge } from "@/effect"
import { inboxServiceRef } from "@/inbox/inbox-ref"
import { inboxControllerRef } from "@/inbox"
import { Effect, Deferred } from "effect"

// Subagents get `actor` for one purpose: talking to other actors while they work.
// They may not spawn, run, cancel, wait on, or inspect actors, so the registry
// swaps in a send/list schema for them (see actorToolVariant in agent/config.ts
// and the variant branch in tool/registry.ts). The runtime guard in `run` below
// re-checks the same contract even if a model reaches for an action the schema no
// longer offers.
export const SUBAGENT_ACTOR_DESCRIPTION = [
  "Send a message to another actor, or list the actors in this session.",
  "",
  '`send` reaches a peer subagent or your parent — take the id from `list`. A',
  "worker spawned by the main agent reports to to_actor_id=\"main\"; otherwise the",
  "parent is the parent_actor_id of your own row. The message lands in that inbox and is read at its",
  "next step; an idle peer is woken for another turn on its own history. Use it for",
  "a blocker, a question a peer can answer, or a finding that changes the plan, not",
  "for routine progress. Your final result is still the report that closes the task.",
  "",
  "`list` returns this session's actors: actor_id, agent, status, liveness,",
  "parent_actor_id, description and turn_count, with `self: true` on your own row.",
  "It pages the list; pass next_after when the response carries one to continue.",
  "Sends stay inside this session; omit to_session_id.",
].join("\n")

const sendSchema = z.strictObject({
  action: z.literal("send"),
  to_session_id: z
    .string()
    .min(1)
    .optional()
    .describe(
      "(optional) Target session ID. Defaults to the current session — useful for sending to subagents in this session.",
    ),
  to_actor_id: z
    .string()
    .min(1)
    .describe(
      "Target actor ID. Use 'main' to send to a session's main agent, or a subagent ID like 'explore-1'.",
    ),
  content: z.string().min(1).describe("Message content (plain text). Wrapped in <inbox> for the receiver."),
  type: z
    .string()
    .optional()
    .describe(
      "(optional) Message type. Default 'text' is wrapped in <inbox>...</inbox>. 'actor_notification' is passed through verbatim (sender pre-renders).",
    ),
})

// The tool wrapper replaces an oversized output with truncated text, so a page
// must stay under the budget by construction: bounded rows, bounded bytes, and a
// keyset cursor that keeps every remaining actor reachable. 24 KiB leaves room for
// JSON escaping inflation under the wrapper's 50 KiB ceiling.
const LIST_MAX_ACTORS = 60
const LIST_BYTE_BUDGET = 24 * 1024
const LIST_DESCRIPTION_MAX = 160
const LIST_AGENT_MAX = 64

const listSchema = z.strictObject({
  action: z.literal("list"),
  after: z
    .string()
    .min(1)
    .optional()
    .describe(
      "(optional) Keyset cursor: the actor_id of the last row you saw. Pass a response's `next_after` to continue; omit it for the first page.",
    ),
})

export const subagentParameters = z.strictObject({
  operation: z.discriminatedUnion("action", [sendSchema, listSchema]).meta({ type: "object" }),
})

export interface ActorPromptOps {
  cancel(sessionID: SessionID): void
  resolvePromptParts(template: string): Effect.Effect<SessionPrompt.PromptInput["parts"]>
  prompt(input: SessionPrompt.PromptInput): Effect.Effect<MessageV2.WithParts>
}

const id = "actor"

/**
 * Validate a caller-chosen reasoning level against the levels the resolved model declares.
 *
 * Pure on purpose: the only thing that can regress silently here is a level that the model
 * does not offer being accepted (the caller then believes an effort was applied when none
 * was), so the decision and its message are testable without the actor graph.
 */
export function validateReasoningLevel(
  ref: string,
  explicit: string | undefined,
  offered: string[],
): { ok: true; variant?: string } | { ok: false; error: string } {
  if (explicit === undefined) return { ok: true }
  if (offered.includes(explicit)) return { ok: true, variant: explicit }
  return {
    ok: false,
    error:
      `${ref} does not offer the '${explicit}' reasoning level; ` +
      (offered.length > 0 ? `available: ${offered.join(", ")}` : `this model declares no levels`),
  }
}

/**
 * Which reasoning level the child's turns actually use.
 *
 * The precedence is the whole feature, and every branch of it is reachable from the config:
 * an explicit level wins, else the agent's own level stands, else the parent turn's level is
 * inherited — but only across a model override, and only when the resolved model offers that
 * exact level. Kept pure because a wiring bug here is invisible: the caller sees a successful
 * spawn either way.
 */
export function resolveCallVariant(input: {
  explicit?: string
  agentVariant?: string
  /** True when the caller passed `model`, which makes the child's model differ by intent. */
  modelOverridden: boolean
  agentHasModel: boolean
  parentVariant?: string
  parentModel?: { providerID: string; modelID: string }
  model: { providerID: string; modelID: string }
  /** Levels the resolved model declares. */
  offered: string[]
}): { ok: true; variant?: string } | { ok: false; error: string } {
  const ref = `${input.model.providerID}/${input.model.modelID}`
  if (input.explicit !== undefined) {
    const checked = validateReasoningLevel(ref, input.explicit, input.offered)
    return checked.ok ? checked : checked
  }
  // The agent's own level is applied downstream when nothing is passed here, so passing it
  // would pin it to this call and skip that resolution. Leave it undefined.
  const agentOwnsVariant = !!input.agentVariant && !input.modelOverridden && input.agentHasModel
  if (agentOwnsVariant) return { ok: true }
  if (!input.parentVariant) return { ok: true }
  const sameModel =
    !!input.parentModel &&
    input.parentModel.providerID === input.model.providerID &&
    input.parentModel.modelID === input.model.modelID
  if (sameModel) return { ok: true, variant: input.parentVariant }
  return input.offered.includes(input.parentVariant)
    ? { ok: true, variant: input.parentVariant }
    : { ok: true }
}

const VARIANT_PARAM_DESCRIPTION =
  "(optional) Reasoning level for this call only, e.g. `low`, `high`, `max`. It must be one the chosen model offers — `actor models` prints each model's levels. Without it the agent keeps its configured variant, and with a `model` override it inherits the parent turn's level when the model offers the same one."

const MODEL_PARAM_DESCRIPTION = "A full provider/model ID or a model group name."

export const ActorTool = Tool.define(
  id,
  Effect.gen(function* () {
    const agent = yield* Agent.Service
    const config = yield* Config.Service
    const provider = yield* Provider.Service
    const sessions = yield* Session.Service
    const actorRegistry = yield* ActorRegistry.Service
    const waiter = yield* ActorWaiter.Service
    const tasks = yield* TaskRegistry.Service

    // Resolve the Actor service through the late-bound spawnRef rather than as
    // a Layer dependency: pulling Actor.Service in here would create a layer
    // cycle (Actor → SessionPrompt → ToolRegistry → tool/actor → Actor) that
    // Effect cannot satisfy. The ref is populated by Actor.layer's initialiser
    // (see actor/spawn-ref.ts).
    const requireActor = () => {
      const a = spawnRef.current
      if (!a) {
        return Effect.fail(
          new Error(
            "Actor service unavailable — Actor.appLayer must be running for the actor tool to spawn or cancel actors",
          ),
        )
      }
      return Effect.succeed(a)
    }

    // Tool def is built lazily (function form of Init) because the dynamic
    // `subagent_type` enum below calls agent.list(), which queries
    // InstanceState — Instance is only available at tool-init time
    // (per-invocation), not at service-resolution time when ActorTool is
    // wired into ToolRegistry's layer.
    return Effect.fn("ActorTool.init")(function* () {
      // F36a: build subagent_type as a dynamic z.enum from the agent registry,
      // filtered to spawnable agents (mode === "subagent" && !hidden). Excludes
      // hidden internals (title, summary, checkpoint-writer per F24) and
      // includes both native registry agents (general/explore) and
      // user-config-defined subagents. This gives the LLM a discoverable,
      // validated list of agent types — replaces the prior bare z.string()
      // that the model couldn't introspect (root cause of three harness runs
      // with zero subagent spawns).
      const allAgents = yield* agent.list()
      const spawnable = allAgents.filter((a) => a.mode === "subagent" && !a.hidden)
      const spawnableNames = spawnable.map((a) => a.name)
      if (spawnableNames.length === 0) {
        return yield* Effect.die(new Error("No spawnable subagent types"))
      }
      const subagentTypeEnum = z.enum(spawnableNames as [string, ...string[]])

      const actorIdRequiredField = z
        .string()
        .min(1)
        .describe(
          "Actor session id to operate on. Distinct from the user-task IDs (T1, T2, ...) used by the `task` tool.",
        )

      const timeoutField = z
        .number()
        .int()
        .positive()
        .optional()
        .describe("(optional) Milliseconds to wait before returning { status: 'timeout' }. Default 600000 (10 min).")

      const runSchema = z.strictObject({
        action: z
          .literal("run")
          .describe(
            "RARE EXCEPTION — launches a subagent and waits for its inline result until completion, user input, or timeout. Interruption and timeout release the wait without cancelling the subagent. Use it only when you cannot make your very next decision without the result in THIS turn and the work is a tiny, fast lookup. For ordinary analysis, review, or implementation work use `spawn` instead.",
          ),
        description: z.string().min(1).describe("A short (3-5 words) description of the task."),
        prompt: z.string().min(1).describe("The task for the agent to perform."),
        subagent_type: subagentTypeEnum.describe("The type of specialized agent to use for this task."),
        model: z
          .string()
          .min(1)
          .optional()
          .describe(MODEL_PARAM_DESCRIPTION),
        variant: z.string().min(1).optional().describe(VARIANT_PARAM_DESCRIPTION),
        timeout_ms: timeoutField,
        command: z.string().min(1).optional().describe("(optional) The command that triggered this task."),
        task_id: z
          .string()
          .min(1)
          .optional()
          .describe(
            "(optional) If this subagent is doing work for a specific task in the `task` tool, pass that task's ID (e.g. T4, T2.1) here — only an ID the `task` tool returned this session. After completion, the actor.postStop hook validates that tasks/<task_id>/progress.md exists with the required sections. If the ID is malformed or names no existing task, the binding is silently dropped and the subagent's findings are NOT captured to that task. Leave omitted only for work that isn't tied to a task.",
          ),
        output_schema: z
          .record(z.string(), z.any())
          .optional()
          .describe(
            "(optional) A JSON Schema. When set, the subagent is forced to return a single structured object matching this schema (via the StructuredOutput tool) instead of free text; the validated object is returned in <actor_result>.",
          ),
      })

      const spawnSchema = z.strictObject({
        action: z
          .literal("spawn")
          .describe(
            "THE DEFAULT — launches a subagent in the BACKGROUND and returns its actor_id immediately, so subagents run in PARALLEL and you keep responding to the user. The result arrives as a notification, or collect it with `wait`/`status`.",
          ),
        description: z.string().min(1).describe("A short (3-5 words) description of the task."),
        prompt: z.string().min(1).describe("The task for the agent to perform."),
        subagent_type: subagentTypeEnum.describe("The type of specialized agent to use for this task."),
        model: z
          .string()
          .min(1)
          .optional()
          .describe(MODEL_PARAM_DESCRIPTION),
        variant: z.string().min(1).optional().describe(VARIANT_PARAM_DESCRIPTION),
        command: z.string().min(1).optional().describe("(optional) The command that triggered this task."),
        task_id: z
          .string()
          .min(1)
          .optional()
          .describe(
            "(optional) If this subagent is doing work for a specific task in the `task` tool, pass that task's ID (e.g. T4, T2.1) here — only an ID the `task` tool returned this session. After completion, the actor.postStop hook validates that tasks/<task_id>/progress.md exists with the required sections. If the ID is malformed or names no existing task, the binding is silently dropped and the subagent's findings are NOT captured to that task. Leave omitted only for work that isn't tied to a task.",
          ),
        output_schema: z
          .record(z.string(), z.any())
          .optional()
          .describe(
            "(optional) A JSON Schema. When set, the subagent is forced to return a single structured object matching this schema (via the StructuredOutput tool) instead of free text.",
          ),
      })

      const statusSchema = z.strictObject({
        action: z.literal("status"),
        actor_id: actorIdRequiredField,
      })

      const waitSchema = z.strictObject({
        action: z.literal("wait"),
        actor_id: actorIdRequiredField,
        timeout_ms: timeoutField,
      })

      const cancelSchema = z.strictObject({
        action: z.literal("cancel"),
        actor_id: actorIdRequiredField,
      })

      const modelsSchema = z.strictObject({
        action: z.literal("models").describe("List configured models."),
        vision: z.boolean().optional().describe("(optional) If true, list only vision-capable models (models that accept image input)."),
        limit: z.number().int().positive().optional().describe("(optional) Max number of models to return. Default 50."),
      })

      const parameters = z.strictObject({
        // .meta({ type: "object" }) is REQUIRED — without it the emitted JSON
        // schema's `operation` node has only `anyOf`, no `type`, and some models
        // (notably mimo-v2.5-pro) stringify the whole envelope
        // ({"operation":"{\"action\":\"run\",...}"}) which fails zod validation.
        // The root strictObject also means flattenDiscriminatedUnion finds no
        // root-level union and passes through unchanged — root keeps exactly one
        // key (`operation`), so models can't drop the discriminator.
        operation: z
          .discriminatedUnion("action", [
            // spawn first: it is the default action, and the model reads this
            // union in order. run stays available but is listed as the exception.
            spawnSchema,
            runSchema,
            statusSchema,
            listSchema,
            waitSchema,
            cancelSchema,
            sendSchema,
            modelsSchema,
          ])
          .meta({ type: "object" }),
      })

      const run = Effect.fn("ActorTool.execute")(function* (input: z.infer<typeof parameters>, ctx: Tool.Context) {
        const op = input.operation
        const bridge = yield* EffectBridge.make()
        const cfg = yield* config.get()

        // A subagent may list this session's actors and message any of them, but
        // never across a session boundary. The registry already hands it a
        // send/list schema (subagentParameters), but a model can still emit an
        // action the schema no longer offers, or reach the tool through the exec
        // gateway, so the contract is enforced here as well. Peer actors have a
        // primary agent type and are unaffected; system-spawned agents keep the
        // full surface because their authority is the actor.tools whitelist.
        const caller = yield* agent.get(ctx.agent)
        // handleSubtask is a trusted runtime dispatch whose context.agent names
        // the requested child. Its private context marker does not relax the
        // send/list contract for model calls, even when bypassAgentCheck is set.
        const trustedInternalSubtaskDispatch = ctx.extra?.trustedInternalSubtaskDispatch === true
        if (
          !trustedInternalSubtaskDispatch &&
          caller?.mode === "subagent" &&
          !SYSTEM_SPAWNED_AGENT_TYPES.has(caller.name)
        ) {
          if (op.action !== "send" && op.action !== "list") {
            return yield* Effect.fail(
              new RecoverableError(
                `Subagents can only use actor list and actor send. You are running as "${caller.name}"; use actor list to find a peer, then actor send with to_actor_id="main" or a peer id from that list.`,
              ),
            )
          }
          if (op.action === "send" && op.to_session_id !== undefined && op.to_session_id !== ctx.sessionID) {
            return yield* Effect.fail(
              new RecoverableError(
                'A subagent may only send inside its own session: omit to_session_id, or pass the id of the session you are running in.',
              ),
            )
          }
        }

        // Helper: "actor belongs to another session OR doesn't exist" response.
        // Same response for both cases — don't leak the difference (POSIX: you can
        // only reap your own children).
        const unknownResponse = (label: string, actorID: string) => {
          const snapshot = { status: "unknown" as const, actor_id: actorID }
          return {
            title: `Actor ${label}: unknown`,
            output: JSON.stringify(snapshot),
            metadata: { actor_id: actorID, status: "unknown" } as Record<string, any>,
          }
        }

        // Look up an actor in the registry. Subagent actors live under
        // ctx.sessionID; peer actors live under their own sessionID (== actorID).
        // Try the subagent location first, then fall back to the peer location.
        const findActor = Effect.fn("ActorTool.findActor")(function* (actorID: string) {
          const sub = yield* actorRegistry.get(ctx.sessionID, actorID)
          if (sub) return { entry: sub, sessionID: ctx.sessionID }
          const sid = SessionID.make(actorID)
          const peer = yield* actorRegistry.get(sid, actorID)
          if (peer) return { entry: peer, sessionID: sid }
          return undefined
        })

        // One receipt per terminal execution. `admitted` means the parent inbox
        // holds the report — admission and parent consumption are reported
        // separately, so a queued report is never read as a consumed one.
        // `unverified` names why nothing was recorded; the report body is never
        // copied here, only the ids and state that locate it.
        const describeDelivery = Effect.fn("ActorTool.describeDelivery")(function* (
          sessionID: SessionID,
          entry: Actor & { executionActive: boolean },
        ) {
          if (!entry.background)
            return {
              status: "not_applicable" as const,
              reason: "foreground actor: the caller receives the result directly",
            }
          if (entry.executionActive)
            return { status: "pending" as const, reason: "the current execution has not settled" }
          const controller = inboxControllerRef.current
          const receipt = controller
            ? yield* controller.findByIdempotencyKey(
                terminalReceiptKey({
                  sessionID,
                  actorID: entry.actorID,
                  ...(entry.resultMessageID ? { resultMessageID: entry.resultMessageID } : {}),
                  ...(entry.time.completed !== undefined ? { completedAt: entry.time.completed } : {}),
                }),
              )
            : undefined
          if (receipt)
            return {
              status: "admitted" as const,
              receiptID: receipt.id,
              inputMessageID: String(receipt.inputMessageID),
              admission: receipt.state,
              consumed: receipt.consumed,
              ...(receipt.outcome ? { outcome: receipt.outcome } : {}),
              ...(receipt.error ? { error: receipt.error } : {}),
            }
          const parentSessionID =
            entry.mode === "peer"
              ? yield* sessions.get(sessionID).pipe(
                  Effect.map((parent) => parent.parentID),
                  Effect.catchCause(() => Effect.succeed(undefined)),
                )
              : sessionID
          const receiverActorID = entry.parentActorID ?? "main"
          const receiver = parentSessionID ? yield* actorRegistry.get(parentSessionID, receiverActorID) : undefined
          return receiver
            ? {
                status: "unverified" as const,
                reason:
                  "no receipt for this execution: it may have expired, or the process died before admission was recorded",
              }
            : {
                status: "unverified" as const,
                reason: `report not delivered: receiver ${receiverActorID} is not registered in the parent session`,
              }
        })

        if (op.action === "list") {
          // Discovery surface: every actor of this session — main, siblings and
          // nested children — with the registry's derived liveness, so a worker
          // can find a peer to address without being told its id up front.
          const self = ctx.actorID ?? "main"
          // listBySession orders by rowid (insertion order), so a peer spawned
          // between two pages can only append — never land behind the cursor.
          // Ordering by time_created would not: timestamps tie at millisecond
          // granularity, and a later insert can carry the cursor's own stamp.
          const ordered = yield* actorRegistry.listBySession(ctx.sessionID)
          let start = 0
          if (op.after !== undefined) {
            const index = ordered.findIndex((entry) => entry.actorID === op.after)
            if (index < 0) {
              return yield* Effect.fail(
                new RecoverableError(
                  `Unknown list cursor "${op.after}": it names no actor in this session. Call list without \`after\` to start from the first page.`,
                ),
              )
            }
            start = index + 1
          }
          const row = (entry: (typeof ordered)[number]) => ({
            actor_id: entry.actorID,
            agent: entry.agent.length > LIST_AGENT_MAX ? entry.agent.slice(0, LIST_AGENT_MAX) : entry.agent,
            mode: entry.mode,
            status: entry.status,
            liveness: undefined as string | undefined,
            parent_actor_id: entry.parentActorID,
            description:
              entry.description.length > LIST_DESCRIPTION_MAX
                ? `${entry.description.slice(0, LIST_DESCRIPTION_MAX - 1)}…`
                : entry.description,
            turn_count: entry.turnCount,
            last_activity_time: entry.lastActivityTime,
            self: entry.actorID === self,
          })
          // Budget the page on the rows themselves, not a row count: a schema-valid
          // description or agent name can be long, and one row always ships so a
          // pathologically large actor cannot deadlock the walk.
          const chosen: { entry: (typeof ordered)[number]; row: ReturnType<typeof row> }[] = []
          let bytes = 0
          for (const entry of ordered.slice(start)) {
            const candidate = row(entry)
            const size = Buffer.byteLength(JSON.stringify(candidate)) + 1
            if (chosen.length >= LIST_MAX_ACTORS) break
            if (chosen.length > 0 && bytes + size > LIST_BYTE_BUDGET) break
            chosen.push({ entry, row: candidate })
            bytes += size
          }
          const actors = yield* Effect.forEach(
            chosen,
            ({ entry, row: candidate }) =>
              actorRegistry.liveness(ctx.sessionID, entry.actorID).pipe(
                // `liveness` re-reads the row, so status comes from THAT read:
                // mixing it with the earlier listBySession row can report "idle"
                // next to "progressing" for one actor in one response.
                // Every field that feeds a staleness judgement comes from the same
                // read: mixing an earlier activity stamp with a later liveness can
                // claim "progressing" next to an activity age past the stall window.
                Effect.map((live) => ({
                  ...candidate,
                  status: live?.actor.status ?? candidate.status,
                  liveness: live?.liveness,
                  turn_count: live?.actor.turnCount ?? candidate.turn_count,
                  last_activity_time: live?.actor.lastActivityTime ?? candidate.last_activity_time,
                })),
              ),
            { concurrency: "unbounded" },
          )
          const next = start + chosen.length < ordered.length ? chosen[chosen.length - 1]?.row.actor_id : undefined
          return {
            title: `Actors: ${ordered.length}`,
            output: JSON.stringify({
              actors,
              total: ordered.length,
              ...(next !== undefined ? { next_after: next } : {}),
            }),
            metadata: { count: ordered.length, actor_ids: actors.map((actor) => actor.actor_id) } as Record<string, any>,
          }
        }

        if (op.action ==="send") {
          const inboxSvc = inboxServiceRef.current
          if (!inboxSvc) {
            return yield* Effect.fail(
              new Error("Inbox service unavailable — Inbox.layer must be running for the actor tool to send messages"),
            )
          }
          const targetSid = op.to_session_id !== undefined ? SessionID.make(op.to_session_id) : ctx.sessionID
          const sendResult = yield* inboxSvc
            .accept({
              receiverSessionID: targetSid,
              receiverActorID: op.to_actor_id,
              senderSessionID: ctx.sessionID,
              // The precise actor id ("explore-1"), not the agent name, so a peer
              // can see who asked and reply to that id.
              senderActorID: ctx.actorID ?? ctx.agent ?? "main",
              content: op.content,
              ...(op.type !== undefined ? { type: op.type } : {}),
            })
            .pipe(
              Effect.catchTag("InboxReceiverNotFound", () =>
                Effect.succeed({ inboxID: null as string | null, error: "receiver not found" }),
              ),
            )
          if ("error" in sendResult) {
            return {
              title: `Send failed: receiver not found`,
              output: JSON.stringify(sendResult),
              metadata: {
                receiver_actor_id: op.to_actor_id,
                receiver_session_id: targetSid,
                error: sendResult.error,
              } as Record<string, any>,
            }
          }
          return {
            title: `Sent to ${op.to_actor_id}`,
            output: JSON.stringify(sendResult),
            metadata: {
              inboxID: sendResult.inboxID,
              inputMessageID: sendResult.inputMessageID,
              receiver_actor_id: op.to_actor_id,
              receiver_session_id: targetSid,
            } as Record<string, any>,
          }
        }

        if (op.action ==="status") {
          const found = yield* findActor(op.actor_id)
          if (!found) return unknownResponse("status", op.actor_id)
          const entry = yield* waiter.status(found.entry)
          const delivery = yield* describeDelivery(found.sessionID, entry)
          const snapshot = {
            status: entry.status,
            executionActive: entry.executionActive,
            executionState: entry.executionState,
            actor_id: entry.actorID,
            description: entry.description,
            agent: entry.agent,
            background: entry.background,
            turnCount: entry.turnCount,
            lastTurnTime: entry.lastTurnTime,
            lastOutcome: entry.lastOutcome,
            ...(entry.lastError !== undefined ? { error: entry.lastError } : {}),
            time: entry.time,
            delivery,
          }
          return {
            title: `Actor status: ${entry.executionState}`,
            output: JSON.stringify(snapshot),
            metadata: { actor_id: entry.actorID, status: entry.status } as Record<string, any>,
          }
        }

        if (op.action ==="wait") {
          const found = yield* findActor(op.actor_id)
          if (!found) return unknownResponse("wait", op.actor_id)
          const snap = yield* waiter.wait({
            sessionID: found.sessionID,
            actor_id: op.actor_id,
            timeout_ms: op.timeout_ms,
          })
          const title =
            snap.status === "interrupted"
              ? "Actor wait: interrupted by user message"
              : `Actor wait: ${snap.status}${snap.lastOutcome ? "/" + snap.lastOutcome : ""}`
          const output =
            snap.status === "interrupted"
              ? JSON.stringify(snap) + "\n" + ActorWaiter.WAIT_INTERRUPTED_HINT
              : JSON.stringify(snap.status === "timeout" ? { ...snap, hint: ActorWaiter.WAIT_TIMEOUT_HINT } : snap)
          return {
            title,
            output,
            metadata: {
              actor_id: snap.actor_id,
              status: snap.status,
              ...(snap.lastOutcome ? { lastOutcome: snap.lastOutcome } : {}),
            } as Record<string, any>,
          }
        }

        if (op.action ==="cancel") {
          const found = yield* findActor(op.actor_id)
          if (!found) return unknownResponse("cancel", op.actor_id)
          const entry = found.entry

          // Already terminal? No-op — return current status. Idempotent.
          if (entry.status === "idle") {
            const snapshot = {
              status: entry.status,
              actor_id: entry.actorID,
              description: entry.description,
              agent: entry.agent,
              background: entry.background,
            }
            return {
              title: `Actor cancel: ${entry.status}`,
              output: JSON.stringify(snapshot),
              metadata: { actor_id: entry.actorID, status: entry.status } as Record<string, any>,
            }
          }

          // Signal the actor through Actor.cancel — marks status "cancelled" in the registry.
          const actorForCancel = yield* requireActor()
          yield* actorForCancel.cancel(found.sessionID, entry.actorID, "graceful")

          const snapshot = {
            status: "cancelled" as const,
            actor_id: entry.actorID,
            description: entry.description,
            agent: entry.agent,
            background: entry.background,
          }
          return {
            title: `Actor cancel: cancelled`,
            output: JSON.stringify(snapshot),
            metadata: { actor_id: entry.actorID, status: "cancelled" } as Record<string, any>,
          }
        }

        if (op.action === "models") {
          const providers = yield* provider.list()
          const allModels = Object.values(providers).flatMap((info) => Object.values(info.models))
          const filtered = op.vision ? allModels.filter((m) => m.capabilities.input.image === true) : allModels
          const ordered = op.vision
            ? sortVisionModels(filtered)
            : [...filtered].sort((a, b) => `${a.providerID}/${a.id}`.localeCompare(`${b.providerID}/${b.id}`))
          const limit = op.limit ?? 50
          const shown = ordered.slice(0, limit)
          const lines = shown.map((m) => {
            const levels = Object.keys(m.variants ?? {})
            const vision = m.capabilities.input.image ? " (vision)" : ""
            return `${m.providerID}/${m.id}${vision}${levels.length > 0 ? ` @ ${levels.join(",")}` : ""}`
          })
          const header = op.vision ? "Configured vision-capable model candidates" : "Configured model candidates"
          const more = ordered.length > shown.length ? `\n… and ${ordered.length - shown.length} more (raise limit)` : ""
          const output = shown.length === 0
            ? (op.vision ? "No vision-capable models are configured. Configure a vision model or use an OCR tool." : "No models are configured.")
            : `${header} (${shown.length} of ${ordered.length}):\n${lines.join("\n")}${more}\nA listed model can still fail when called (for example, due to access, credentials, or quota). Pass any level after @ to --variant.`
          return { title: header, output, metadata: { count: shown.length, total: ordered.length, vision: !!op.vision } as Record<string, any> }
        }

        // op.action ==="run" or "spawn" — schema guarantees
        // description / prompt / subagent_type are present and non-empty.
        //
        // Final defence line for the no-nested-delegation invariant that
        // ToolRegistry.available already enforces by masking `actor` out of every
        // subagent's schema: refuse a spawn whose caller is itself a subagent, so
        // a stale prompt-cached schema or a hand-rolled call site cannot recurse.
        // bypassAgentCheck marks a dispatch that did NOT originate from a model
        // deciding to delegate — handleSubtask (where ctx.agent is the CHILD being
        // spawned, not the caller) and explicit user @agent mentions — so those
        // legitimately pass through.
        if (!ctx.extra?.bypassAgentCheck) {
          const caller = yield* agent.get(ctx.agent)
          if (caller?.mode === "subagent" && !SYSTEM_SPAWNED_AGENT_TYPES.has(caller.name)) {
            return yield* Effect.fail(
              new RecoverableError(
                `Subagents cannot spawn other subagents. You are running as "${caller.name}"; complete this task yourself with the tools available to you.`,
              ),
            )
          }
          yield* ctx.ask({
            permission: "actor",
            patterns: [op.subagent_type],
            always: ["*"],
            metadata: {
              description: op.description,
              subagent_type: op.subagent_type,
            },
          })
        }

        const next = yield* agent.get(op.subagent_type)
        if (!next) {
          return yield* Effect.fail(
            new RecoverableError(
              `Unknown agent type "${op.subagent_type}". Valid subagent_type values are listed in the actor tool description — pass one of those.`,
            ),
          )
        }

        const prompt = op.prompt

        const msg = yield* Effect.sync(() => MessageV2.get({ sessionID: ctx.sessionID, messageID: ctx.messageID }))
        if (msg.info.role !== "assistant") return yield* Effect.fail(new Error("Not an assistant message"))

        const modelRef = op.model ?? next.modelRef
        const model = modelRef
          ? yield* provider
              .resolveModelRef(modelRef, msg.info.providerID)
              .pipe(Effect.map((m) => ({ modelID: m.id, providerID: m.providerID })))
          : (next.model ?? {
              modelID: msg.info.modelID,
              providerID: msg.info.providerID,
            })

        // Reasoning variant (docs/compose/spec/reasoning-variants.md S2.3): an agent with its
        // own variant on its own configured model keeps it (SessionPrompt applies it when no
        // variant is passed). Otherwise inherit the parent turn's variant — as-is on the same
        // model, and on a different model only when that model offers the same level.
        // An explicit --model always counts as an override, even when it names the agent's own model.
        // The level is validated against the model actually resolved for this call: a level the
        // model does not declare would otherwise be dropped silently and the caller would believe
        // it was applied.
        const target = yield* provider
          .getModel(model.providerID, model.modelID)
          .pipe(Effect.catchDefect(() => Effect.succeed(undefined)))
        const resolved = resolveCallVariant({
          explicit: op.variant,
          agentVariant: next.variant,
          modelOverridden: !!op.model,
          agentHasModel: !!(next.model || next.modelRef),
          parentVariant: msg.info.variant,
          parentModel:
            msg.info.providerID && msg.info.modelID
              ? { providerID: msg.info.providerID, modelID: msg.info.modelID }
              : undefined,
          model: { providerID: model.providerID, modelID: model.modelID },
          offered: Object.keys(target?.variants ?? {}),
        })
        if (!resolved.ok) return yield* Effect.fail(new Error(resolved.error))
        const variant = resolved.variant

        // Validate task_id by reference at execute time (NOT in the schema, so a
        // bad value degrades instead of hard-failing the call). A malformed shape
        // or an ID that names no task in this session ⇒ run ad-hoc (task_id
        // dropped) and tell the model why, so a fabricated ID becomes harmless
        // instead of triggering phantom postStop progress nagging.
        let effectiveTaskId = op.task_id
        let taskNotice = ""
        if (op.task_id) {
          if (!TaskID.safeParse(op.task_id).success) {
            effectiveTaskId = undefined
            taskNotice = `note: task_id "${op.task_id}" is not a valid task ID (expected Tn or Tn.m); ran ad-hoc. Task IDs come from the \`task\` tool.`
          } else {
            const existing = yield* tasks.get({ session_id: ctx.sessionID, id: op.task_id })
            if (!existing) {
              effectiveTaskId = undefined
              taskNotice = `note: task_id "${op.task_id}" does not exist in this session; ran ad-hoc. Create it with the \`task\` tool first, or omit task_id.`
            }
          }
        }

        // v6: subagents share the parent's sessionID and run as registered actors
        // under the parent. Actor.spawn handles registry registration, forking
        // the agent loop, and sending inbox notifications on terminal — replacing
        // the legacy session.create + manual fork path that lived here pre-Task-29.
        const actor = yield* requireActor()
        let actorID: string | undefined
        let afterRevision: number | undefined
        const notifyOnCompletion = op.action === "run"
          ? yield* Effect.acquireRelease(Deferred.make<boolean>(), (decision) => Deferred.succeed(decision, false))
          : undefined
        if (op.action === "run") {
          function cancelHandler() {
            if (actorID) bridge.fork(actor.cancel(ctx.sessionID, actorID, "graceful"))
          }
          yield* Effect.acquireRelease(
            Effect.sync(() => ctx.abort.addEventListener("abort", cancelHandler)),
            () => Effect.sync(() => ctx.abort.removeEventListener("abort", cancelHandler)),
          )
          if (ctx.abort.aborted) return yield* Effect.interrupt
          const tq = inboxControllerRef.current
          if (tq) afterRevision = yield* tq.observeInput({ sessionID: ctx.sessionID, agentID: "main" }, -1)
        }
        const spawnResult = yield* actor.spawn({
          mode: "subagent",
          sessionID: ctx.sessionID,
          agentType: next.name,
          description: op.description,
          task: prompt,
          context: "none",
          tools: next.toolAllowlist ? [...next.toolAllowlist] : "INHERIT",
          model,
          ...(variant ? { variant } : {}),
          // run owns an interruptible wait; the child must outlive it and still notify.
          background: true,
          notifyOnCompletion,
          // Record the parent so `list` can show the link and completion delivery
          // resolves it instead of falling back to "main" by guess.
          parentActorID: ctx.actorID ?? "main",
          task_id: effectiveTaskId,
          onActorID: (id) => {
            actorID = id
            if (op.action === "run" && ctx.abort.aborted)
              bridge.fork(actor.cancel(ctx.sessionID, id, "graceful"))
          },
          onReady: ({ actorID, sessionID }) =>
            ctx.metadata({
              title: op.description,
              metadata: { sessionId: sessionID, actorId: actorID, model },
            }),
          ...(op.output_schema
            ? { format: { type: "json_schema" as const, schema: op.output_schema, retryCount: 2 } }
            : {}),
        })

        if (op.action ==="spawn") {
          return {
            title: op.description,
            metadata: { sessionId: spawnResult.sessionID, actorId: spawnResult.actorID, model },
            output:
              (taskNotice ? taskNotice + "\n" : "") +
              `Background sub-session started. actor_id: ${spawnResult.actorID}\nThe result will be delivered as a notification when complete.`,
          }
        }

        const snap = yield* waiter.wait({
          sessionID: spawnResult.sessionID,
          actor_id: spawnResult.actorID,
          timeout_ms: op.timeout_ms,
          afterRevision,
        }).pipe(Effect.raceFirst(Deferred.await(spawnResult.outcome).pipe(Effect.as(undefined))))
        if (snap && (snap.status === "interrupted" || snap.status === "timeout")) {
          if (notifyOnCompletion) yield* Deferred.succeed(notifyOnCompletion, !ctx.abort.aborted)
          return {
            title: snap.status === "interrupted" ? "Actor run: interrupted by user message" : "Actor run: timeout",
            metadata: {
              sessionId: spawnResult.sessionID,
              actorId: spawnResult.actorID,
              actor_id: spawnResult.actorID,
              status: snap.status,
              model,
            } as Record<string, any>,
            output:
              (taskNotice ? taskNotice + "\n" : "") +
              (snap.status === "interrupted"
                ? JSON.stringify(snap) + "\n" + ActorWaiter.WAIT_INTERRUPTED_HINT
                : JSON.stringify({ ...snap, hint: ActorWaiter.WAIT_TIMEOUT_HINT })),
          }
        }
        // Only spawn's reconciled outcome is authoritative. If execution exits
        // without publishing it, never wait again or substitute a registry outcome.
        if (!(yield* Deferred.isDone(spawnResult.outcome))) {
          return yield* Effect.fail(
            new Error(`Actor ${spawnResult.actorID} exited without an authoritative outcome: ${JSON.stringify(snap)}`),
          )
        }
        const outcome = yield* Deferred.await(spawnResult.outcome)

        // Blocking run preserves the pre-unification contract: tool call fails
        // when the child fails. The LLM sees a tool error, not a "success with
        // error in output." (The explicit action="wait" returns the structured
        // snapshot as a regular tool result — that's a different contract.)
        if (outcome.status === "failure") {
          const partial = outcome.structured !== undefined ? JSON.stringify(outcome.structured) : outcome.finalText
          return yield* Effect.fail(new Error(`Tool execution failed: ${outcome.error ?? "unknown"}${partial === undefined ? "" : `\nPartial result: ${partial}`}`))
        }

        const resultText =
          outcome.status === "success"
            ? outcome.structured !== undefined
              ? JSON.stringify(outcome.structured)
              : (outcome.finalText ?? "(no output)")
            : "<cancelled>task was cancelled</cancelled>"
        const statusAttr = outcome.status === "success" ? (outcome.reportedStatus ?? "unknown") : outcome.status
        const summaryAttr =
          outcome.status === "success" && outcome.reportedSummary
            ? ` summary="${outcome.reportedSummary.replace(/\s+/g, " ").replace(/"/g, "'").trim()}"`
            : ""
        return {
          title: op.description,
          metadata: { sessionId: spawnResult.sessionID, actorId: spawnResult.actorID, model } as Record<string, any>,
          output: [
            ...(taskNotice ? [taskNotice, ""] : []),
            `actor_id: ${spawnResult.actorID} (to give this subagent more work, \`send\` it another message)`,
            "",
            `<actor_result status="${statusAttr}"${summaryAttr}>`,
            resultText,
            "</actor_result>",
            ...(outcome.status === "success" ? (outcome.warnings ?? []).map((warning) => `Warning: ${warning}`) : []),
          ].join("\n"),
        }
      }, Effect.scoped)

      return {
        description: withCheckpointDescription(DESCRIPTION, DESCRIPTION_CHECKPOINT),
        parameters,
        // Tolerance lives here, not in `parameters`: the emitted JSON Schema must
        // stay exactly as advertised (one root key, `operation` typed "object").
        coerceArgs: coerceActorArguments,
        execute: (input: z.infer<typeof parameters>, ctx: Tool.Context) => run(input, ctx).pipe(Effect.orDie),
      }
    })
  }),
)
