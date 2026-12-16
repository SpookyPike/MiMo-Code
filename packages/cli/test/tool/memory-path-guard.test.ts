import { describe, expect, test } from "bun:test"
import * as path from "path"
import {
  assertCheckpointPatchWriteAllowed,
  assertMemoryWriteAllowed,
  assertAgentWriteSandbox,
} from "../../src/tool/memory-path-guard"
import { ProjectID } from "../../src/project/schema"
import { SessionID } from "../../src/session/schema"
import {
  checkpointPath,
  memoryPath,
  notesPath,
} from "../../src/session/checkpoint-paths"
import { Global } from "../../src/global"
import * as CheckpointContext from "../../src/session/checkpoint-context"

const MEMORY_ROOT = "/data/memory"
const PROJECT_ID = ProjectID.make("p_test")
const SESSION_ID = SessionID.make("sid")

describe("assertMemoryWriteAllowed", () => {
  test("non-memory path passes for any agent", () => {
    expect(() =>
      assertMemoryWriteAllowed({
        target: "/some/cwd/foo.txt",
        agentName: "build",
        memoryRoot: MEMORY_ROOT,
        projectID: PROJECT_ID,
        sessionID: SESSION_ID,
      }),
    ).not.toThrow()
  })

  test("free key in sessions/<sid>/foo.md passes for main agent", () => {
    const target = path.join(MEMORY_ROOT, "sessions", "sid", "foo.md")
    expect(() =>
      assertMemoryWriteAllowed({
        target,
        agentName: "build",
        memoryRoot: MEMORY_ROOT,
        projectID: PROJECT_ID,
        sessionID: SESSION_ID,
      }),
    ).not.toThrow()
  })

  test("_meta.json is a free key for main agent", () => {
    const target = path.join(MEMORY_ROOT, "sessions", "sid", "_meta.json")
    expect(() =>
      assertMemoryWriteAllowed({
        target,
        agentName: "build",
        memoryRoot: MEMORY_ROOT,
        projectID: PROJECT_ID,
        sessionID: SESSION_ID,
      }),
    ).not.toThrow()
  })

  test("path directly under memory/ rejected (no scope dir)", () => {
    const target = path.join(MEMORY_ROOT, "foo.md")
    expect(() =>
      assertMemoryWriteAllowed({
        target,
        agentName: "build",
        memoryRoot: MEMORY_ROOT,
        projectID: PROJECT_ID,
        sessionID: SESSION_ID,
      }),
    ).toThrow(/copy verbatim/)
  })

  test("invalid scope rejected", () => {
    const target = path.join(MEMORY_ROOT, "badscope", "sid", "foo.md")
    expect(() =>
      assertMemoryWriteAllowed({
        target,
        agentName: "build",
        memoryRoot: MEMORY_ROOT,
        projectID: PROJECT_ID,
        sessionID: SESSION_ID,
      }),
    ).toThrow(/copy verbatim/)
  })

  test.each([
    ["global", "free.md"],
    ["projects", "p_abc/free.md"],
    ["sessions", "sid/free.md"],
  ])("free key under %s scope passes", (scope, suffix) => {
    const target = path.join(MEMORY_ROOT, scope, suffix)
    expect(() =>
      assertMemoryWriteAllowed({
        target,
        agentName: "build",
        memoryRoot: MEMORY_ROOT,
        projectID: PROJECT_ID,
        sessionID: SESSION_ID,
      }),
    ).not.toThrow()
  })

  test("traversal via .. that lands in tasks is rejected", () => {
    const target = path.join(MEMORY_ROOT, "sessions", "sid", "free", "..", "tasks", "T1", "x.md")
    expect(() =>
      assertMemoryWriteAllowed({
        target,
        agentName: "build",
        memoryRoot: MEMORY_ROOT,
        projectID: PROJECT_ID,
        sessionID: SESSION_ID,
      }),
    ).toThrow(/reserved for the checkpoint-writer/)
  })

  describe("checkpoint-writer allowlist (v5)", () => {
    test("memory.md at <pid>/ allowed for checkpoint-writer", () => {
      const target = path.join(MEMORY_ROOT, "projects", "abc-uuid", "memory.md")
      expect(() =>
        assertMemoryWriteAllowed({
          target,
          agentName: "checkpoint-writer",
          memoryRoot: MEMORY_ROOT,
          projectID: PROJECT_ID,
          sessionID: SESSION_ID,
        }),
      ).not.toThrow()
    })

    test("memory-<topic>.md at <pid>/ allowed (spillover)", () => {
      const target = path.join(MEMORY_ROOT, "projects", "abc-uuid", "memory-rules.md")
      expect(() =>
        assertMemoryWriteAllowed({
          target,
          agentName: "checkpoint-writer",
          memoryRoot: MEMORY_ROOT,
          projectID: PROJECT_ID,
          sessionID: SESSION_ID,
        }),
      ).not.toThrow()
    })

    test("MEMORY.md at <pid>/ allowed (uppercase canonical)", () => {
      const target = path.join(MEMORY_ROOT, "projects", "abc-uuid", "MEMORY.md")
      expect(() =>
        assertMemoryWriteAllowed({
          target,
          agentName: "checkpoint-writer",
          memoryRoot: MEMORY_ROOT,
          projectID: PROJECT_ID,
          sessionID: SESSION_ID,
        }),
      ).not.toThrow()
    })

    test("MEMORY-rules.md at <pid>/ allowed (uppercase spillover)", () => {
      const target = path.join(MEMORY_ROOT, "projects", "abc-uuid", "MEMORY-rules.md")
      expect(() =>
        assertMemoryWriteAllowed({
          target,
          agentName: "checkpoint-writer",
          memoryRoot: MEMORY_ROOT,
          projectID: PROJECT_ID,
          sessionID: SESSION_ID,
        }),
      ).not.toThrow()
    })

    test("checkpoint.md at <sid>/ allowed (no subdir)", () => {
      const target = path.join(MEMORY_ROOT, "sessions", "sid", "checkpoint.md")
      expect(() =>
        assertMemoryWriteAllowed({
          target,
          agentName: "checkpoint-writer",
          memoryRoot: MEMORY_ROOT,
          projectID: PROJECT_ID,
          sessionID: SESSION_ID,
        }),
      ).not.toThrow()
    })

    test("checkpoint-<topic>.md at <sid>/ allowed (spillover)", () => {
      const target = path.join(MEMORY_ROOT, "sessions", "sid", "checkpoint-lexer.md")
      expect(() =>
        assertMemoryWriteAllowed({
          target,
          agentName: "checkpoint-writer",
          memoryRoot: MEMORY_ROOT,
          projectID: PROJECT_ID,
          sessionID: SESSION_ID,
        }),
      ).not.toThrow()
    })

    test("v4 path <sid>/checkpoint/snapshot.md NOW rejected (no subdir in v5)", () => {
      const target = path.join(MEMORY_ROOT, "sessions", "sid", "checkpoint", "snapshot.md")
      expect(() =>
        assertMemoryWriteAllowed({
          target,
          agentName: "checkpoint-writer",
          memoryRoot: MEMORY_ROOT,
          projectID: PROJECT_ID,
          sessionID: SESSION_ID,
        }),
      ).toThrow(/checkpoint-writer allowlist/)
    })

    test("pinned.md at <pid>/ NOW rejected (renamed to memory.md)", () => {
      const target = path.join(MEMORY_ROOT, "projects", "abc-uuid", "pinned.md")
      expect(() =>
        assertMemoryWriteAllowed({
          target,
          agentName: "checkpoint-writer",
          memoryRoot: MEMORY_ROOT,
          projectID: PROJECT_ID,
          sessionID: SESSION_ID,
        }),
      ).toThrow(/checkpoint-writer allowlist/)
    })

    test("any non-.md in <sid>/ rejected", () => {
      const target = path.join(MEMORY_ROOT, "sessions", "sid", "checkpoint.json")
      expect(() =>
        assertMemoryWriteAllowed({
          target,
          agentName: "checkpoint-writer",
          memoryRoot: MEMORY_ROOT,
          projectID: PROJECT_ID,
          sessionID: SESSION_ID,
        }),
      ).toThrow(/checkpoint-writer allowlist/)
    })

    test("progress.md at <sid>/tasks/<id>/ allowed (unchanged from v4)", () => {
      const target = path.join(MEMORY_ROOT, "sessions", "sid", "tasks", "T1", "progress.md")
      expect(() =>
        assertMemoryWriteAllowed({
          target,
          agentName: "checkpoint-writer",
          memoryRoot: MEMORY_ROOT,
          projectID: PROJECT_ID,
          sessionID: SESSION_ID,
        }),
      ).not.toThrow()
    })

    test("scratch.md at <sid>/ root rejected for checkpoint-writer (only checkpoint*.md allowed)", () => {
      const target = path.join(MEMORY_ROOT, "sessions", "sid", "scratch.md")
      expect(() =>
        assertMemoryWriteAllowed({
          target,
          agentName: "checkpoint-writer",
          memoryRoot: MEMORY_ROOT,
          projectID: PROJECT_ID,
          sessionID: SESSION_ID,
        }),
      ).toThrow(/checkpoint-writer allowlist/)
    })

    test("non-memory-prefix .md at <pid>/ rejected for checkpoint-writer", () => {
      const target = path.join(MEMORY_ROOT, "projects", "abc-uuid", "notes.md")
      expect(() =>
        assertMemoryWriteAllowed({
          target,
          agentName: "checkpoint-writer",
          memoryRoot: MEMORY_ROOT,
          projectID: PROJECT_ID,
          sessionID: SESSION_ID,
        }),
      ).toThrow(/checkpoint-writer allowlist/)
    })

    test("task narrative notes.md for nested task ID allowed", () => {
      const target = path.join(MEMORY_ROOT, "sessions", "sid", "tasks", "T1.2", "notes.md")
      expect(() =>
        assertMemoryWriteAllowed({
          target,
          agentName: "checkpoint-writer",
          memoryRoot: MEMORY_ROOT,
          projectID: PROJECT_ID,
          sessionID: SESSION_ID,
        }),
      ).not.toThrow()
    })

    test("progress-archive.md in <sid>/tasks/<id>/ allowed (spillover)", () => {
      const target = path.join(MEMORY_ROOT, "sessions", "sid", "tasks", "T1", "progress-archive.md")
      expect(() =>
        assertMemoryWriteAllowed({
          target,
          agentName: "checkpoint-writer",
          memoryRoot: MEMORY_ROOT,
          projectID: PROJECT_ID,
          sessionID: SESSION_ID,
        }),
      ).not.toThrow()
    })

    test("non-task-id segment under <sid>/tasks/ rejected", () => {
      const target = path.join(MEMORY_ROOT, "sessions", "sid", "tasks", "weird-name", "progress.md")
      expect(() =>
        assertMemoryWriteAllowed({
          target,
          agentName: "checkpoint-writer",
          memoryRoot: MEMORY_ROOT,
          projectID: PROJECT_ID,
          sessionID: SESSION_ID,
        }),
      ).toThrow(/checkpoint-writer allowlist/)
    })

    test("any .md filename under <sid>/tasks/<id>/ allowed (blanket)", () => {
      const target = path.join(MEMORY_ROOT, "sessions", "sid", "tasks", "T1", "scratch.md")
      expect(() =>
        assertMemoryWriteAllowed({
          target,
          agentName: "checkpoint-writer",
          memoryRoot: MEMORY_ROOT,
          projectID: PROJECT_ID,
          sessionID: SESSION_ID,
        }),
      ).not.toThrow()
    })
  })

  describe("main agent paths (v5)", () => {
    test("main agent CAN write <pid>/memory.md (system prompt teaches it)", () => {
      const target = path.join(MEMORY_ROOT, "projects", "abc-uuid", "memory.md")
      expect(() =>
        assertMemoryWriteAllowed({
          target,
          agentName: "build",
          memoryRoot: MEMORY_ROOT,
          projectID: PROJECT_ID,
          sessionID: SESSION_ID,
        }),
      ).not.toThrow()
    })

    test("main agent CAN write <sid>/checkpoint.md (for §3 directives)", () => {
      const target = path.join(MEMORY_ROOT, "sessions", "sid", "checkpoint.md")
      expect(() =>
        assertMemoryWriteAllowed({
          target,
          agentName: "build",
          memoryRoot: MEMORY_ROOT,
          projectID: PROJECT_ID,
          sessionID: SESSION_ID,
        }),
      ).not.toThrow()
    })

    test("main agent rejected on <sid>/tasks/<id>/progress.md (writer-managed)", () => {
      const target = path.join(MEMORY_ROOT, "sessions", "sid", "tasks", "T1", "progress.md")
      expect(() =>
        assertMemoryWriteAllowed({
          target,
          agentName: "build",
          memoryRoot: MEMORY_ROOT,
          projectID: PROJECT_ID,
          sessionID: SESSION_ID,
        }),
      ).toThrow(/reserved for the checkpoint-writer/)
    })

    test("main agent CAN write free-key <sid>/scratch.md", () => {
      const target = path.join(MEMORY_ROOT, "sessions", "sid", "scratch.md")
      expect(() =>
        assertMemoryWriteAllowed({
          target,
          agentName: "build",
          memoryRoot: MEMORY_ROOT,
          projectID: PROJECT_ID,
          sessionID: SESSION_ID,
        }),
      ).not.toThrow()
    })
  })

  describe("error message: path format (main agent)", () => {
    const target = path.join(MEMORY_ROOT, "memory.md")
    const expectedMemoryFile = path.join(MEMORY_ROOT, "projects", "p_test", "MEMORY.md")
    const expectedNotesFile = path.join(MEMORY_ROOT, "sessions", "sid", "notes.md")

    function captureError(): Error {
      try {
        assertMemoryWriteAllowed({
          target,
          agentName: "build",
          memoryRoot: MEMORY_ROOT,
          projectID: PROJECT_ID,
          sessionID: SESSION_ID,
        })
      } catch (e) {
        return e as Error
      }
      throw new Error("expected assertMemoryWriteAllowed to throw")
    }

    test("contains resolved project memory path", () => {
      expect(captureError().message).toContain(expectedMemoryFile)
    })

    test("contains resolved notes path", () => {
      expect(captureError().message).toContain(expectedNotesFile)
    })

    test("contains the attempted target", () => {
      expect(captureError().message).toContain(target)
    })

    test("contains scope format hint", () => {
      expect(captureError().message).toContain("<scope>/<scope_id>/<key>.md")
    })

    test("enumerates valid scopes", () => {
      const msg = captureError().message
      expect(msg).toContain("global")
      expect(msg).toContain("projects")
      expect(msg).toContain("sessions")
    })

    test("notes free-form keys are allowed", () => {
      expect(captureError().message).toContain("Other free-form")
    })
  })

  describe("error message: invalid scope (main agent)", () => {
    const target = path.join(MEMORY_ROOT, "badscope", "sid", "foo.md")
    const expectedMemoryFile = path.join(MEMORY_ROOT, "projects", "p_test", "MEMORY.md")
    const expectedNotesFile = path.join(MEMORY_ROOT, "sessions", "sid", "notes.md")

    function captureError(): Error {
      try {
        assertMemoryWriteAllowed({
          target,
          agentName: "build",
          memoryRoot: MEMORY_ROOT,
          projectID: PROJECT_ID,
          sessionID: SESSION_ID,
        })
      } catch (e) {
        return e as Error
      }
      throw new Error("expected assertMemoryWriteAllowed to throw")
    }

    test("contains both resolved paths and attempted target", () => {
      const msg = captureError().message
      expect(msg).toContain(expectedMemoryFile)
      expect(msg).toContain(expectedNotesFile)
      expect(msg).toContain(target)
    })

    test("contains scope format hint and free-form note", () => {
      const msg = captureError().message
      expect(msg).toContain("<scope>/<scope_id>/<key>.md")
      expect(msg).toContain("Other free-form")
    })
  })

  describe("error message: reserved path (main agent)", () => {
    const target = path.join(MEMORY_ROOT, "sessions", "sid", "tasks", "T1", "progress.md")
    const expectedMemoryFile = path.join(MEMORY_ROOT, "projects", "p_test", "MEMORY.md")
    const expectedNotesFile = path.join(MEMORY_ROOT, "sessions", "sid", "notes.md")

    function captureError(): Error {
      try {
        assertMemoryWriteAllowed({
          target,
          agentName: "build",
          memoryRoot: MEMORY_ROOT,
          projectID: PROJECT_ID,
          sessionID: SESSION_ID,
        })
      } catch (e) {
        return e as Error
      }
      throw new Error("expected assertMemoryWriteAllowed to throw")
    }

    test("contains both resolved paths and attempted target", () => {
      const msg = captureError().message
      expect(msg).toContain(expectedMemoryFile)
      expect(msg).toContain(expectedNotesFile)
      expect(msg).toContain(target)
    })
  })

  describe("error message: writer allowlist", () => {
    const target = path.join(MEMORY_ROOT, "projects", "p_test", "pinned.md")
    const expectedMemoryFile = path.join(MEMORY_ROOT, "projects", "p_test", "MEMORY.md")
    const expectedCheckpointFile = path.join(MEMORY_ROOT, "sessions", "sid", "checkpoint.md")
    const expectedTaskMemDir = path.join(MEMORY_ROOT, "sessions", "sid", "tasks")

    function captureError(): Error {
      try {
        assertMemoryWriteAllowed({
          target,
          agentName: "checkpoint-writer",
          memoryRoot: MEMORY_ROOT,
          projectID: PROJECT_ID,
          sessionID: SESSION_ID,
        })
      } catch (e) {
        return e as Error
      }
      throw new Error("expected assertMemoryWriteAllowed to throw")
    }

    test("contains memoryFile + checkpointFile + taskMemDir + attempted target", () => {
      const msg = captureError().message
      expect(msg).toContain(expectedMemoryFile)
      expect(msg).toContain(expectedCheckpointFile)
      expect(msg).toContain(expectedTaskMemDir)
      expect(msg).toContain(target)
    })
  })

  test("subagent bound to T4 may write tasks/T4/progress.md", () => {
    const target = path.join(MEMORY_ROOT, "sessions", "sid", "tasks", "T4", "progress.md")
    expect(() =>
      assertMemoryWriteAllowed({
        target,
        agentName: "explore",
        memoryRoot: MEMORY_ROOT,
        projectID: PROJECT_ID,
        sessionID: SESSION_ID,
        taskId: "T4",
      }),
    ).not.toThrow()
  })

  test("subagent bound to T4 may write tasks/T4/spec.md (any .md filename under own TID)", () => {
    const target = path.join(MEMORY_ROOT, "sessions", "sid", "tasks", "T4", "spec.md")
    expect(() =>
      assertMemoryWriteAllowed({
        target,
        agentName: "general",
        memoryRoot: MEMORY_ROOT,
        projectID: PROJECT_ID,
        sessionID: SESSION_ID,
        taskId: "T4",
      }),
    ).not.toThrow()
  })

  test("subagent bound to T4 may NOT write tasks/T5/progress.md (cross-task escape)", () => {
    const target = path.join(MEMORY_ROOT, "sessions", "sid", "tasks", "T5", "progress.md")
    expect(() =>
      assertMemoryWriteAllowed({
        target,
        agentName: "explore",
        memoryRoot: MEMORY_ROOT,
        projectID: PROJECT_ID,
        sessionID: SESSION_ID,
        taskId: "T4",
      }),
    ).toThrow(/reserved for the checkpoint-writer/)
  })

  test("subagent bound to T4 may NOT write tasks/T4/raw (no .md extension)", () => {
    const target = path.join(MEMORY_ROOT, "sessions", "sid", "tasks", "T4", "raw")
    expect(() =>
      assertMemoryWriteAllowed({
        target,
        agentName: "explore",
        memoryRoot: MEMORY_ROOT,
        projectID: PROJECT_ID,
        sessionID: SESSION_ID,
        taskId: "T4",
      }),
    ).toThrow(/reserved for the checkpoint-writer/)
  })

  describe("path resolver byte-equality with checkpoint-paths.ts", () => {
    test("guard's projects/<pid>/memory.md tail equals memoryPath() tail", () => {
      const resolverOutput = memoryPath(PROJECT_ID)
      const memoryRootFromResolver = path.join(Global.Path.data, "memory")
      const tail = path.relative(memoryRootFromResolver, resolverOutput)
      expect(tail).toBe(path.join("projects", "p_test", "MEMORY.md"))
    })

    test("guard's sessions/<sid>/notes.md tail equals notesPath() tail", () => {
      const resolverOutput = notesPath(SESSION_ID)
      const memoryRootFromResolver = path.join(Global.Path.data, "memory")
      const tail = path.relative(memoryRootFromResolver, resolverOutput)
      expect(tail).toBe(path.join("sessions", "sid", "notes.md"))
    })

    test("guard's sessions/<sid>/checkpoint.md tail equals checkpointPath() tail", () => {
      const resolverOutput = checkpointPath(SESSION_ID)
      const memoryRootFromResolver = path.join(Global.Path.data, "memory")
      const tail = path.relative(memoryRootFromResolver, resolverOutput)
      expect(tail).toBe(path.join("sessions", "sid", "checkpoint.md"))
    })
  })
})

