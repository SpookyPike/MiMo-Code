# harness/

The author's personal MiMoCode configuration, copied from `~/.config/mimocode` and
`~/.local/bin` on the development machine. Nothing here is required to build the binary —
it is the agent-facing layer that sits on top of it.

| path | install location | what it is |
|---|---|---|
| `AGENTS.md` | `~/.config/mimocode/AGENTS.md` | harness conventions injected into every agent (tool routing, writing contract, subagent vocabulary) |
| `EFFICIENCY.md` | `~/.config/mimocode/EFFICIENCY.md` | provenance of the default-context policy |
| `reference/` | `~/.config/mimocode/reference/` | per-tool manuals (`TOOLS.md`) and prose rules (`WRITING.md`), read on demand |
| `skills/` | `~/.config/mimocode/skills/` | user-level skills (the ponytail family, `semantic-navigation`, `memory-search`, ...) |
| `hooks/` | `~/.config/mimocode/hooks/` | `tool.execute.before/after` hooks: `rtk-selective.ts`, `tool-nudge.ts`, `token-guard.ts`, `lsp-freshness-guard.ts`, `ix-refresh.ts`, `prose-lint.ts`, `writing-skills.ts`, `ponytail.ts`, and their tests |
| `commands/` | `~/.config/mimocode/commands/` | slash commands: `/codex-run`, `/verify`, `/docs` |
| `agent/` | `~/.config/mimocode/agent/` | custom subagent prompts (`general-local.md`, the four `impeccable-*` roles) |
| `plugins/harness-tools.ts` | `~/.config/mimocode/plugins/` | plugin tools `scratch` and `activity` |
| `bin/mimo-check` | `~/.local/bin/mimo-check` | runs a check command once, keeps the raw log, prints the filtered view; carries the `bun test` filter |
| `tests/test_mimo_check.py` | `~/.config/mimocode/scripts/tests/` | integration tests for `mimo-check` |

The files are a snapshot of one machine: paths such as `/home/spooky/...`, the named local
tools (`ix`, `repowise`, `difft`, `ruff`, `ty`) and the model ids in `AGENTS.md` are specific
to it. Read them as reference and adapt paths before use.
