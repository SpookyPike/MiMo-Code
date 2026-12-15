---
description: "Run one bounded Codex CLI delegation or review for any project: four models only, each in the role the vendor documentation gives it (scout gpt-6-luna, workhorse and code reviewer gpt-6.2-sol, vision/computer-use gpt-6.1-terra, escalation gpt-6.3-astra), the mandatory detached launch, the terminal-event monitor, and the evidence-backed review prompt."
---

# `/codex-run`

## 0. LAUNCH PARAMETERS — read this block, it is the whole contract

```
worker      gpt-6.2-sol       -c 'model_reasoning_effort="high"'      # default: implement, debug, review
scout       gpt-6-luna        -c 'model_reasoning_effort="high"'      # cheap: bounded, mechanical, high-volume
vision      gpt-6.1-terra     -c 'model_reasoning_effort="high"'      # screenshots, UI, diagrams, prose
escalation  gpt-6.3-astra     -c 'model_reasoning_effort="high"'      # hardest only, 4x the price of sol

audit / read-only        -s read-only
bounded edits            -s workspace-write          # .git is read-only here: no commit/push
edits + git              --approve-for-me            # never together with -s
always                   --json -o <run>/final.md -   # '-' = prompt on stdin, exactly ONE redirect

run dir    /var/tmp/codex-run-<tag>/   prompt.md  launch.sh  pid  events.jsonl  final.md  stderr.log
```

**Launch — detached, no exception, not for "quick" runs:**

```bash
RUN=/var/tmp/codex-run-<tag>; mkdir -p "$RUN"
cat > "$RUN/launch.sh" <<'SH'
#!/bin/bash
cd /path/to/repo || exit 1
exec codex exec -C /path/to/repo -m gpt-6-luna -c 'model_reasoning_effort="high"' \
  -s read-only --json -o /var/tmp/codex-run-<tag>/final.md - \
  < /var/tmp/codex-run-<tag>/prompt.md \
  > /var/tmp/codex-run-<tag>/events.jsonl 2> /var/tmp/codex-run-<tag>/stderr.log
SH
chmod +x "$RUN/launch.sh"
setsid "$RUN/launch.sh" < /dev/null > /dev/null 2>&1 &
echo $! > "$RUN/pid"
```

**Monitor — later call, terminal event only:**

```bash
RUN=/var/tmp/codex-run-<tag>
for i in $(seq 1 60); do
  grep -qE '"type":"turn\.(completed|failed)"' "$RUN/events.jsonl" 2>/dev/null && break
  sleep 30
done
grep -o '"type":"turn\.[a-z]*"' "$RUN/events.jsonl" | tail -1
wc -c "$RUN/final.md" 2>/dev/null || echo "NO FINAL — LAUNCH-FAILED"
```

**Continue an existing session — same detached rule, same monitor, `events2.jsonl`:**

```bash
SID=$(rg -o '"thread_id":"[^"]+"' "$RUN/events.jsonl" | head -1 | cut -d'"' -f4)   # from the first run

codex exec resume "$SID" -m gpt-6-luna -c 'model_reasoning_effort="high"' \
  -c 'sandbox_mode="read-only"' --json -o "$RUN/final2.md" - < "$RUN/prompt2.md"   # body of launch.sh

codex exec fork "$SID" "<re-aimed prompt>"      # branch the history, keep the evidence
codex exec review --base main --title "<t>"     # --commit only; selectors are exclusive
```

- **No `-C`, no `-s`, no `--add-dir`, no `-i` on `resume`** → `cd` to the repo first, sandbox via
  `-c 'sandbox_mode="read-only"'`, and images only through a fresh `exec`.
- **`resume` filters by cwd** — resuming from another directory silently finds nothing; use `--all`.
- **`fork` requires a prompt**; `--worktree` bails on `resume`/`review` at runtime.
- The resumed session keeps its context, so say what changed and which findings you accepted or
  rejected instead of re-pasting the repo.
- A review that must execute needs `workspace-write`; point it at a `git worktree add /tmp/review-<id> HEAD`
  copy so the reviewed tree stays byte-identical.
- Same done-signal: `turn.completed|turn.failed` **and** a non-empty `final2.md`.

**Five ways a run dies, all avoidable:** foreground (the harness kills the tree on timeout) · two stdin
redirects (`- < f < /dev/null` ⇒ `No prompt provided`) · untrusted cwd (`--skip-git-repo-check` or
`[projects."<path>"] trust_level = "trusted"`) · looping on the pid (`$!` is the `setsid` wrapper, not
codex) · `pgrep -f '<pattern>'` / `pkill -f` self-matching your own shell.

