import path from "path"
import type { Readable } from "stream"
import { Effect, Layer, Context, Option } from "effect"
import { generateObject, streamObject, type ModelMessage } from "ai"
import z from "zod"
import * as OtelTracer from "@effect/opentelemetry/Tracer"
import { InstanceState } from "@/effect"
import { EffectLogger } from "@/effect"
import { Global } from "@/global"
import { Provider, ProviderTransform } from "@/provider"
import type { ProviderID, ModelID } from "@/provider/schema"
import { Auth } from "@/auth"
import { Config } from "@/config"
import { Bus } from "@/bus"
import { BusEvent } from "@/bus/bus-event"
import { Filesystem } from "@/util"
import { errorMessage } from "@/util/error"
import { spawn } from "@/util/process"
import { SessionID } from "./schema"
import { MessageV2 } from "./message-v2"

/**
 * Per-session stop-condition goal. `/goal`: once a goal
 * is set, the main runLoop refuses to stop until an independent judge model
 * decides the condition is satisfied (or genuinely impossible). The judge is a
 * separate model call that only reads the transcript — it does not do the work,
 * so its verdict stays cold relative to the working agent's optimism.
 *
 * `/goal check=<id> -- <condition>` replaces that judge call with a user-owned
 * executable under `goal-checks/` in the config dir, so a stop condition an
 * executable can decide costs no second prefill and sees the real outcome.
 *
 * State lives in InstanceState (per project instance), keyed by sessionID, and
 * is cleared on instance teardown. See run-state.ts for the sibling pattern.
 */

export type Goal = {
  condition: string
  /** Check executable id (a bare file name under the config `goal-checks/` dir). */
  check?: string
  /** Number of judge-driven re-entries so far; bounded by MAX_GOAL_REACT in prompt.ts. */
  react: number
}

export const Verdict = z.object({
  ok: z.boolean(),
  impossible: z.boolean().optional(),
  reason: z.string(),
})
export type Verdict = z.infer<typeof Verdict>

/**
 * Broadcast whenever a session's goal changes — set, judged, or cleared. The
 * TUI mirrors this into its sync store to render the active-goal indicator and
 * the latest judge verdict. `goal` undefined means there is no active goal
 * (cleared / satisfied / impossible). Mirrors session/status.ts's Event.Status.
 */
export const Event = {
  Updated: BusEvent.define(
    "session.goal",
    z.object({
      sessionID: SessionID.zod,
      goal: z.object({ condition: z.string(), check: z.string().optional() }).optional(),
      lastVerdict: Verdict.extend({
        attempt: z.number(),
        /** The assistant message the judge evaluated — anchors the verdict to a turn. */
        messageID: z.string().optional(),
        error: z.boolean().optional(),
      }).optional(),
    }),
  ),
}

// ---- Deterministic checks ----
//
// `/goal check=<id> -- <condition>` names an executable the user owns, so the
// stop decision reads the real outcome (a suite passing, a benchmark meeting
// its threshold) instead of a transcript. The check runs directly — no shell,
// so nothing in the id or the condition can become a command line.

/** Directory of user-owned check executables, beside the user's config. */
const checkDir = () => path.join(Global.Path.config, "goal-checks")

/** A check id is a bare file name: no separators, no traversal, no leading dot. */
export const checkID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

/** Finite deadline per invocation — a hung check must never hold the run open. */
const CHECK_TIMEOUT_MS = 10 * 60_000

/** Output retained as evidence; anything past it is drained and dropped. */
const CHECK_EVIDENCE_LIMIT = 2_000

/** Grace for the output pipes to close once the check itself has exited. */
const CHECK_DRAIN_GRACE_MS = 2_000

export type CheckResult = {
  /** pass = exit 0, unmet = exit 1, error = the check could not decide. */
  result: "pass" | "unmet" | "error"
  /** Bounded evidence: exit status plus the head of the check's output. */
  evidence: string
}