describe("assertAgentWriteSandbox", () => {
  const WORKTREE = "/repo"

  test("non-sandboxed agent may write anywhere", () => {
    expect(() =>
      assertAgentWriteSandbox({
        target: "/repo/src/index.ts",
        agentName: "build",
        memoryRoot: MEMORY_ROOT,
        worktree: WORKTREE,
      }),
    ).not.toThrow()
  })

  test("checkpoint-writer may write under the memory tree", () => {
    expect(() =>
      assertAgentWriteSandbox({
        target: path.join(MEMORY_ROOT, "sessions", "sid", "checkpoint.md"),
        agentName: "checkpoint-writer",
        memoryRoot: MEMORY_ROOT,
        worktree: WORKTREE,
      }),
    ).not.toThrow()
  })

  test("checkpoint-writer may NOT write a source file", () => {
    expect(() =>
      assertAgentWriteSandbox({
        target: path.join(WORKTREE, "src", "index.ts"),
        agentName: "checkpoint-writer",
        memoryRoot: MEMORY_ROOT,
        worktree: WORKTREE,
      }),
    ).toThrow(/may only write under the memory tree/)
  })

  test("checkpoint-writer may NOT write under <worktree>/.mimocode", () => {
    expect(() =>
      assertAgentWriteSandbox({
        target: path.join(WORKTREE, ".mimocode", "skills", "unsafe", "SKILL.md"),
        agentName: "checkpoint-writer",
        memoryRoot: MEMORY_ROOT,
        worktree: WORKTREE,
      }),
    ).toThrow(/may only write under the memory tree/)
  })

  for (const agent of ["dream", "distill"] as const) {
    test(`${agent} may write under the memory tree`, () => {
      expect(() =>
        assertAgentWriteSandbox({
          target: path.join(MEMORY_ROOT, "projects", "p", "MEMORY.md"),
          agentName: agent,
          memoryRoot: MEMORY_ROOT,
          worktree: WORKTREE,
        }),
      ).not.toThrow()
    })

    test(`${agent} may write under <worktree>/.mimocode`, () => {
      expect(() =>
        assertAgentWriteSandbox({
          target: path.join(WORKTREE, ".mimocode", "skills", "foo", "SKILL.md"),
          agentName: agent,
          memoryRoot: MEMORY_ROOT,
          worktree: WORKTREE,
        }),
      ).not.toThrow()
    })

    test(`${agent} may NOT write a source file in the worktree`, () => {
      expect(() =>
        assertAgentWriteSandbox({
          target: path.join(WORKTREE, "src", "index.ts"),
          agentName: agent,
          memoryRoot: MEMORY_ROOT,
          worktree: WORKTREE,
        }),
      ).toThrow(/may only write/)
    })

    test(`${agent} may NOT write an arbitrary external path`, () => {
      expect(() =>
        assertAgentWriteSandbox({
          target: "/etc/passwd",
          agentName: agent,
          memoryRoot: MEMORY_ROOT,
          worktree: WORKTREE,
        }),
      ).toThrow(/may only write/)
    })

    test(`${agent} may NOT escape .mimocode via .. into a source file`, () => {
      expect(() =>
        assertAgentWriteSandbox({
          target: path.join(WORKTREE, ".mimocode", "..", "src", "index.ts"),
          agentName: agent,
          memoryRoot: MEMORY_ROOT,
          worktree: WORKTREE,
        }),
      ).toThrow(/may only write/)
    })

    test(`${agent} may NOT escape the memory tree via ..`, () => {
      expect(() =>
        assertAgentWriteSandbox({
          target: path.join(MEMORY_ROOT, "..", "secret.txt"),
          agentName: agent,
          memoryRoot: MEMORY_ROOT,
          worktree: WORKTREE,
        }),
      ).toThrow(/may only write/)
    })

    test(`${agent} unnormalized-but-in-bounds path still passes`, () => {
      expect(() =>
        assertAgentWriteSandbox({
          target: path.join(WORKTREE, ".mimocode", "skills", "..", "agent", "x.md"),
          agentName: agent,
          memoryRoot: MEMORY_ROOT,
          worktree: WORKTREE,
        }),
      ).not.toThrow()
    })

    test(`${agent} sibling of memory root does not match by prefix`, () => {
      expect(() =>
        assertAgentWriteSandbox({
          target: MEMORY_ROOT + "-evil/x.md",
          agentName: agent,
          memoryRoot: MEMORY_ROOT,
          worktree: WORKTREE,
        }),
      ).toThrow(/may only write/)
    })
  }
})

