# MiMoCode efficiency setup

Applied 2026-10-19. These changes use the installed build and preserve its update path.

## The five changes

1. **Selective output compression.** RTK is installed locally, in its full edition:
   the Apache-2.0 CLI plus the BUSL-1.1 pipeline engine, which the OSS build omits —
   `rtk pipeline status` answers here. Version 1.3.0, checksum verified against the
   release manifest. A file hook sends simple pytest, Vitest run, Cargo test, Go
   test and CTest commands through `mimo-check`; the hook matches those five runners
   itself before spawning the helper, so the other commands cost a regex rather than
   a process. The helper runs the original argv once, retains complete combined
   output, then optionally compresses the display. The command's exit status is
   preserved; a failed or unsuitable filter falls back to raw output. Complex shell
   commands, source reads, review diffs and recognized structured/verbose formats
   bypass automatic rewriting. The RTK proxy and the generic RTK installer stay off.

   Five runners is the whole scope, so savings are near zero on this repository's
   actual workload: Slurm polling, numerical scripts, `git` and `rg` pass through
   untouched, deliberately, because `AGENTS.md` requires substantive diffs,
   structured output and numerical evidence verbatim. `rtk gain` fills only when a
   test runner runs; an empty ledger is the design.
2. **Native exec guidance.** Global agent instructions now favor batching independent lookups and returning relevant, bounded evidence. Inside exec, MCP discovery uses `ALL_TOOLS`; direct outer MCP calls retain lazy discovery. Dependent changes remain sequential.
3. **Repository-aware verification.** `/verify [target]` discovers the project's existing checks, runs appropriate checks with raw logs, and reports actual commands and results. It stays in the current agent/context. It does not install dependencies, autofix code, or automatically launch another reviewer.
4. **Focused documentation.** `/docs <question>` uses the existing find-docs skill, local dependency versions and Context7 CLI when needed. No additional documentation MCP is registered. Public API questions must exclude private code and credentials.
5. **Smaller default MCP surface.** Ix starts with `--tools core`. Browser MCP definitions remain available but disabled by default; ordinary browser work uses the existing agent-browser skill/CLI. For richer inspection, open `/mcp`, select `playwright`, and press Space to enable it. Disable it afterward when finished.

## Usage

Restart MiMo from a fresh shell so its config, hooks and runtime flags reload.

```text
/verify
/verify path/to/changed/module
/docs <library and focused API question>
```

You can also run a check explicitly:

```bash
mimo-check --timeout 300 -- python3 -m pytest tests/test_example.py
mimo-check --raw -- python3 numerical_check.py
```

Raw output and metadata are stored privately in `~/.local/state/mimocode/checks/`.
The final status line names the log. Read that file when compressed evidence is
ambiguous. Quiet lint/type/status calls are not automatically wrapped, since the
extra log metadata can exceed their output savings. `/verify` explicitly wraps
its checks for evidence retention. Output displayed by the helper is capped at
roughly 64 KiB unless `--raw` is supplied; the disk log remains complete.

Metadata includes original bytes and displayed bytes, including wrapper status
overhead. Byte reduction is not an exact token or billing measurement. Logs are
not automatically deleted; remove old logs when they are no longer useful.

To disable automatic RTK rewriting for a launch:

```bash
MIMOCODE_RTK=0 mimo
```

The same flag disables filtering in explicit `mimo-check` calls; use `--raw` to
also bypass its display cap.

## Context and checkpoints

The default and primary Build/Plan agents now use
`bailian-token-plan-openai/deepseek-v4.1-flash-1017`, with the prior DeepSeek
reasoning variants and provider settings carried over. Worker/subagent choices
retain their existing profiles. DeepSeek keeps a 500K context override; Qwen
keeps 400K. Automatic compaction,
pruning, checkpoint thresholds of 60% and 85%, and `fork: false` are retained.
The thresholds are relative to the automatic compaction trigger, not the full
configured context. Both the previous DeepSeek ID and the new 1017 ID have the
500K override.

## Rollback

Original files and a guarded restore script are in:
`~/.config/mimocode/backups/efficiency-20261019-092458/`.

```bash
python3 ~/.config/mimocode/backups/efficiency-20261019-092458/restore.py --check
python3 ~/.config/mimocode/backups/efficiency-20261019-092458/restore.py
```

Restore checks every tracked file before changing anything and refuses if any
has been edited since installation. When it passes, it restores the prior config
and removes the newly installed files. It refuses on this machine as of
2026-12-01: `mimocode.jsonc`, `AGENTS.md` and `mimocode_env.sh` were edited after
the installation, and the RTK 1.3.0 upgrade plus the hook prefilter changed
`rtk`, `rtk-selective.ts`, its test and this file. To roll back, revert those
edited files by hand first; to downgrade RTK alone, install `RTK_VERSION=v1.1.0`
from the release page.
The backup directory contains private configuration; keep it private. Restart
MiMo after restoring.