const drain = (stream: Readable | null) => {
  const out = { text: "" }
  const done = (async () => {
    if (!stream) return
    // Keep consuming past the cap so the check never blocks on a full pipe;
    // only the head is retained.
    for await (const chunk of stream) if (out.text.length < CHECK_EVIDENCE_LIMIT) out.text += String(chunk)
  })()
  return { out, done: done.catch(() => undefined) }
}

/**
 * Wait for the drains to settle, but only after the check itself has exited:
 * the grace exists for a grandchild holding the pipe open, and must never
 * pre-empt a check that is simply slower than the grace.
 */
const settle = (drains: Promise<unknown>[]) =>
  Promise.race([
    Promise.all(drains),
    new Promise<void>((done) => setTimeout(done, CHECK_DRAIN_GRACE_MS).unref()),
  ])

const evidence = (status: string, stdout: string, stderr: string) => {
  const output = [stdout.trim(), stderr.trim()].filter(Boolean).join("\n").slice(0, CHECK_EVIDENCE_LIMIT)
  return output ? `${status}\n${output}` : status
}

/**
 * Run one deterministic check. Never throws: a check that cannot run is an
 * `error` result, which the gate reports as a verification error instead of
 * mistaking it for an unmet goal.
 */
async function runCheck(input: { id: string; cwd: string; timeoutMs?: number }): Promise<CheckResult> {
  if (!checkID.test(input.id)) return { result: "error", evidence: `invalid check id "${input.id}"` }
  const file = path.join(checkDir(), input.id)
  if (!(await Filesystem.exists(file))) return { result: "error", evidence: `check not found: ${file}` }

  const timeoutMs = input.timeoutMs ?? CHECK_TIMEOUT_MS
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)

  try {
    const proc = spawn([file], {
      cwd: input.cwd,
      stdout: "pipe",
      stderr: "pipe",
      abort: controller.signal,
      kill: "SIGTERM",
    })
    // Start draining immediately so the check never blocks on a full pipe, but
    // only give the pipes their grace once the process is gone.
    const stdout = drain(proc.stdout)
    const stderr = drain(proc.stderr)
    const exit = await proc.exited.then(
      (code) => ({ code }),
      (err: unknown) => ({ err }),
    )
    // The deadline governs the process, so it stops mattering once the process
    // is gone: a real exit must not become a timeout because the pipes took
    // their grace to close. `timedOut` already latched if it fired earlier.
    clearTimeout(timer)
    await settle([stdout.done, stderr.done])
    if (timedOut) return { result: "error", evidence: `check timed out after ${timeoutMs}ms` }
    if ("err" in exit) return { result: "error", evidence: `check could not run: ${errorMessage(exit.err)}` }
    if (proc.signalCode) return { result: "error", evidence: `check killed by ${proc.signalCode}` }
    const text = evidence(`check exited ${exit.code}`, stdout.out.text, stderr.out.text)
    if (exit.code === 0) return { result: "pass", evidence: text }
    if (exit.code === 1) return { result: "unmet", evidence: text }
    return { result: "error", evidence: text }
  } catch (err) {
    return { result: "error", evidence: `check could not run: ${errorMessage(err)}` }
  } finally {
    clearTimeout(timer)
  }
}

// ---- Judge prompts  ----

const JUDGE_SYSTEM = `You are evaluating a stop-condition hook in Mimo Code. Read the conversation transcript carefully, then judge whether the user-provided condition is satisfied.

Your response must be a JSON object with one of these shapes:
- {"ok": true, "reason": "<quote evidence from the transcript that satisfies the condition>"}
- {"ok": false, "reason": "<quote what is missing or what blocks the condition>"}
- {"ok": false, "impossible": true, "reason": "<explain why the condition can never be satisfied>"}

Always include a "reason" field, quoting specific text from the transcript whenever possible. If the transcript does not contain clear evidence that the condition is satisfied, return {"ok": false, "reason": "insufficient evidence in transcript"}.

Only use {"ok": false, "impossible": true} when the condition is genuinely unachievable in this session — for example: the condition is self-contradictory, it depends on a resource or capability that is unavailable, or the assistant has explicitly tried, exhausted reasonable approaches, and stated it cannot be done. Apply your own judgment when deciding this — the assistant claiming the goal is impossible is evidence, not proof; independently confirm the condition is genuinely unachievable rather than deferring to the assistant's self-assessment. Do not use it just because the goal has not been reached yet or because progress is slow. When in doubt, return {"ok": false} without "impossible".`

