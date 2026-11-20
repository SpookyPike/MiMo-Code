import fs from "node:fs/promises"
import path from "node:path"
import { tmpdir } from "node:os"
import { Filesystem } from "../../src/util"

function assert(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Error(reason)
}

async function main() {
  if (process.platform === "win32") return
  const failures: string[] = []
  const directory = await fs.mkdtemp(path.join(tmpdir(), "embedding-ab-verifier-"))
  try {
    const file = path.join(directory, "private-output.txt")
    let enqueue: ((value: Uint8Array) => void) | undefined
    let close: (() => void) | undefined
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        enqueue = (value) => controller.enqueue(value)
        close = () => controller.close()
      },
    })
    const writing = Filesystem.writeStream(file, stream, 0o600)
    let mode = 0
    try {
      let exists = false
      for (let i = 0; i < 200; i++) {
        try {
          const info = await fs.stat(file)
          mode = info.mode & 0o777
          exists = true
          break
        } catch {
          await Bun.sleep(2)
        }
      }
      enqueue?.(new TextEncoder().encode("private"))
      close?.()
      await writing
      if (!exists || mode !== 0o600) failures.push("new stream file did not start with requested mode")
      if (await fs.readFile(file, "utf8") !== "private") failures.push("stream content did not complete")
    } finally {
      try { enqueue?.(new TextEncoder().encode("private")); close?.() } catch {}
      await writing.catch(() => {})
    }

  } finally {
    await fs.rm(directory, { recursive: true, force: true })
  }
  assert(failures.length === 0, failures.join("; "))
}

main().then(
  () => process.stdout.write("PASS filesystem-mode acceptance\n", () => process.exit(0)),
  (error) => process.stderr.write(`FAIL filesystem-mode acceptance: ${error instanceof Error ? error.message : "unknown assertion"}\n`, () => process.exit(1)),
)