describe("assertMemoryWriteAllowed — memory write switch", () => {
  const CANONICAL = [
    ["project MEMORY.md", path.join(MEMORY_ROOT, "projects", "p_test", "MEMORY.md")],
    ["session checkpoint.md", path.join(MEMORY_ROOT, "sessions", "sid", "checkpoint.md")],
    ["session notes.md", path.join(MEMORY_ROOT, "sessions", "sid", "notes.md")],
    ["task progress.md", path.join(MEMORY_ROOT, "sessions", "sid", "tasks", "T1", "progress.md")],
  ] as const

  for (const [label, target] of CANONICAL) {
    test(`writeEnabled: false refuses ${label} for the checkpoint-writer`, () => {
      expect(() =>
        assertMemoryWriteAllowed({
          target,
          agentName: "checkpoint-writer",
          memoryRoot: MEMORY_ROOT,
          projectID: PROJECT_ID,
          sessionID: SESSION_ID,
          writeEnabled: false,
        }),
      ).toThrow(/Memory WRITING is disabled/)
    })

    test(`writeEnabled: true still allows ${label} for the checkpoint-writer`, () => {
      expect(() =>
        assertMemoryWriteAllowed({
          target,
          agentName: "checkpoint-writer",
          memoryRoot: MEMORY_ROOT,
          projectID: PROJECT_ID,
          sessionID: SESSION_ID,
          writeEnabled: true,
        }),
      ).not.toThrow()
    })
  }

  test("writeEnabled: false refuses the main agent's MEMORY.md edit", () => {
    expect(() =>
      assertMemoryWriteAllowed({
        target: path.join(MEMORY_ROOT, "projects", "p_test", "MEMORY.md"),
        agentName: "build",
        memoryRoot: MEMORY_ROOT,
        projectID: PROJECT_ID,
        sessionID: SESSION_ID,
        writeEnabled: false,
      }),
    ).toThrow(/Memory WRITING is disabled/)
  })

  test("writeEnabled: false refuses a task-bound subagent's own progress.md", () => {
    expect(() =>
      assertMemoryWriteAllowed({
        target: path.join(MEMORY_ROOT, "sessions", "sid", "tasks", "T1", "progress.md"),
        agentName: "general",
        memoryRoot: MEMORY_ROOT,
        projectID: PROJECT_ID,
        sessionID: SESSION_ID,
        taskId: "T1",
        writeEnabled: false,
      }),
    ).toThrow(/Memory WRITING is disabled/)
  })

  test("writeEnabled: false leaves non-memory paths untouched", () => {
    expect(() =>
      assertMemoryWriteAllowed({
        target: "/some/cwd/foo.txt",
        agentName: "build",
        memoryRoot: MEMORY_ROOT,
        projectID: PROJECT_ID,
        sessionID: SESSION_ID,
        writeEnabled: false,
      }),
    ).not.toThrow()
  })

  test("omitted writeEnabled defaults to ON (backward compatible)", () => {
    expect(() =>
      assertMemoryWriteAllowed({
        target: path.join(MEMORY_ROOT, "sessions", "sid", "checkpoint.md"),
        agentName: "checkpoint-writer",
        memoryRoot: MEMORY_ROOT,
        projectID: PROJECT_ID,
        sessionID: SESSION_ID,
      }),
    ).not.toThrow()
  })

  test("refusal names the config key and forbids retrying another memory path", () => {
    let message = ""
    try {
      assertMemoryWriteAllowed({
        target: path.join(MEMORY_ROOT, "sessions", "sid", "notes.md"),
        agentName: "build",
        memoryRoot: MEMORY_ROOT,
        projectID: PROJECT_ID,
        sessionID: SESSION_ID,
        writeEnabled: false,
      })
    } catch (err) {
      message = (err as Error).message
    }
    expect(message).toContain("memory.disable_write")
    expect(message).toContain("Do NOT retry with another memory path")
  })
})