0.177.3 adds a sixth: `approvals_reviewer = "user"` is set in `~/.codex/config.toml`, so every headless
run opens with a warning and an approval request is **auto-rejected**, failing the turn. Read-only and
plain `workspace-write` runs never ask, so they complete; a run that would ask needs
`-c 'approval_policy="never"'` on the command line.

## 1. Models

Verified against `~/.codex/models_cache.json` (client 0.177.3, 2026-12-12). **Four routed slugs, nothing else.**

Roles below follow the vendor documentation (`developers.openai.com/api/docs/models/<slug>`, fetched
2026-12-12), not preference. Price is per 1M tokens, input/output, Standard tier.

| slug | price | ctx (API / CLI) | vendor positioning | role here |
|---|---|---|---|---|
| `gpt-6-luna` | $0.1 / $0.5 | 1.05M / 272k | "most efficient model for focused, high-volume tasks" | **scout**: bounded greps, mechanical edits, log triage, running gates. Never the author of a design |
| `gpt-6.2-sol` | $2 / $10 | 1.05M / 500k (872k max) | "go-to model for everyday work, from coding to powering agents at scale" | **default worker and default code reviewer** |
| `gpt-6.1-terra` | $1 / $5 | 1.05M / 500k | "fast, efficient for visual reasoning, precise computer use, clear natural writing" | **vision/computer-use and prose**: screenshots, UI and diagram review, documents, drafting. Half of sol, so it is also the cheap second opinion |
| `gpt-6.3-astra` | $8 / $40 | 1.05M / 272k | "our flagship model for your hardest projects" | **escalation**: architecture, deep root cause, wide multi-file change, high-stakes review. Same price as the 6.2 it replaces, 4x sol — never a default |

Two vendor facts that change routing decisions: GPT-6.1 Terra "performs on par with GPT-6 Astra at
only one-tenth its price" on computer use and completes tasks "over three times faster", so for
anything visual Terra wins on both axes; and the current model-selection guidance is "use GPT-6.3
Astra, our flagship model for complex reasoning and coding. Choose GPT-6.2 Sol to balance intelligence
and cost, or GPT-6 Luna for cost-sensitive, high-volume workloads". Astra is the escalation slug and
not the default because that same page prices it 4x sol.
Effort per model: luna `low…max` (**no** ultra), sol and terra `low…ultra`, astra `low…ultra` plus
`persistent` — persistent reasoning is a mode, not an effort value: omit the effort argument with it,
and it buys a 24-hour turn budget instead of a deeper single turn.

All four take text + image and a `fast` speed tier; astra also takes audio input. The API rejects effort
`none` on sol and astra.
API context is 1.05M for all four, but the CLI advertises the smaller numbers above — plan against the
CLI column, that is what actually fits. All four run
`tool_mode: code_mode_only` — MCP tools surface inside code mode, not as flat tools (§3). The catalog
also lists `gpt-6.2-astra` (previous generation, superseded here), `gpt-6.1-sol`, `gpt-6-sol`,
`gpt-6-astra`, `gpt-5.6-sol|terra|luna`, `gpt-reserve` and
`codex-auto-review`; they are **not routed** — do not name them, do not offer them as fallbacks.
`ultra` is not a quality dial: it enables model-side delegation, so it changes the shape of the run.
Subagents are multi-agent v2 and inherit the parent model unless the prompt names a slug and effort;
their own default effort is `xhigh`.

## 2. Flags differ per subcommand

A subcommand-absent flag aborts instantly: `Usage:` line, empty `events.jsonl`, no `final.md`.
Verified by running each `--help` on 0.177.3 and diffing the option sets against 0.170.0: the only
change is the four cloud/remote flags in row 3, nothing was removed.

| flag | `exec` | `resume` | `fork` | `review` |
|---|:-:|:-:|:-:|:-:|
| `-c` `-m` `--json` `-o` `--output-schema` `--enable` `--disable` `--strict-config` | ✅ | ✅ | ✅ | ✅ |
| `--ephemeral` `--skip-git-repo-check` `--ignore-user-config` `--ignore-rules` `--worktree` `--thread-source` `--trust` `--dangerously-bypass-*` `--cyber-access-program` | ✅ | ✅ | ✅ | ✅ |
| `--cloud` `--env` `--remote` `--remote-auth-token-env` (new in 0.177.3) | ✅ | ✅ | ✅ | ✅ |
| `-i/--image` | ✅ repeatable `FILE...` | ✅ **one** `FILE` | ✅ one `FILE` | ❌ |
| `-C` `-s` `--add-dir` `--approve-for-me` `-p` `--oss` `--local-provider` `--color` `-V` | ✅ | ❌ | ❌ | ❌ |
| `--last` `--all` | — | ✅ | — | — |
| `--uncommitted` `--base` `--commit` `--title` | — | — | — | ✅ |

