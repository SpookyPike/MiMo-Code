import { describe, test, expect } from "bun:test"
import { NodeFileSystem } from "@effect/platform-node"
import { Effect, FileSystem, Layer, ManagedRuntime } from "effect"
import { createHash } from "node:crypto"
import { Truncate } from "../../src/tool"
import { Identifier } from "../../src/id/id"
import { Process } from "../../src/util"
import { Filesystem } from "../../src/util"
import path from "path"
import { testEffect } from "../lib/effect"
import { writeFileStringScoped } from "../lib/filesystem"

const FIXTURES_DIR = path.join(import.meta.dir, "fixtures")
const ROOT = path.resolve(import.meta.dir, "..", "..")

const it = testEffect(Layer.mergeAll(Truncate.defaultLayer, NodeFileSystem.layer))

/**
 * Top-level argument texts of every call of `needle` in `source`. Tracks string
 * literals and bracket depth so a comma inside an object or a template cannot
 * split an argument.
 */
function callArguments(source: string, needle: string): string[][] {
  const calls: string[][] = []
  for (let at = source.indexOf(needle); at >= 0; at = source.indexOf(needle, at + needle.length)) {
    let depth = 0
    let quote: string | undefined
    let start = at + needle.length
    const args: string[] = []
    for (let i = start; i < source.length; i++) {
      const ch = source[i]!
      if (quote) {
        if (ch === "\\") i++
        else if (ch === quote) quote = undefined
        continue
      }
      if (ch === '"' || ch === "'" || ch === "`") {
        quote = ch
        continue
      }
      if (ch === "(" || ch === "[" || ch === "{") depth++
      else if (ch === ")" || ch === "]" || ch === "}") {
        if (depth === 0) {
          args.push(source.slice(start, i))
          break
        }
        depth--
      } else if (ch === "," && depth === 0) {
        args.push(source.slice(start, i))
        start = i + 1
      }
    }
    if (args.length > 0) calls.push(args)
  }
  return calls
}