describe("memory write attribution", () => {
  // Production shape: the attempt context is keyed on the PARENT session + actor id,
  // while the writer's tool calls run in the CHILD session.
  const CHILD_SESSION_ID = "ses_child_writer" as typeof SESSION_ID

  test("a checkpoint-writer MEMORY.md write marks its attempt by actor and child session", () => {
    CheckpointContext._reset()
    try {
      CheckpointContext.set(SESSION_ID, "act_writer", {
        priorTitles: new Map(),
        expectedRevisions: [],
        writerSessionID: CHILD_SESSION_ID,
      })
      assertMemoryWriteAllowed({
        target: path.join(MEMORY_ROOT, "projects", PROJECT_ID, "MEMORY.md"),
        agentName: "checkpoint-writer",
        memoryRoot: MEMORY_ROOT,
        projectID: PROJECT_ID,
        sessionID: CHILD_SESSION_ID,
        actorID: "act_writer",
      })
      expect(CheckpointContext.peek(SESSION_ID, "act_writer")?.memoryTouchedByWriter).toBe(true)
    } finally {
      CheckpointContext._reset()
    }
  })

  test("a write without a matching actor id does not attribute a MEMORY change", () => {
    CheckpointContext._reset()
    try {
      CheckpointContext.set(SESSION_ID, "act_writer", {
        priorTitles: new Map(),
        expectedRevisions: [],
        writerSessionID: CHILD_SESSION_ID,
      })
      assertMemoryWriteAllowed({
        target: path.join(MEMORY_ROOT, "projects", PROJECT_ID, "MEMORY.md"),
        agentName: "checkpoint-writer",
        memoryRoot: MEMORY_ROOT,
        projectID: PROJECT_ID,
        sessionID: CHILD_SESSION_ID,
        actorID: "act_other",
      })
      expect(CheckpointContext.peek(SESSION_ID, "act_writer")?.memoryTouchedByWriter).toBeUndefined()
    } finally {
      CheckpointContext._reset()
    }
  })

  test("writer actorID collision across sessions marks only the matching child session", () => {
    const OTHER_SESSION = "ses_other_parent" as typeof SESSION_ID
    const OTHER_CHILD = "ses_other_child" as typeof SESSION_ID
    CheckpointContext._reset()
    try {
      CheckpointContext.set(SESSION_ID, "checkpoint-writer-1", {
        priorTitles: new Map(),
        expectedRevisions: [],
        writerSessionID: CHILD_SESSION_ID,
      })
      CheckpointContext.set(OTHER_SESSION, "checkpoint-writer-1", {
        priorTitles: new Map(),
        expectedRevisions: [],
        writerSessionID: OTHER_CHILD,
      })
      assertMemoryWriteAllowed({
        target: path.join(MEMORY_ROOT, "projects", PROJECT_ID, "MEMORY.md"),
        agentName: "checkpoint-writer",
        memoryRoot: MEMORY_ROOT,
        projectID: PROJECT_ID,
        sessionID: OTHER_CHILD,
        actorID: "checkpoint-writer-1",
      })
      expect(CheckpointContext.peek(OTHER_SESSION, "checkpoint-writer-1")?.memoryTouchedByWriter).toBe(true)
      expect(CheckpointContext.peek(SESSION_ID, "checkpoint-writer-1")?.memoryTouchedByWriter).toBeUndefined()
    } finally {
      CheckpointContext._reset()
    }
  })

  test("a checkpoint-writer notes.md write does not attribute a MEMORY change", () => {
    CheckpointContext._reset()
    try {
      CheckpointContext.set(SESSION_ID, "act_writer", {
        priorTitles: new Map(),
        expectedRevisions: [],
        writerSessionID: CHILD_SESSION_ID,
      })
      assertMemoryWriteAllowed({
        target: path.join(MEMORY_ROOT, "sessions", SESSION_ID, "notes.md"),
        agentName: "checkpoint-writer",
        memoryRoot: MEMORY_ROOT,
        projectID: PROJECT_ID,
        sessionID: CHILD_SESSION_ID,
        actorID: "act_writer",
      })
      expect(CheckpointContext.peek(SESSION_ID, "act_writer")?.memoryTouchedByWriter).toBeUndefined()
    } finally {
      CheckpointContext._reset()
    }
  })
})