- No `-C`/`-s` in subcommands → `cd` first, and set `-c 'sandbox_mode="read-only"'`.
- `-i` on `resume`/`fork` is **one** file; the repeatable `FILE...` form and the old "comma list" note
  were wrong. Batch images by re-running, or pass them on the original `exec`.
- `--worktree` now parses on `resume`/`fork`/`review` as well. Parser acceptance is not runtime
  support — verify by running before you rely on it.
- `-p/--profile` takes a `CONFIG_PROFILE_V2` name: `$CODEX_HOME/<name>.config.toml` layered on top.
- `review`'s selectors are mutually exclusive; `--title` needs `--commit`; no images on `review`.
- `-a/--ask-for-approval <on-request|never>` exists on the **top level only**; all four `exec`
  subcommands reject it (`error: unexpected argument`). That is why the launch form steers with `-s`
  and `--approve-for-me` instead of an approval policy. `--yolo` = bypass, `--not-so-yolo` =
  `--approve-for-me`; both still parse but neither is in `--help`.
- `-h` hides flag conflicts; a conflicting pair exits 0. Verify by running, not by help.
- The `review` column is **`codex exec review`**. Top-level `codex review` has no `-m` `--json` `-o`
  `--output-schema` (verified on 0.177.3: `error: unexpected argument '-m' found`). Keep review runs
  under `exec`.
- `-c/--config` is labelled **Deprecated** in the 0.177.3 help of every subcommand, with no dedicated
  replacement flag yet. It still parses and still applies (verified: `-c 'model_reasoning_effort="low"'`
  on `exec` completed a turn), so the launch form above is unchanged.

**Subcommand surface (0.177.3).** Top level is interactive: `resume` `fork` `review` `queue` `archive`
`delete` `unarchive` `agents` `features` `doctor` `exec-server` `remote-control` `migrate-rollouts`
`migrate-nfs-db`. The
non-interactive forms this contract uses — `codex exec`, `codex exec resume|fork|review` — still exist
and are unchanged in shape. 0.177.3 **dropped top-level `apply` and `cloud`** (both now exit as
unknown commands); cloud runs go through the `--cloud`/`--env` flags on `exec`. New and worth knowing:

- `codex queue --thread <uuid|name> --message <text> [--resume]` injects a message into a live session.
  That is the cheap way to poke a running agent; `exec resume` is for continuing a finished thread.
- `codex features` inspects feature flags; `--enable`/`--disable` take those names.
- `--remote <ADDR>` + `--remote-auth-token-env <VAR>` attach an `exec` run to a running app-server over
  its WebSocket; explicit `-m` and `-c model_reasoning_effort` then retarget the remote thread. Only
  needed when driving a daemon — a normal run ignores them.

## 3. MCP — reachable in a headless run, and NOT bounded by `-s`

Enabled here: `serena`, `ix-memory`, `repowise`, `node_repl`, `cua_repl`, `telegram_notify`
(`codex_app` disabled). Tools surface as `mcp__<server>__<tool>`, often deferred behind tool search.

`-s read-only` constrains **shell commands only**. The same read-only run can still reach
`replace_in_files`, `rename_symbol`, `insert_*_symbol`, `write_memory`. Restrict when the run must not
write:

```bash
-c 'mcp_servers.serena.disabled_tools=["replace_in_files","replace_symbol_body","rename_symbol","safe_delete_symbol","insert_after_symbol","insert_before_symbol","write_memory","delete_memory"]'
-c 'mcp_servers.serena.enabled=false'
```

A `<repo>/.codex/config.toml` layers `[mcp_servers]`, `[agents]` and model defaults, but only in a
trusted folder.

## 4. Review — the prompt decides the outcome