describe("Truncate", () => {
  describe("output", () => {
    it.live("truncates large json file by bytes", () =>
      Effect.gen(function* () {
        const svc = yield* Truncate.Service
        const content = yield* Effect.promise(() => Filesystem.readText(path.join(FIXTURES_DIR, "models-api.json")))
        const result = yield* svc.output(content)

        expect(result.truncated).toBe(true)
        expect(result.content).toContain("truncated...")
        if (result.truncated) expect(result.outputPath).toBeDefined()
      }),
    )

    it.live("returns content unchanged when under limits", () =>
      Effect.gen(function* () {
        const svc = yield* Truncate.Service
        const content = "line1\nline2\nline3"
        const result = yield* svc.output(content)

        expect(result.truncated).toBe(false)
        expect(result.content).toBe(content)
      }),
    )

    it.live("truncates by line count", () =>
      Effect.gen(function* () {
        const svc = yield* Truncate.Service
        const lines = Array.from({ length: 100 }, (_, i) => `line${i}`).join("\n")
        const result = yield* svc.output(lines, { maxLines: 10 })

        expect(result.truncated).toBe(true)
        expect(result.content).toContain("...90 lines truncated...")
      }),
    )

    it.live("truncates by byte count", () =>
      Effect.gen(function* () {
        const svc = yield* Truncate.Service
        const content = "a".repeat(1000)
        const result = yield* svc.output(content, { maxBytes: 100 })

        expect(result.truncated).toBe(true)
        expect(result.content).toContain("truncated...")
      }),
    )

    it.live("truncates from head by default", () =>
      Effect.gen(function* () {
        const svc = yield* Truncate.Service
        const lines = Array.from({ length: 10 }, (_, i) => `line${i}`).join("\n")
        const result = yield* svc.output(lines, { maxLines: 3 })

        expect(result.truncated).toBe(true)
        expect(result.content).toContain("line0")
        expect(result.content).toContain("line1")
        expect(result.content).toContain("line2")
        expect(result.content).not.toContain("line9")
      }),
    )

    it.live("truncates from tail when direction is tail", () =>
      Effect.gen(function* () {
        const svc = yield* Truncate.Service
        const lines = Array.from({ length: 10 }, (_, i) => `line${i}`).join("\n")
        const result = yield* svc.output(lines, { maxLines: 3, direction: "tail" })

        expect(result.truncated).toBe(true)
        expect(result.content).toContain("line7")
        expect(result.content).toContain("line8")
        expect(result.content).toContain("line9")
        expect(result.content).not.toContain("line0")
      }),
    )

    test("uses default MAX_LINES and MAX_BYTES", () => {
      expect(Truncate.MAX_LINES).toBe(2000)
      expect(Truncate.MAX_BYTES).toBe(50 * 1024)
    })

    it.live("large single-line file truncates with byte message", () =>
      Effect.gen(function* () {
        const svc = yield* Truncate.Service
        const content = yield* Effect.promise(() => Filesystem.readText(path.join(FIXTURES_DIR, "models-api.json")))
        const result = yield* svc.output(content)

        expect(result.truncated).toBe(true)
        expect(result.content).toContain("bytes truncated...")
        expect(Buffer.byteLength(content, "utf-8")).toBeGreaterThan(Truncate.MAX_BYTES)
      }),
    )

    it.live("writes full output to file when truncated", () =>
      Effect.gen(function* () {
        const svc = yield* Truncate.Service
        const lines = Array.from({ length: 100 }, (_, i) => `line${i}`).join("\n")
        const result = yield* svc.output(lines, { maxLines: 10 })

        expect(result.truncated).toBe(true)
        expect(result.content).toContain("The tool call succeeded but the output was truncated")
        expect(result.content).toContain("`read`")
        expect(result.content).toContain("`history`")
        if (!result.truncated) throw new Error("expected truncated")
        expect(result.outputPath).toBeDefined()
        expect(result.outputPath).toContain("tool_")

        const written = yield* Effect.promise(() => Filesystem.readText(result.outputPath!))
        expect(written).toBe(lines)
      }),
    )

    it.live("labels truncated error output as failed", () =>
      Effect.gen(function* () {
        const svc = yield* Truncate.Service
        const content = Array.from({ length: 100 }, (_, i) => `error line ${i}`).join("\n")
        const result = yield* svc.output(content, { maxLines: 10, outcome: "error" })

        expect(result.truncated).toBe(true)
        expect(result.content).toContain("The tool call failed but the output was truncated")
        expect(result.content).not.toContain("The tool call succeeded")
      }),
    )

    it.live("hint points at a bounded read, never at spawning an actor", () =>
      Effect.gen(function* () {
        const svc = yield* Truncate.Service
        const lines = Array.from({ length: 100 }, (_, i) => `line${i}`).join("\n")
        // An actor-capable agent gets the same hint: recovery is one bounded read,
        // not a fresh isolated context.
        const agent = { permission: [{ permission: "actor", pattern: "*", action: "allow" as const }] }
        const result = yield* svc.output(lines, { maxLines: 10 }, agent as any)

        expect(result.truncated).toBe(true)
        expect(result.content).toContain("`read`")
        // `read` pages by line, so a single-line original needs a pattern search.
        expect(result.content).toContain("`grep`")
        expect(result.content).toContain("`history`")
        expect(result.content).toContain("Full output saved to: ")
        expect(result.content).not.toContain("actor tool")
        expect(result.content).not.toContain("delegate")
      }),
    )

    it.live("does not write file when not truncated", () =>
      Effect.gen(function* () {
        const svc = yield* Truncate.Service
        const content = "short content"
        const result = yield* svc.output(content)

        expect(result.truncated).toBe(false)
        if (result.truncated) throw new Error("expected not truncated")
        expect("outputPath" in result).toBe(false)
      }),
    )

    test("loads truncate effect in a fresh process", async () => {
      const out = await Process.run([process.execPath, "run", path.join(ROOT, "src", "tool", "truncate.ts")], {
        cwd: ROOT,
      })

      expect(out.code).toBe(0)
    }, 20000)

    it.live("head+tail with errors in tail shows head and tail sections", () =>
      Effect.gen(function* () {
        const svc = yield* Truncate.Service
        // Build a large output: many normal lines + error lines at the end
        const normalLines = Array.from({ length: 100 }, (_, i) => `normal line ${i}`)
        const errorLines = ["Error: something went wrong", "exit code 1"]
        const allLines = [...normalLines, ...errorLines]
        const text = allLines.join("\n")

        const result = yield* svc.output(text, { maxLines: 10, direction: "head+tail" })

        expect(result.truncated).toBe(true)
        // Should contain head content
        expect(result.content).toContain("normal line 0")
        // Should contain tail error content
        expect(result.content).toContain("Error: something went wrong")
        expect(result.content).toContain("exit code 1")
        // Should contain omission marker
        expect(result.content).toContain("lines omitted — showing head and tail")
      }),
    )

    it.live("head+tail without errors in tail degrades to head mode", () =>
      Effect.gen(function* () {
        const svc = yield* Truncate.Service
        // Build output with no error keywords at the end
        const lines = Array.from({ length: 100 }, (_, i) => `normal line ${i}`)
        const text = lines.join("\n")

        const result = yield* svc.output(text, { maxLines: 10, direction: "head+tail" })

        expect(result.truncated).toBe(true)
        // Should behave like head: contains first lines
        expect(result.content).toContain("normal line 0")
        // Should NOT contain head+tail omission marker (degraded to head)
        expect(result.content).not.toContain("lines omitted — showing head and tail")
        // Should contain normal truncation marker
        expect(result.content).toContain("truncated...")
      }),
    )

    it.live("pressureCaps halves maxLines before size check", () =>
      Effect.gen(function* () {
        const svc = yield* Truncate.Service
        // With maxLines=20 and pressureCaps=true, effective limit becomes 10
        const lines = Array.from({ length: 15 }, (_, i) => `line${i}`).join("\n")

        // Without pressureCaps: 15 lines fits within maxLines=20, so not truncated
        const resultNoPressure = yield* svc.output(lines, { maxLines: 20 })
        expect(resultNoPressure.truncated).toBe(false)

        // With pressureCaps: effective maxLines=10, so 15 lines gets truncated
        const resultWithPressure = yield* svc.output(lines, { maxLines: 20, pressureCaps: true })
        expect(resultWithPressure.truncated).toBe(true)
      }),
    )
  })

  describe("cleanup", () => {
    const DAY_MS = 24 * 60 * 60 * 1000

    it.live("deletes files older than 7 days and preserves recent files", () =>
      Effect.gen(function* () {
        const svc = yield* Truncate.Service
        const fs = yield* FileSystem.FileSystem

        yield* fs.makeDirectory(Truncate.DIR, { recursive: true })

        const v1Name = (ts: number) => {
          const hex = ((BigInt(ts) * 0x1000n + 1n) & 0xffffffffffffn).toString(16).padStart(12, "0")
          return `tool_${hex}${"0".repeat(14)}`
        }
        const old = path.join(Truncate.DIR, Identifier.create("tool", "ascending", Date.now() - 10 * DAY_MS))
        const recent = path.join(Truncate.DIR, Identifier.create("tool", "ascending", Date.now() - 3 * DAY_MS))
        const oldV1 = path.join(Truncate.DIR, v1Name(Date.now() - 10 * DAY_MS))
        const recentV1 = path.join(Truncate.DIR, v1Name(Date.now() - 3 * DAY_MS))

        yield* writeFileStringScoped(old, "old content")
        yield* writeFileStringScoped(recent, "recent content")
        yield* writeFileStringScoped(oldV1, "old v1")
        yield* writeFileStringScoped(recentV1, "recent v1")
        yield* svc.cleanup()

        expect(yield* fs.exists(old)).toBe(false)
        expect(yield* fs.exists(recent)).toBe(true)
        expect(yield* fs.exists(oldV1)).toBe(false)
        expect(yield* fs.exists(recentV1)).toBe(true)
      }),
    )

    it.live("pinned originals survive cleanup and a restart", () =>
      Effect.gen(function* () {
        const svc = yield* Truncate.Service
        const fs = yield* FileSystem.FileSystem
        yield* fs.makeDirectory(Truncate.DIR, { recursive: true })

        const old = path.join(Truncate.DIR, Identifier.create("tool", "ascending", Date.now() - 10 * DAY_MS))
        const expired = path.join(Truncate.DIR, Identifier.create("tool", "ascending", Date.now() - 11 * DAY_MS))
        yield* writeFileStringScoped(old, "retained evidence")
        yield* writeFileStringScoped(expired, "expired spool")

        const sealed = yield* svc.seal(old, { tool: "bash", sessionID: "ses_example" })
        expect(sealed?.sha256).toBe(createHash("sha256").update("retained evidence").digest("hex"))
        yield* svc.pin(old, "session:ses_example message:msg_example")
        yield* svc.cleanup()

        // The pin, not the timestamp, decides: an unpinned file of the same age
        // is evicted, the referenced original is kept.
        expect(yield* fs.exists(old)).toBe(true)
        expect(yield* fs.exists(expired)).toBe(false)

        // A session delete releases the pin, so the ordinary spool window takes
        // over again instead of the original living forever.
        expect(yield* svc.releaseSession("ses_example")).toBe(1)
        expect((yield* svc.original(old))?.pinned).toBe(false)
        expect(yield* svc.releaseSession("ses_other")).toBe(0)
        yield* svc.cleanup()
        expect(yield* fs.exists(old)).toBe(false)
        // Re-create and re-pin for the restart half of this test.
        yield* writeFileStringScoped(old, "retained evidence")
        yield* svc.seal(old, { tool: "bash", sessionID: "ses_example" })
        yield* svc.pin(old, "session:ses_example message:msg_example")
        expect((yield* svc.original(old))?.pinned).toBe(true)

        // A fresh service instance reads the pin back from disk (restart), so
        // cleanup cannot resurrect an eviction the process never remembered.
        const runtime = ManagedRuntime.make(Truncate.defaultLayer)
        try {
          const kept = yield* Effect.promise(() =>
            runtime.runPromise(
              Effect.gen(function* () {
                const fresh = yield* Truncate.Service
                const record = yield* fresh.original(old)
                yield* fresh.cleanup()
                return record
              }),
            ),
          )
          expect(kept?.pinned).toBe(true)
          expect(kept?.ref).toContain("ses_example")
          expect(yield* fs.exists(old)).toBe(true)

          // Exact rehydration of a byte range, verified against the hash.
          const range = yield* svc.read(old, { offset: 9, limit: 8 })
          expect(range?.text).toBe("evidence")
          expect(yield* svc.verify(old)).toBe(true)
        } finally {
          yield* Effect.promise(() => runtime.dispose())
        }
      }),
    )
  })

  describe("originals", () => {
    it.live("reports pinned bytes and never evicts them early", () =>
      Effect.gen(function* () {
        const svc = yield* Truncate.Service
        const fs = yield* FileSystem.FileSystem
        yield* fs.makeDirectory(Truncate.DIR, { recursive: true })
        const file = path.join(Truncate.DIR, Identifier.create("tool", "ascending", Date.now() - 30 * 86400_000))
        yield* writeFileStringScoped(file, "pinned evidence")
        yield* svc.seal(file, { tool: "bash", sessionID: "ses_warn" })
        yield* svc.pin(file, "session:ses_warn")

        // The threshold's input is reported so growth is visible...
        const used = yield* svc.usage()
        expect(used.pinned).toBeGreaterThanOrEqual(1)
        expect(used.pinnedBytes).toBeGreaterThan(0)

        // ...and nothing evicts pinned evidence: reproducibility needs the
        // original to survive until its session is deleted or exported.
        yield* svc.cleanup()
        expect(yield* fs.exists(file)).toBe(true)
        expect((yield* svc.original(file))?.pinned).toBe(true)
      }),
    )

    it.live("records the owner so a session delete can release the pin", () =>
      Effect.gen(function* () {
        const svc = yield* Truncate.Service
        const text = Array.from({ length: 5000 }, (_, i) => `line-${i}`).join("\n")
        const result = yield* svc.output(text, {
          maxLines: 100,
          sessionID: "ses_owned",
          messageID: "msg_owned",
        })
        if (!result.truncated) throw new Error("expected truncated")

        const record = yield* svc.original(result.outputPath!)
        expect(record?.sessionID).toBe("ses_owned")
        expect(record?.messageID).toBe("msg_owned")
        expect(record?.ref).toBe("session:ses_owned message:msg_owned")
        expect(yield* svc.releaseSession("ses_owned")).toBe(1)
        expect((yield* svc.original(result.outputPath!))?.pinned).toBe(false)
      }),
    )

    it.live("every Truncate.output call site passes the owning session", () =>
      Effect.gen(function* () {
        // A pin without an owner can never be released by a session delete, and
        // the omission is invisible at runtime — it just silently outlives its
        // session. This checks the call itself: the SECOND ARGUMENT must be an
        // object literal carrying `sessionID`, so a comment mentioning the word,
        // a variable argument, or a new file cannot pass by accident.
        const fs = yield* FileSystem.FileSystem
        const root = path.resolve(import.meta.dir, "..", "..", "src")
        const files = (yield* fs.readDirectory(root, { recursive: true })).filter((name) => name.endsWith(".ts"))
        expect(files.length).toBeGreaterThan(50)

        const failures: string[] = []
        let sites = 0
        for (const name of files) {
          const source = yield* fs.readFileString(path.join(root, name))
          for (const args of callArguments(source, "truncate.output(")) {
            sites += 1
            const second = args[1]
            if (!second || !/^\s*\{/.test(second) || !/\bsessionID\s*:/.test(second)) {
              failures.push(`${name}: ${second?.trim().slice(0, 80) ?? "(no second argument)"}`)
            }
          }
        }
        // Zero sites would make this guard vacuous.
        expect(sites).toBeGreaterThanOrEqual(3)
        expect(failures).toEqual([])
      }),
    )

    it.live("keeps one immutable original per truncated result with an exact hash", () =>
      Effect.gen(function* () {
        const svc = yield* Truncate.Service
        const text = Array.from({ length: 5000 }, (_, i) => `line-${i}`).join("\n")
        const result = yield* svc.output(text, { maxLines: 100 })
        if (!result.truncated) throw new Error("expected truncated")

        const record = yield* svc.original(result.outputPath!)
        expect(record?.bytes).toBe(Buffer.byteLength(text, "utf-8"))
        expect(record?.sha256).toBe(createHash("sha256").update(text).digest("hex"))
        // A successful result is retained evidence, not a 7-day temporary.
        expect(record?.pinned).toBe(true)
        expect(yield* svc.verify(result.outputPath!)).toBe(true)

        const head = yield* svc.read(result.outputPath!, { offset: 0, limit: 9 })
        expect(head?.text).toBe("line-0\nli")
        const whole = yield* svc.read(result.outputPath!)
        expect(whole?.text).toBe(text)

        // A second truncation never overwrites the first original.
        const again = yield* svc.output(text, { maxLines: 100 })
        if (!again.truncated) throw new Error("expected truncated")
        expect(again.outputPath).not.toBe(result.outputPath)
        expect(yield* svc.original(again.outputPath!)).toBeDefined()
        expect((yield* svc.read(result.outputPath!))?.text).toBe(text)
      }),
    )

    it.live("retains a non-UTF-8 original byte for byte", () =>
      Effect.gen(function* () {
        const svc = yield* Truncate.Service
        const fs = yield* FileSystem.FileSystem
        // 0xff/0xfe are never valid UTF-8 lead bytes: a text round-trip would
        // replace them, so the original has to be the raw bytes.
        const raw = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("字🙂".repeat(50)), Buffer.from([0x80])])
        const file = yield* svc.write(raw, { tool: "bash" })

        const record = yield* svc.original(file)
        expect(record?.bytes).toBe(raw.length)
        expect(record?.sha256).toBe(createHash("sha256").update(raw).digest("hex"))
        expect(yield* svc.verify(file)).toBe(true)
        expect(Buffer.from(yield* fs.readFile(file)).equals(raw)).toBe(true)
      }),
    )

    it.live("keeps multi-byte characters whole in a preview", () =>
      Effect.gen(function* () {
        const svc = yield* Truncate.Service
        const text = "🙂字".repeat(4000)
        const result = yield* svc.output(text, { maxBytes: 400 })

        expect(result.truncated).toBe(true)
        expect(result.content).not.toContain("\uFFFD")
        expect(result.content).toContain("🙂")
      }),
    )

    it.live("falls back to the preview when the spool is unavailable", () =>
      Effect.gen(function* () {
        const svc = yield* Truncate.Service
        const fs = yield* FileSystem.FileSystem
        // A regular file where the spool directory belongs: every write fails.
        yield* fs.remove(Truncate.DIR, { recursive: true }).pipe(Effect.ignore)
        yield* fs.writeFileString(Truncate.DIR, "not a directory").pipe(Effect.orDie)
        try {
          const result = yield* svc.output(Array.from({ length: 400 }, (_, i) => `line-${i}`).join("\n"), {
            maxLines: 20,
          })
          expect(result.truncated).toBe(true)
          expect("outputPath" in result).toBe(false)
          expect(result.content).toContain("could not be retained")
          // The informative first preview survives the storage failure.
          expect(result.content).toContain("line-0")
        } finally {
          yield* fs.remove(Truncate.DIR, { recursive: true }).pipe(Effect.ignore)
        }
      }),
    )
  })
})