describe("assertCheckpointPatchWriteAllowed", () => {
  const MEMORY = "/data/memory"
  const canonical = (sid: string) => path.join(MEMORY, "sessions", sid, "checkpoint.md")
  const writer = (target: string, patchModeEnabled: boolean, patch?: { fallback: boolean }) =>
    assertCheckpointPatchWriteAllowed({
      target,
      agentName: "checkpoint-writer",
      memoryRoot: MEMORY,
      patchModeEnabled,
      patch,
    })

  test("patch-active writer is refused the canonical checkpoint.md", () => {
    expect(() => writer(canonical("ses_parent"), true, { fallback: false })).toThrow(/owned by the checkpoint harness/)
  })

  // The committed file is the parent's, but a patch-mode writer has no
  // legitimate direct write to ANY session's checkpoint.md — denying the whole
  // shape is the cheap superset, and it cannot be defeated by writing through
  // an unrelated session id.
  test("patch-active writer is refused another session's canonical checkpoint.md too", () => {
    expect(() => writer(canonical("ses_other"), true, { fallback: false })).toThrow()
  })

  test("a `..` alias resolving to the canonical file is refused (path.resolve, not prefix)", () => {
    const alias = path.join(MEMORY, "sessions", "ses_parent", "..", "ses_parent", "checkpoint.md")
    expect(() => writer(alias, true, { fallback: false })).toThrow()
  })

  test("sibling writer paths stay writable in patch mode: MEMORY.md, notes.md, tasks, spillover", () => {
    for (const target of [
      path.join(MEMORY, "projects", "p_test", "MEMORY.md"),
      path.join(MEMORY, "sessions", "ses_parent", "notes.md"),
      path.join(MEMORY, "sessions", "ses_parent", "tasks", "T1", "progress.md"),
      path.join(MEMORY, "sessions", "ses_parent", "checkpoint-3.md"),
    ]) {
      expect(() => writer(target, true, { fallback: false })).not.toThrow()
    }
  })

  // Legacy path, patch off: the pre-existing writer flow edits checkpoint.md in
  // place and must keep working untouched.
  test("legacy attempt (patch mode off, no patch state) may edit checkpoint.md", () => {
    expect(() => writer(canonical("ses_parent"), false, undefined)).not.toThrow()
  })

  // The deliberate, visible fallback: checkpoint_patch told the writer to stop
  // batching and edit the file directly. Refusing here would strand the attempt.
  test("deliberate fallback attempt may edit checkpoint.md", () => {
    expect(() => writer(canonical("ses_parent"), true, { fallback: true })).not.toThrow()
  })

  // Fail-closed window: actor.spawn returned but CheckpointContext.set has not
  // run yet (or a resumed actor lost its entry). A patch-mode writer has no
  // legitimate direct write, so unknown is refused rather than read as legacy.
  test("patch mode configured but no attempt registered → refused", () => {
    expect(() => writer(canonical("ses_parent"), true, undefined)).toThrow()
  })

  test("no attempt registered and patch mode off → allowed", () => {
    expect(() => writer(canonical("ses_parent"), false, undefined)).not.toThrow()
  })

  test("main agent and other agents are unaffected", () => {
    for (const agentName of ["build", "dream", "distill"]) {
      expect(() =>
        assertCheckpointPatchWriteAllowed({
          target: canonical("ses_parent"),
          agentName,
          memoryRoot: MEMORY,
          patchModeEnabled: true,
        }),
      ).not.toThrow()
    }
  })

  test("non-memory paths are unaffected", () => {
    expect(() => writer("/repo/src/checkpoint.md", true, { fallback: false })).not.toThrow()
  })

  test("refusal names the tool, the hash token, and the writable siblings", () => {
    let message = ""
    try {
      writer(canonical("ses_parent"), true, { fallback: false })
    } catch (err) {
      message = (err as Error).message
    }
    expect(message).toContain("checkpoint_patch")
    expect(message).toContain("BASE_HASH")
    expect(message).toContain("notes.md")
  })
})