**Which reviewer.** `gpt-6.2-sol` for code by default — it is the vendor's go-to coding model and the
price is tolerable at review volumes. `gpt-6.1-terra` when the evidence is visual (screenshots, UI,
diagrams, rendered documents): half of sol, and the vendor's computer-use model. `gpt-6.3-astra` only
when the change crosses a security, authorization or data-integrity boundary, or when sol and terra
disagree and the stakes justify 4x the price. A cheap `gpt-6-luna` pass first is fine for mechanical
sweeps (dead code, naming drift), never for correctness.

Run the reviewer with `workspace-write` (it must execute to verify) and a scratch worktree, or hand it
`git worktree add /tmp/review-<id> HEAD` as cwd. Paste this skeleton; fill the slots, do not paraphrase.

```text
You are reviewing a change in <repo>. You MAY run commands. You MUST leave the worktree unmodified —
reproduce in a scratch copy and end with `git status --short` clean.

SCOPE: <git range or --uncommitted>. Untracked files are part of the change (`git status --short`).
Out of scope: everything else; do not report pre-existing problems.

INTENT: <one paragraph in the author's words>

READ LIKE A REVIEWER: full changed files, not hunks; one caller and the tests per changed function;
use mcp__serena__* / mcp__ix_memory__* instead of blind grepping, and never call a write tool.

COUNTS: correctness, edge cases, concurrency/ordering, security and trust boundaries, data loss or
partial writes, broken caller contracts, leaks, a test that cannot fail when its code breaks.
DOES NOT COUNT: style, naming, formatting, structure preference, "consider adding…", comments,
anything a linter enforces. Do not report an issue you cannot ground in path:line.

EVIDENCE, every finding: path:line + quoted code + the scenario that produces the wrong outcome +
how you verified it. Reproduced = the command and its output; a Major MUST carry one. Otherwise tag
it UNREPRODUCED (Medium at most). Never claim a test passes without the command. Name the checks the
sandbox cannot run (Docker, browser, network) — an unrun check is not a passing check.

SEVERITY
  Major  — a wrong outcome for a user, or broken data integrity, security, authorization, a persisted
           contract, or recoverability. Needs a concrete failure scenario.
  Medium — real but bounded: a guard that cannot fail, a test that cannot catch what it names.
  Minor  — misleading text, stale naming, no behavioural consequence.   Nit — style, wording.
NOT MAJOR: comments, docstrings, naming, documentation drift, test style. Those go LAST.
For every Major/Medium add one line: why it is not one severity lower.

OUTPUT: findings Major → Medium → Minor, at most <N> Minor. Then exactly one line:
`VERDICT: READY` or `VERDICT: NOT READY - <n> Major`. An empty list is a valid answer.
Do not propose patches. Do not restate the diff.
```

Over ~400 changed LOC or ~10 files of real logic: split into per-area passes with a narrower SCOPE and
de-duplicate host-side. `git diff --stat <range> | tail -1` before launching.

## 5. Verification contract

- Detached first: a foreground run is a violation even when it exited 0 with a full `final.md`.
- Codex output is evidence, not acceptance. Re-check every material finding against the live repo;
  reject a false positive explicitly, with live-repo evidence.
- Re-run the claimed repro yourself. A pasted transcript is evidence only once it reproduces here.
- After any `workspace-write` run, re-run the affected gates **host-side** — the sandbox cannot reach
  Docker, browsers, the network or some toolchains. Name gates from the target repo's live config
  (`AGENTS.md`, justfile, `pyproject.toml`, CI), never from memory.
- `git status --short` after every run: a "review-only" run can still have moved files through MCP.
- Re-triage every Major before acting; a finding without a reproduction is a hypothesis. Stop when the
  open findings are Minor/Nit and the gates are green.

## 6. Builtin `codex` skill — patched at build time, never by hand

The bundled skill's upstream guidance contradicts this file (`--ask-for-approval` on `exec`, which that
subcommand rejects) and aborts every run;
`update-mimo` injects the pointer into the bundle at build time. Never edit the extracted copy under
`~/.local/share/mimocode/builtin_skills/<version>/` — it is re-extracted on every launch.

```bash
grep -qF 'mimo-local:codex-run-contract' ~/.local/bin/mimo.real \
  && echo "pointer present" || echo "MISSING — rebuild with update-mimo"
bash ~/.config/mimocode/scripts/verify-local-mods.sh   # authoritative, checks the artifact + command file
```

`~/.local/bin/mimo` is a shell wrapper (`exec mimo-exp`), not the artifact: a pointer check against it
always reports MISSING. The patched artifact is `~/.local/bin/mimo.real`, and the check inside
`verify-local-mods.sh` already resolves it that way.