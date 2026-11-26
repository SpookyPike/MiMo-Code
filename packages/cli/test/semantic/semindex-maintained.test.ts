import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, rm, stat, symlink, unlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

const root = await mkdtemp(join(tmpdir(), "semindex-maintained-"))
const script = new URL("../../script/semindex.py", import.meta.url).pathname
const queryHelper = new URL("../../script/semindex-semantic.py", import.meta.url).pathname
const home = join(root, "index")
const memory = join(root, "memory")
let server: ReturnType<typeof Bun.serve>
let delayEmbeddings = false
let residentDigest = "fixture-digest"
let embeddingCalls = 0

beforeAll(async () => {
  await Bun.$`mkdir -p ${memory}`
  server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      if (url.pathname === "/api/tags") return Response.json({ models: [
        { name: "test/model:latest", digest: residentDigest },
        { name: "test/model:alternate", digest: "different-tag-digest" },
      ] })
      if (url.pathname !== "/api/embed") return new Response("missing", { status: 404 })
      embeddingCalls += 1
      if (delayEmbeddings) await new Promise((resolve) => setTimeout(resolve, 400))
      const body = await request.json() as { input?: string[] }
      const embeddings = (body.input ?? []).map((input) => {
        const vector = Array(768).fill(0)
        vector[Array.from(input).reduce((sum, char) => sum + char.charCodeAt(0), 0) % 768] = 1
        return vector
      })
      return Response.json({ embeddings })
    },
  })
})

afterAll(async () => {
  server.stop(true)
  await Bun.$`chmod -R u+w ${root}`
  await rm(root, { recursive: true, force: true })
})

async function invoke(command: "build" | "update", corpus = "memory", indexRoot = home, dbPath = join(root, "history.db")) {
  const child = await invokeRaw(command, indexRoot, dbPath, corpus)
  if (child.code !== 0) throw new Error(`semindex ${command} failed: ${child.stderr}`)
  return child.stdout
}

