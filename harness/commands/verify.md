---
description: Verify the current change using repository checks, concise results and full raw logs
agent: build
subtask: false
---

Verify this target: $ARGUMENTS

Use the current repository and existing conversation. Run verification; do not implement, autofix, commit, or launch a second review agent.

1. Resolve scope from the supplied target; otherwise inspect the current staged, unstaged and untracked changes. Respect AGENTS.md and repository-local verification instructions.
2. Discover the existing check entry points from the relevant package/project configuration, justfile/Makefile, and CI. Use bounded reads or an independent `exec` batch. Reuse the declared tools and environment; do not install dependencies, invent scripts, or weaken checks just to obtain a pass.
3. Select checks appropriate to the change: focused behavior tests first; affected type/lint/format checks; broader integration or numerical checks when interfaces, shared state, schemas, algorithms, or project rules require them. An LSP result alone is not a completed test or project typecheck. If checks already passed for the exact unchanged state, reuse that evidence rather than repeating them.
4. Run each selected command once through `mimo-check --timeout <appropriate-seconds> -- <program> <arguments>`. This preserves its working directory, exit status and complete combined output. Keep dependent checks sequential; independent checks may run together without hiding failures. A shell-dependent repository command can use `mimo-check -- <shell> -lc '<exact existing command>'`; that output remains unfiltered. Keep raw numerical/structured evidence unfiltered with `--raw`.
5. Inspect the named raw log when the compact result is ambiguous or a failure needs its complete traceback. Use a bounded range or targeted search. Never replace a failure with a successful last command, or report a check that was skipped, interrupted or timed out as passed.

Return a small table: check, actual command, pass/fail/blocked, raw-log path. State the concrete failure or missing prerequisite and any material uncovered behavior. Stop after the required checks; recommend the existing `/review` command only if independent review is warranted and has not already covered this change.