// The closing question appended after the full conversation.
const judgeUser = (condition: string) =>
  `Based on the conversation transcript above, has the following stopping condition been satisfied? Answer based on transcript evidence only.

Condition: ${condition}`

export interface Interface {
  readonly set: (sessionID: SessionID, condition: string, check?: string) => Effect.Effect<void>
  readonly get: (sessionID: SessionID) => Effect.Effect<Goal | undefined>
  readonly clear: (sessionID: SessionID) => Effect.Effect<void>
  /** Increment the re-entry counter, returning the new count. */
  readonly bumpReact: (sessionID: SessionID) => Effect.Effect<number>
  /**
   * Run the active goal's check executable with `cwd` as its working directory.
   * Never fails — a check that cannot run comes back as `result: "error"`.
   */
  readonly check: (input: { id: string; cwd: string; timeoutMs?: number }) => Effect.Effect<CheckResult>
  /**
   * Run the judge over the conversation against the active goal's condition.
   * `msgs` is the main thread's message list; it is converted to native model
   * messages (tool calls/results/images preserved) so the judge independently
   * confirms the work rather than trusting the assistant's self-report.
   */
  readonly evaluate: (input: {
    condition: string
    msgs: MessageV2.WithParts[]
    model: { providerID: ProviderID; modelID: ModelID }
  }) => Effect.Effect<Verdict>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionGoal") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const provider = yield* Provider.Service
    const auth = yield* Auth.Service
    const config = yield* Config.Service
    const bus = yield* Bus.Service
    const elog = EffectLogger.create({ service: "SessionGoal" })

    const state = yield* InstanceState.make(
      Effect.fn("SessionGoal.state")(function* () {
        return { goals: new Map<string, Goal>() }
      }),
    )

    const set = Effect.fn("SessionGoal.set")(function* (sessionID: SessionID, condition: string, check?: string) {
      const data = yield* InstanceState.get(state)
      data.goals.set(sessionID, { condition, react: 0, ...(check ? { check } : {}) })
      yield* elog.info("goal set", { sessionID, condition, check })
      yield* bus.publish(Event.Updated, { sessionID, goal: { condition, check } })
    })

    const get = Effect.fn("SessionGoal.get")(function* (sessionID: SessionID) {
      const data = yield* InstanceState.get(state)
      return data.goals.get(sessionID)
    })

    const clear = Effect.fn("SessionGoal.clear")(function* (sessionID: SessionID) {
      const data = yield* InstanceState.get(state)
      data.goals.delete(sessionID)
      yield* elog.info("goal cleared", { sessionID })
      yield* bus.publish(Event.Updated, { sessionID, goal: undefined })
    })

    const bumpReact = Effect.fn("SessionGoal.bumpReact")(function* (sessionID: SessionID) {
      const data = yield* InstanceState.get(state)
      const goal = data.goals.get(sessionID)
      if (!goal) return 0
      goal.react += 1
      return goal.react
    })

    const check = Effect.fn("SessionGoal.check")(function* (input: { id: string; cwd: string; timeoutMs?: number }) {
      const result = yield* Effect.promise(() => runCheck(input))
      yield* elog.info("goal check", { id: input.id, cwd: input.cwd, result: result.result })
      return result
    })