async function invokeRaw(command: "build" | "update", indexRoot = home, dbPath = join(root, "history.db"), corpus = "memory") {
  const process = Bun.spawn(["python3", script, command, corpus], {
    env: {
      ...globalThis.process.env,
      SEMINDEX_HOME: indexRoot,
      SEMINDEX_MEMORY_DIR: memory,
      SEMINDEX_DB: dbPath,
      SEMINDEX_OLLAMA: `http://127.0.0.1:${server.port}`,
      SEMINDEX_MODEL: "test/model",
      // Split the bodies out of the metadata: the fixture has no installed helper to
      // stay compatible with, and the default layout is the split one.
      MIMOCODE_SEMINDEX_HELPER: "",
    },
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, exitCode] = await Promise.all([new Response(process.stdout).text(), new Response(process.stderr).text(), process.exited])
  return { stdout, stderr, code: exitCode }
}

async function generation(corpus = "memory") {
  return (await readFile(join(home, `${corpus}.current`), "utf8")).trim()
}

async function bodiesOf(directory: string, corpus: string) {
  const table = join(directory, `${corpus}.text.npy`)
  if (!(await Bun.file(table).exists())) return null
  const header = new Uint8Array(await readFile(table))
  const headerLength = header[8] | (header[9] << 8)
  const start = 10 + headerLength
  const view = new DataView(header.buffer, header.byteOffset + start)
  const count = (header.length - start) / 8
  const offsets = Array.from({ length: count }, (_, index) => Number(view.getBigInt64(index * 8, true)))
  const blob = await readFile(join(directory, `${corpus}.text`))
  return (index: number) => blob.subarray(offsets[index], offsets[index + 1]).toString("utf8")
}

async function metadata(id: string, corpus = "memory") {
  const directory = join(home, "generations", corpus, id)
  const rows = JSON.parse(await readFile(join(directory, `${corpus}.json`), "utf8")) as Array<{
    text?: string
    source: string
    session_id?: string
    message_id?: string
    kind?: string
    time?: number
  }>
  const body = await bodiesOf(directory, corpus)
  return body === null ? (rows as Array<typeof rows[0] & { text: string }>) : rows.map((row, index) => ({ ...row, text: body(index) }))
}

async function expectPrivateGeneration(id: string, corpus = "memory", indexRoot = home) {
  const directory = join(indexRoot, "generations", corpus, id)
  expect((await stat(directory)).mode & 0o777).toBe(0o500)
  for (const name of [`${corpus}.npy`, `${corpus}.json`, `${corpus}.manifest.json`]) {
    expect((await stat(join(directory, name))).mode & 0o777).toBe(0o400)
  }
}

async function semanticLookup(source: string) {
  const child = Bun.spawn(["python3", queryHelper], {
    env: {
      ...globalThis.process.env,
      SEMINDEX_HOME: home,
      SEMINDEX_OLLAMA: `http://127.0.0.1:${server.port}`,
      SEMINDEX_MODEL: "test/model",
    },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  })
  child.stdin.write(JSON.stringify({ corpus: "memory", query: "synthetic query", allowed: [source], limit: 1 }))
  child.stdin.end()
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  if (code !== 0) throw new Error(`semantic helper failed: ${stderr}`)
  return JSON.parse(stdout) as Array<{ source: string }>
}

test("maintained writer publishes incremental, empty, and deleted-source generations", async () => {
  const source = join(memory, "note.md")
  await mkdir(home, { recursive: true })
  await writeFile(join(home, "memory.writer.lock"), "stale lock from a dead writer")
  const original = "# Original\n\n" + "Original note content remains long enough to form one indexed chunk. ".repeat(4)
  await writeFile(source, original)
  await invoke("build")
  const built = await generation()
  await expectPrivateGeneration(built)
  expect(await metadata(built)).toHaveLength(1)
  const published = JSON.parse(await readFile(join(home, "generations", "memory", built, "memory.json"), "utf8"))
  expect(published[0]?.text).toBeUndefined()
  expect((await metadata(built))[0]?.text).toContain("Original note")
  expect((await semanticLookup(source))[0]?.source).toBe(source)

  residentDigest = "changed-model-digest"
  await writeFile(source, "# Unpublished model change\n\n" + "This content must wait for a consistent embedding model before publication. ".repeat(4))
  const beforeModelChange = await generation()
  expect((await invokeRaw("update")).code).not.toBe(0)
  expect(await generation()).toBe(beforeModelChange)
  residentDigest = "fixture-digest"

  await writeFile(source, "# Revised\n\n" + "Revised note content is distinct and long enough to form a replacement indexed chunk. ".repeat(4))
  await invoke("update")
  const revised = await generation()
  await expectPrivateGeneration(revised)
  expect(revised).not.toBe(built)
  expect((await metadata(revised))[0]?.text).toContain("Revised")

  await writeFile(source, "short")
  await invoke("update")
  const empty = await generation()
  expect(await metadata(empty)).toHaveLength(0)

  await writeFile(source, original)
  await invoke("update")
  expect(await metadata(await generation())).toHaveLength(1)
  await Bun.$`rm ${source}`
  await invoke("update")
  const deleted = await generation()
  expect(await metadata(deleted)).toHaveLength(0)
  await writeFile(source, original)
  await invoke("update")
  expect(await metadata(await generation())).toHaveLength(1)

  await unlink(source)
  await symlink(join(root, "missing-target.md"), source)
  const beforeReadFailure = await generation()
  expect((await invokeRaw("update")).code).not.toBe(0)
  expect(await generation()).toBe(beforeReadFailure)
  await unlink(source)
  await invoke("update")
  expect(await metadata(await generation())).toHaveLength(0)
})

test("a source the scan did not reach survives while its file exists", async () => {
  const present = join(root, "scan-gap.md")
  await writeFile(present, "present")
  const probe = Bun.spawn(["python3", "-c", `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("semindex", sys.argv[1])
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
present, missing = sys.argv[2], sys.argv[3]
print(json.dumps([
    module.source_vanished(present, {}),
    module.source_vanished(present, None),
    module.source_vanished(present, {present: "sig"}),
    module.source_vanished(present, {present: module.SHADOWED}),
    module.source_vanished(missing, {}),
]))
`, script, present, join(root, "never-existed.md")], { stdout: "pipe", stderr: "pipe" })
  const [stdout, stderr, code] = await Promise.all([new Response(probe.stdout).text(), new Response(probe.stderr).text(), probe.exited])
  if (code !== 0) throw new Error(`probe failed: ${stderr}`)
  // A directory walk that returns fewer paths is not a deletion: only a source
  // that is missing from BOTH the scan and the disk may lose its chunks.
  expect(JSON.parse(stdout)).toEqual([false, false, false, true, true])
})

test("writer lock rejects a concurrent update without changing the published snapshot", async () => {
  const source = join(memory, "concurrent.md")
  await writeFile(source, "# Concurrent\n\n" + "Concurrent content is long enough to make an indexed synthetic chunk. ".repeat(4))
  await invoke("update")
  const before = await generation()
  await writeFile(source, "# Changed\n\n" + "Changed content is a newly indexed synthetic chunk. ".repeat(5))
  const env = {
    ...globalThis.process.env,
    SEMINDEX_HOME: home,
    SEMINDEX_MEMORY_DIR: memory,
    SEMINDEX_OLLAMA: `http://127.0.0.1:${server.port}`,
    SEMINDEX_MODEL: "test/model",
  }
  delayEmbeddings = true
  const first = Bun.spawn(["python3", script, "update", "memory"], { env, stdout: "pipe", stderr: "pipe" })
  const second = Bun.spawn(["python3", script, "update", "memory"], { env, stdout: "pipe", stderr: "pipe" })
  const attest = Bun.spawn(["python3", queryHelper, "--attest", "memory"], { env, stdout: "ignore", stderr: "ignore" })
  const concurrentRead = semanticLookup(source)
  const results = await Promise.all([first, second].map(async (child) => ({
    stdout: await new Response(child.stdout).text(),
    stderr: await new Response(child.stderr).text(),
    code: await child.exited,
  })))
  delayEmbeddings = false
  expect(await attest.exited).not.toBe(0)
  expect((await concurrentRead)[0]?.source).toBe(source)
  expect(results.filter((result) => result.code === 0)).toHaveLength(1)
  expect(results.filter((result) => result.code !== 0)).toHaveLength(1)
  expect(await generation()).not.toBe(before)
  expect(await metadata(await generation())).toHaveLength(1)
})

test("legacy indexes require explicit attestation before incremental update", async () => {
  const legacyHome = join(root, "legacy-index")
  const setup = String.raw`import numpy as np,sys; from pathlib import Path; p=Path(sys.argv[1]); p.mkdir(parents=True); np.save(p/'memory.npy',np.empty((0,768),dtype=np.float32)); (p/'memory.json').write_text('[]')`
  const setupResult = Bun.spawnSync({ cmd: ["python3", "-c", setup, legacyHome], stdout: "pipe", stderr: "pipe" })
  expect(setupResult.exitCode).toBe(0)
  const result = await invokeRaw("update", legacyHome)
  expect(result.code).not.toBe(0)
  expect(await Bun.file(join(legacyHome, "memory.current")).exists()).toBe(false)

  const emptyHome = join(root, "empty-index")
  const empty = await invokeRaw("update", emptyHome)
  expect(empty.code).not.toBe(0)
  expect(empty.stderr).toContain("run the explicit build command first")
})

test("post-pointer fsync failure keeps the published attestation generation", async () => {
  const fixtureRoot = join(root, "fault-attestation")
  const setup = String.raw`
import hashlib,json,sys
import numpy as np
from pathlib import Path
r=Path(sys.argv[1]); r.mkdir(parents=True)
text='synthetic attestation text'; title='Synthetic'; framed=f'title: {title} | text: {text}'
v=np.zeros((1,768),dtype=np.float32); v[0,sum(map(ord,framed))%768]=1
np.save(r/'memory.npy',v)
(r/'memory.json').write_text(json.dumps([{'source':'/tmp/example','text':text,'sig':hashlib.sha1(text.encode()).hexdigest()[:12],'title':title}]))
(r/'memory.manifest.json').write_text(json.dumps({'corpus':'memory','model':'test/model','chunks':1,'files':{}}))
`
  const setupResult = Bun.spawnSync({ cmd: ["python3", "-c", setup, fixtureRoot], stdout: "pipe", stderr: "pipe" })
  expect(setupResult.exitCode).toBe(0)
  const fault = String.raw`
import importlib.util,sys
from pathlib import Path
source,root=sys.argv[1],Path(sys.argv[2])
spec=importlib.util.spec_from_file_location('semantic_helper',source); module=importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
original=module.fsync_path
def injected(path,directory=False):
    if directory and Path(path)==root and (root/'memory.current').exists(): raise OSError('injected parent fsync failure')
    return original(path,directory)
module.fsync_path=injected
try: module.attest_unlocked('memory',root)
except OSError as error: print('injected exception:',error)
else: raise AssertionError('fault was not injected')
generation=(root/'memory.current').read_text().strip()
published=root/'generations'/'memory'/generation
assert (published/'memory.npy').is_file() and (published/'memory.json').is_file() and (published/'memory.manifest.json').is_file()
`
  const child = Bun.spawn(["python3", "-c", fault, queryHelper, fixtureRoot], {
    env: { ...globalThis.process.env, SEMINDEX_OLLAMA: `http://127.0.0.1:${server.port}`, SEMINDEX_MODEL: "test/model" },
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  if (exitCode !== 0) throw new Error(`${stdout}\n${stderr}`)
  expect(exitCode).toBe(0)
})

test("first generation syncs every new parent directory before publishing its pointer", async () => {
  const maintainedRoot = join(root, "durable-maintained")
  await mkdir(maintainedRoot, { recursive: true })
  const maintained = String.raw`
import importlib.util,os,sys
from pathlib import Path
import numpy as np
source,root=sys.argv[1],Path(sys.argv[2])
spec=importlib.util.spec_from_file_location('maintained',source); module=importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
events=[]; original_fsync=module.fsync_path; original_replace=module.os.replace
def record_fsync(path,directory=False):
    original_fsync(path,directory)
    if directory: events.append(('fsync',str(Path(path))))
def record_replace(source,destination):
    events.append(('replace',str(destination)))
    original_replace(source,destination)
module.fsync_path=record_fsync; module.os.replace=record_replace
vectors=np.zeros((1,768),dtype=np.float32); vectors[0,0]=1
module.save('memory',vectors,[{'source':'/tmp/example','sig':'synthetic','text':'synthetic'}],{'model_digest':'fixture-digest','resident_model_digest':'fixture-digest'})
pointer=str(root/'memory.current'); published=next(i for i,event in enumerate(events) if event==('replace',pointer))
for directory in (root/'generations',root/'generations'/'memory',root):
    assert any(event==('fsync',str(directory)) for event in events[:published]), (directory,events)
`
  const maintainedChild = Bun.spawn(["python3", "-c", maintained, script, maintainedRoot], {
    env: { ...globalThis.process.env, SEMINDEX_HOME: maintainedRoot },
    stdout: "pipe",
    stderr: "pipe",
  })
  const [maintainedOut, maintainedErr, maintainedCode] = await Promise.all([
    new Response(maintainedChild.stdout).text(),
    new Response(maintainedChild.stderr).text(),
    maintainedChild.exited,
  ])
  if (maintainedCode !== 0) throw new Error(`${maintainedOut}\n${maintainedErr}`)

  const attestRoot = join(root, "durable-attestation")
  const setup = String.raw`
import hashlib,json,sys
import numpy as np
from pathlib import Path
r=Path(sys.argv[1]); r.mkdir(parents=True)
text='synthetic attestation text'; title='Synthetic'; framed=f'title: {title} | text: {text}'
v=np.zeros((1,768),dtype=np.float32); v[0,sum(map(ord,framed))%768]=1
np.save(r/'memory.npy',v)
(r/'memory.json').write_text(json.dumps([{'source':'/tmp/example','text':text,'sig':hashlib.sha1(text.encode()).hexdigest()[:12],'title':title}]))
(r/'memory.manifest.json').write_text(json.dumps({'corpus':'memory','model':'test/model','chunks':1,'files':{}}))
`
  const setupChild = Bun.spawnSync({ cmd: ["python3", "-c", setup, attestRoot], stdout: "pipe", stderr: "pipe" })
  expect(setupChild.exitCode).toBe(0)
  const attest = String.raw`
import importlib.util,os,sys
from pathlib import Path
source,root=sys.argv[1],Path(sys.argv[2])
spec=importlib.util.spec_from_file_location('attester',source); module=importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
events=[]; original_fsync=module.fsync_path; original_replace=module.os.replace
def record_fsync(path,directory=False):
    original_fsync(path,directory)
    if directory: events.append(('fsync',str(Path(path))))
def record_replace(source,destination):
    events.append(('replace',str(destination)))
    original_replace(source,destination)
module.fsync_path=record_fsync; module.os.replace=record_replace
module.attest_unlocked('memory',root)
import stat
generation=(root/'memory.current').read_text().strip()
published=root/'generations'/'memory'/generation
assert stat.S_IMODE(published.stat().st_mode)==0o500
for name in ('memory.npy','memory.json','memory.manifest.json'): assert stat.S_IMODE((published/name).stat().st_mode)==0o400
pointer=str(root/'memory.current'); published=next(i for i,event in enumerate(events) if event==('replace',pointer))
for directory in (root/'generations',root/'generations'/'memory',root):
    assert any(event==('fsync',str(directory)) for event in events[:published]), (directory,events)
`
  const attestChild = Bun.spawn(["python3", "-c", attest, queryHelper, attestRoot], {
    env: { ...globalThis.process.env, SEMINDEX_OLLAMA: `http://127.0.0.1:${server.port}`, SEMINDEX_MODEL: "test/model" },
    stdout: "pipe",
    stderr: "pipe",
  })
  const [attestOut, attestErr, attestCode] = await Promise.all([
    new Response(attestChild.stdout).text(),
    new Response(attestChild.stderr).text(),
    attestChild.exited,
  ])
  if (attestCode !== 0) throw new Error(`${attestOut}\n${attestErr}`)
})

test("trajectory refresh reconciles old edits, short sources, and deletion", async () => {
  const dbPath = join(root, "trajectory.db")
  const body = "Original older trajectory evidence. " + "This synthetic historical message contains enough text for one semantic chunk. ".repeat(4)
  const setup = String.raw`import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); c.execute('create table history_fts(part_id text,session_id text,message_id text,kind text,time_created integer,body text)'); c.execute('insert into history_fts values(?,?,?,?,?,?)',('part-test-1','session-test-1','message-test-1','user_text',1,sys.argv[2])); c.commit(); c.close()`
  const created = Bun.spawnSync({ cmd: ["python3", "-c", setup, dbPath, body], stdout: "pipe", stderr: "pipe" })
  expect(created.exitCode).toBe(0)
  await invoke("build", "traj", home, dbPath)
  let current = await generation("traj")
  await expectPrivateGeneration(current, "traj")
  expect(await metadata(current, "traj")).toHaveLength(1)

  const edited = "Edited older trajectory evidence. " + "The historical message changed while its timestamp remained old, so reconciliation must find it. ".repeat(4)
  const update = String.raw`import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); c.execute('update history_fts set body=? where part_id=?',(sys.argv[2],'part-test-1')); c.commit(); c.close()`
  const changed = Bun.spawnSync({ cmd: ["python3", "-c", update, dbPath, edited], stdout: "pipe", stderr: "pipe" })
  expect(changed.exitCode).toBe(0)
  await invoke("update", "traj", home, dbPath)
  current = await generation("traj")
  expect((await metadata(current, "traj"))[0]?.text).toContain("Edited older")

  const beforeMetadataOnly = current
  const embeddingsBeforeMetadataOnly = embeddingCalls
  const metadataUpdate = String.raw`import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); c.execute('update history_fts set session_id=?,message_id=?,time_created=? where part_id=?',('session-test-2','message-test-2',2,'part-test-1')); c.commit(); c.close()`
  const metadataResult = Bun.spawnSync({ cmd: ["python3", "-c", metadataUpdate, dbPath], stdout: "pipe", stderr: "pipe" })
  expect(metadataResult.exitCode).toBe(0)
  await invoke("update", "traj", home, dbPath)
  current = await generation("traj")
  expect(current).not.toBe(beforeMetadataOnly)
  expect(embeddingCalls).toBe(embeddingsBeforeMetadataOnly)
  const refreshed = (await metadata(current, "traj"))[0]
  expect(refreshed?.session_id).toBe("session-test-2")
  expect(refreshed?.message_id).toBe("message-test-2")
  expect(refreshed?.kind).toBe("user_text")
  expect(refreshed?.time).toBe(2)

  const beforeTitleEmbedding = embeddingCalls
  const titleUpdate = String.raw`import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); c.execute('update history_fts set kind=? where part_id=?',('assistant_text','part-test-1')); c.commit(); c.close()`
  const titleChanged = Bun.spawnSync({ cmd: ["python3", "-c", titleUpdate, dbPath], stdout: "pipe", stderr: "pipe" })
  expect(titleChanged.exitCode).toBe(0)
  await invoke("update", "traj", home, dbPath)
  current = await generation("traj")
  expect((await metadata(current, "traj"))[0]?.kind).toBe("assistant_text")
  expect(embeddingCalls).toBe(beforeTitleEmbedding + 1)

  const short = String.raw`import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); c.execute('update history_fts set body=? where part_id=?',('short','part-test-1')); c.commit(); c.close()`
  const shortened = Bun.spawnSync({ cmd: ["python3", "-c", short, dbPath], stdout: "pipe", stderr: "pipe" })
  expect(shortened.exitCode).toBe(0)
  await invoke("update", "traj", home, dbPath)
  expect(await metadata(await generation("traj"), "traj")).toHaveLength(0)

  const deleted = String.raw`import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); c.execute('delete from history_fts where part_id=?',('part-test-1',)); c.commit(); c.close()`
  const removed = Bun.spawnSync({ cmd: ["python3", "-c", deleted, dbPath], stdout: "pipe", stderr: "pipe" })
  expect(removed.exitCode).toBe(0)
  await invoke("update", "traj", home, dbPath)
  expect(await metadata(await generation("traj"), "traj")).toHaveLength(0)
})

async function runAt(indexRoot: string, memoryDir: string, dbPath: string, args: string[]) {
  const child = Bun.spawn(["python3", script, ...args], {
    env: {
      ...globalThis.process.env,
      SEMINDEX_HOME: indexRoot,
      SEMINDEX_MEMORY_DIR: memoryDir,
      SEMINDEX_DB: dbPath,
      SEMINDEX_OLLAMA: `http://127.0.0.1:${server.port}`,
      SEMINDEX_MODEL: "test/model",
    },
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { stdout, stderr, code }
}

async function metadataAt(indexRoot: string, corpus = "memory") {
  const id = (await readFile(join(indexRoot, `${corpus}.current`), "utf8")).trim()
  return JSON.parse(await readFile(join(indexRoot, "generations", corpus, id, `${corpus}.json`), "utf8")) as Array<{
    text: string
    source: string
  }>
}

test("targeted memory update re-embeds only the named source and prunes nothing", async () => {
  const indexRoot = join(root, "targeted-index")
  const memoryDir = join(root, "targeted-memory")
  const dbPath = join(root, "targeted.db")
  await mkdir(memoryDir, { recursive: true })
  const a = join(memoryDir, "a.md")
  const b = join(memoryDir, "b.md")
  await writeFile(a, "# A\n\n" + "Alpha source content is long enough to become one indexed chunk. ".repeat(4))
  await writeFile(b, "# B\n\n" + "Bravo source content is long enough to become one indexed chunk. ".repeat(4))
  expect((await runAt(indexRoot, memoryDir, dbPath, ["build", "memory"])).code).toBe(0)
  expect(await metadataAt(indexRoot)).toHaveLength(2)

  const beforeTargeted = embeddingCalls
  await writeFile(a, "# A revised\n\n" + "Alpha source content was revised and is still long enough for one chunk. ".repeat(4))
  const targeted = await runAt(indexRoot, memoryDir, dbPath, ["update", "memory", "--source", a])
  expect(targeted.code).toBe(0)
  expect(targeted.stdout).toContain("targeted 1 sources")
  expect(embeddingCalls).toBe(beforeTargeted + 1)
  const afterTargeted = await metadataAt(indexRoot)
  expect(afterTargeted).toHaveLength(2)
  expect(afterTargeted.find((item) => item.source === a)?.text).toContain("A revised")
  expect(afterTargeted.find((item) => item.source === b)?.text).toContain("Bravo")

  // The targeted run must keep the other source in the manifest: a following
  // full reconcile finds nothing to re-read and nothing to re-embed.
  const full = await runAt(indexRoot, memoryDir, dbPath, ["update", "memory"])
  expect(full.code).toBe(0)
  expect(full.stdout).toContain("already up to date")
  expect(embeddingCalls).toBe(beforeTargeted + 1)

  const dropped = await runAt(indexRoot, memoryDir, dbPath, ["update", "memory", "--drop", b])
  expect(dropped.code).toBe(0)
  expect(embeddingCalls).toBe(beforeTargeted + 1)
  const afterDrop = await metadataAt(indexRoot)
  expect(afterDrop.filter((item) => item.source === b)).toHaveLength(0)
  expect(afterDrop.filter((item) => item.source === a)).toHaveLength(1)

  await Bun.$`rm ${a}`
  const vanished = await runAt(indexRoot, memoryDir, dbPath, ["update", "memory", "--source", a])
  expect(vanished.code).toBe(0)
  expect(await metadataAt(indexRoot)).toHaveLength(0)
})

test("targeted trajectory update re-embeds only the named part", async () => {
  const indexRoot = join(root, "targeted-traj-index")
  const dbPath = join(root, "targeted-traj.db")
  const setup = String.raw`
import sqlite3,sys
c=sqlite3.connect(sys.argv[1])
c.execute('create table history_fts(part_id text,session_id text,message_id text,kind text,time_created integer,body text)')
for part,session,message,body in (
    ('part-target-1','session-target-1','message-target-1',sys.argv[2]),
    ('part-target-2','session-target-2','message-target-2',sys.argv[3]),
):
    c.execute('insert into history_fts values(?,?,?,?,?,?)',(part,session,message,'user_text',1,body))
c.commit(); c.close()
`
  const bodyA = "First synthetic trajectory message. " + "It carries enough text to become one semantic chunk. ".repeat(4)
  const bodyB = "Second synthetic trajectory message. " + "It also carries enough text to become one semantic chunk. ".repeat(4)
  expect(Bun.spawnSync({ cmd: ["python3", "-c", setup, dbPath, bodyA, bodyB], stdout: "pipe", stderr: "pipe" }).exitCode).toBe(0)
  expect((await runAt(indexRoot, join(root, "unused-memory"), dbPath, ["build", "traj"])).code).toBe(0)
  expect(await metadataAt(indexRoot, "traj")).toHaveLength(2)

  const beforeTargeted = embeddingCalls
  const edit = String.raw`import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); c.execute('update history_fts set body=? where part_id=?',(sys.argv[2],'part-target-1')); c.commit(); c.close()`
  expect(Bun.spawnSync({ cmd: ["python3", "-c", edit, dbPath, bodyA + " Edited afterwards."], stdout: "pipe", stderr: "pipe" }).exitCode).toBe(0)
  const targeted = await runAt(indexRoot, join(root, "unused-memory"), dbPath, ["update", "traj", "--source", "part-target-1"])
  expect(targeted.code).toBe(0)
  expect(embeddingCalls).toBe(beforeTargeted + 1)
  const afterTargeted = await metadataAt(indexRoot, "traj")
  expect(afterTargeted).toHaveLength(2)
  expect(afterTargeted.find((item) => item.source === "part-target-1")?.text).toContain("Edited afterwards")
  expect(afterTargeted.find((item) => item.source === "part-target-2")?.text).toContain("Second synthetic")

  const dropped = await runAt(indexRoot, join(root, "unused-memory"), dbPath, ["update", "traj", "--drop", "part-target-2"])
  expect(dropped.code).toBe(0)
  expect(embeddingCalls).toBe(beforeTargeted + 1)
  expect((await metadataAt(indexRoot, "traj")).map((item) => item.source)).toEqual(["part-target-1"])
})

test("targeted flags reject corpora they cannot scope", async () => {
  const indexRoot = join(root, "scoped-index")
  const memoryDir = join(root, "scoped-memory")
  const dbPath = join(root, "scoped.db")
  await mkdir(memoryDir, { recursive: true })
  await writeFile(join(memoryDir, "note.md"), "# Note\n\n" + "Scoped content long enough to become one indexed chunk. ".repeat(4))
  expect((await runAt(indexRoot, memoryDir, dbPath, ["build", "memory"])).code).toBe(0)

  for (const args of [
    ["update", "all", "--drop", "/tmp/example"],
    ["update", "all", "--source", join(memoryDir, "note.md")],
  ]) {
    const result = await runAt(indexRoot, memoryDir, dbPath, args)
    expect(result.code).not.toBe(0)
    expect(result.stderr).toContain("explicit memory or traj corpus")
  }

  // One corpus may combine both flags: the source is re-read, the other dropped.
  const both = await runAt(indexRoot, memoryDir, dbPath, [
    "update",
    "memory",
    "--source",
    join(memoryDir, "note.md"),
    "--drop",
    join(memoryDir, "gone.md"),
  ])
  expect(both.code).toBe(0)
})

test("targeted drop retires legacy chunk-id sources of the same part", async () => {
  const indexRoot = join(root, "legacy-target-index")
  const dbPath = join(root, "legacy-target.db")
  const body = "Legacy chunked trajectory body. " + "It is long enough to become one indexed chunk. ".repeat(4)
  const setup = String.raw`
import sqlite3,sys
c=sqlite3.connect(sys.argv[1])
c.execute('create table history_fts(part_id text,session_id text,message_id text,kind text,time_created integer,body text)')
c.execute('insert into history_fts values(?,?,?,?,?,?)',('part-legacy#0','session-legacy','message-legacy','user_text',1,sys.argv[2]))
c.commit(); c.close()
`
  expect(Bun.spawnSync({ cmd: ["python3", "-c", setup, dbPath, body], stdout: "pipe", stderr: "pipe" }).exitCode).toBe(0)
  expect((await runAt(indexRoot, join(root, "unused-memory"), dbPath, ["build", "traj"])).code).toBe(0)
  expect((await metadataAt(indexRoot, "traj")).map((item) => item.source)).toEqual(["part-legacy#0"])

  const dropped = await runAt(indexRoot, join(root, "unused-memory"), dbPath, ["update", "traj", "--drop", "part-legacy"])
  expect(dropped.code).toBe(0)
  expect(await metadataAt(indexRoot, "traj")).toHaveLength(0)
})

test("a generation keeps loading after a copy drops its sub-second timestamps", async () => {
  const indexRoot = join(root, "copied-index")
  const memoryDir = join(root, "copied-memory")
  const dbPath = join(root, "copied.db")
  await mkdir(memoryDir, { recursive: true })
  const source = join(memoryDir, "copied.md")
  await writeFile(source, "# Copied\n\n" + "Copied source content is long enough to become one indexed chunk. ".repeat(4))
  expect((await runAt(indexRoot, memoryDir, dbPath, ["build", "memory"])).code).toBe(0)
  const published = (await readFile(join(indexRoot, "memory.current"), "utf8")).trim()
  const generationDir = join(indexRoot, "generations", "memory", published)

  // A copy through a filesystem without sub-second timestamps, or any chmod, rewrites
  // mtime_ns and ctime_ns without changing a byte. Treating that as corruption froze
  // the corpus permanently: no later run could ever publish a fresh generation.
  const drift = String.raw`import os,sys
for path in sys.argv[1:]:
    stat=os.stat(path); os.utime(path, ns=(stat.st_atime_ns, stat.st_mtime_ns - stat.st_mtime_ns % 1_000_000_000))`
  const drifted = Bun.spawnSync({
    cmd: ["python3", "-c", drift, join(generationDir, "memory.npy"), join(generationDir, "memory.json")],
    stdout: "pipe",
    stderr: "pipe",
  })
  expect(drifted.stderr.toString()).toBe("")

  await writeFile(source, "# Copied again\n\n" + "Revised copied source content is still long enough for one chunk. ".repeat(4))
  const updated = await runAt(indexRoot, memoryDir, dbPath, ["update", "memory"])
  expect(updated.stderr).not.toContain("generation file")
  expect(updated.code).toBe(0)
  expect((await metadataAt(indexRoot))[0]?.text).toContain("Copied again")
})

test("a repeated chunk is published once and cannot accumulate", async () => {
  const dedupeRoot = join(root, "dedupe-index")
  await mkdir(dedupeRoot, { recursive: true })
  const repeat = String.raw`
import importlib.util,sys
from pathlib import Path
import numpy as np
source,root=sys.argv[1],Path(sys.argv[2])
spec=importlib.util.spec_from_file_location('maintained',source); module=importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
vectors=np.zeros((3,768),dtype=np.float32); vectors[0,0]=1; vectors[1,1]=1; vectors[2,2]=1
meta=[{'source':'/tmp/a','sig':'same','text':'repeated block'},
      {'source':'/tmp/a','sig':'same','text':'repeated block'},
      {'source':'/tmp/a','sig':'other','text':'distinct block'}]
assert module.duplicate_chunks(meta)==1
module.save('memory',vectors,meta,{'model_digest':'fixture-digest'})
loaded,published=module.load('memory')
assert len(published)==2, published
assert module.duplicate_chunks(published)==0
assert loaded.shape==(2,768) and loaded[0,0]==1 and loaded[1,2]==1, loaded
`
  const child = Bun.spawn(["python3", "-c", repeat, script, dedupeRoot], {
    env: { ...globalThis.process.env, SEMINDEX_HOME: dedupeRoot },
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  if (exitCode !== 0) throw new Error(`${stdout}\n${stderr}`)
  expect(stdout).toContain("dropped 1 duplicate chunk(s) from memory")
})