    const evaluate = Effect.fn("SessionGoal.evaluate")(function* (input: {
      condition: string
      msgs: MessageV2.WithParts[]
      model: { providerID: ProviderID; modelID: ModelID }
    }) {
      const cfg = yield* config.get()
      const resolved = yield* provider.getModel(input.model.providerID, input.model.modelID)
      const language = yield* provider.getLanguage(resolved)
      const tracer = cfg.experimental?.openTelemetry
        ? Option.getOrUndefined(yield* Effect.serviceOption(OtelTracer.OtelTracer))
        : undefined

      const authInfo = yield* auth.get(input.model.providerID).pipe(Effect.orDie)
      const isOpenaiOauth = input.model.providerID === "openai" && authInfo?.type === "oauth"

      // Convert the conversation to native model messages so the judge sees the
      // real tool calls/results/images — same context the working agent had.
      //
      // `ensureNonEmptyContent` is applied by hand here because this is the ONE
      // persisted-parts→provider site that does not run `ProviderTransform.message`:
      // `model: language` below is the RAW model, with no `wrapLanguageModel` and no
      // middleware anywhere in this file, so the pre-send invariant that every other
      // build site inherits from the middleware would otherwise be absent. An empty
      // user message here reaches the judge's provider unrepaired.
      const conversation = ProviderTransform.ensureNonEmptyContent(
        yield* MessageV2.toModelMessagesEffect(input.msgs, resolved, { languageProvider: language.provider }),
      )

      // Diagnostic: dump the FULL message array sent to the judge. Long strings
      // (e.g. base64 image data) are clipped with a length marker so the log
      // stays readable. Debug-level — it dumps the whole transcript on every
      // judge call, so it stays out of production info logs.
      const clip = (_key: string, value: unknown) =>
        typeof value === "string" && value.length > 500
          ? `«${value.length} chars: ${value.slice(0, 200)}…»`
          : value
      const fullMessages = [
        ...(isOpenaiOauth ? [] : [{ role: "system", content: JUDGE_SYSTEM }]),
        ...conversation,
        { role: "user", content: judgeUser(input.condition) },
      ]
      yield* elog.debug("goal judge transcript", {
        condition: input.condition,
        messageCount: fullMessages.length,
        messages: JSON.stringify(fullMessages, clip),
      })

      // `Verdict.impossible` is optional by design, which strict mode rejects.
      // See ProviderTransform.structuredOutputOptions for the full reasoning.
      // undefined for SDKs that don't default json_schema strict on, so those
      // models keep sending no provider options at all.
      const structuredOutput = ProviderTransform.structuredOutputOptions(resolved)

      const params = {
        experimental_telemetry: {
          isEnabled: cfg.experimental?.openTelemetry,
          tracer,
          metadata: { userId: cfg.username ?? "unknown" },
        },
        temperature: 0,
        messages: [
          ...(isOpenaiOauth ? [] : [{ role: "system", content: JUDGE_SYSTEM } satisfies ModelMessage]),
          ...conversation,
          {
            role: "user",
            content: judgeUser(input.condition),
          } satisfies ModelMessage,
        ],
        model: language,
        schema: Verdict,
        providerOptions: structuredOutput && ProviderTransform.providerOptions(resolved, structuredOutput),
      } satisfies Parameters<typeof generateObject>[0]

      if (isOpenaiOauth) {
        return yield* Effect.promise(async () => {
          const result = streamObject({
            ...params,
            providerOptions: ProviderTransform.providerOptions(resolved, {
              instructions: JUDGE_SYSTEM,
              store: false,
              ...structuredOutput,
            }),
            onError: () => {},
          })
          for await (const part of result.fullStream) {
            if (part.type === "error") throw part.error
          }
          return Verdict.parse(await result.object)
        })
      }

      return yield* Effect.promise(() => generateObject(params).then((r) => Verdict.parse(r.object)))
    })

    return Service.of({ set, get, clear, bumpReact, check, evaluate })
  }),
)

export const defaultLayer = layer.pipe(
  Layer.provide(Provider.defaultLayer),
  Layer.provide(Auth.defaultLayer),
  Layer.provide(Config.defaultLayer),
  Layer.provide(Bus.layer),
)

export * as Goal from "./goal"
