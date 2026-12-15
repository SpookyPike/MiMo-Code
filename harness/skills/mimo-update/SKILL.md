---
name: "mimo-update"
description: "Use when the user asks to update, upgrade, roll back, or inspect this machine's custom local MiMoCode build — 'update mimo', 'update-mimo', 'new mimo build', 'roll back mimo', 'what changed upstream', 'is there a new mimo version', 'check the mimo build'. Covers the `update-mimo` CLI, its preflight refusals, the local patch series (custom merged PRs), the pruned-skill list, user-level skill overrides, the bundled-codex-skill patch, the local-modification verifier, and safe replacement of a binary while an agent is running. Not for first-time installation, and not for the official `mimo upgrade` release path (see the footgun section)."
---

# Updating the custom MiMoCode build

This machine does **not** run a released MiMoCode binary. There are two custom
builds, and since 2026-11-18 the **experimental embedding build is the default**:

| command | chain | maintained by |
|---|---|---|
| `mimo` | wrapper → `mimo-exp` → `mimo-embedding-experiment` (launcher) → `mimo-embedding` | `update-mimo-exp` |
| `mimo-exp` | the launcher directly | `update-mimo-exp` |
| `mimo-legacy` → `mimo.real` | upstream main build, `--version` prints `local` | `update-mimo` |

`~/.local/bin/mimo` is a shell wrapper that exports `MIMOCODE_SERVER_PASSWORD` (from
`~/.local/share/acpbot/server-password`) and `exec`s `mimo-exp`, so a client is
addressable by `telegram-wake` no matter which shell launched it. It must exec the
**launcher**, not the inner `mimo-embedding` binary: the launcher is where the
`MIMOCODE_SEMANTIC_*` defaults live. **Never install a build over the wrapper** —
`update-mimo`'s `target` is `mimo.real` and `update-mimo-exp` refuses any link not
named `mimo-exp`. Never treat any of this as an npm/release install.

Rolling the default back to the main build is one line, and the verifier checks it:

```sh
sed -i 's|mimo-exp"|mimo.real"|' ~/.local/bin/mimo   # mimo -> mimo-legacy behaviour
```

A rollback is two operations, and the second is the one that matters: `mimo`
execs `mimo-exp`, so rolling `mimo.real` back on its own changes nothing in the
command an operator actually runs.

1. **Main build (legacy).** `update-mimo rollback` swaps `mimo.real` with
   `~/.local/share/mimo-main/rollback/mimo` and restores the recorded commits.
2. **Experimental build (the default).** `update-mimo-exp` has no rollback
   command. It keeps every previous `build-<commit>-<stamp>` directory under
   `~/.local/share/mimo-embedding-experimental/` (23 present at the time of
   writing), so the rollback is a symlink swap:

   ```sh
   ln -sfn <previous build>/mimo-embedding-experiment ~/.local/bin/mimo-exp
   ```

   Pick the directory by the `commit=` line in its `build-info.txt`, and when
   several builds share that commit, by the `<stamp>` in the directory name: a
   later stamp is the later build.
3. **Verify, and read what it proves.** Run
   `~/.config/mimocode/scripts/verify-local-mods.sh`. Green means the main
   artifact, the experimental artifact and the configured surfaces still carry the
   local modifications that have an instrument. It does not mean the series is
   intact: six patches (0001-0004, 0006, 0007) have no artifact check at all, and
   the verifier cannot establish the patch level of the installed pair. After a
   rollback a green run is necessary and not sufficient.

`update-mimo-exp update` takes no ref and always merges current upstream, so a
re-run builds a new artifact from the newest upstream; it cannot serve as a
rollback.

**The patch level is recorded nowhere.** `installed.state` carries `commit` and
`rollback_commit` but not the series that was applied, and `build-info.txt`
carries `commit`, `version`, `channel`, `bun` and `models_catalog_sha256` — no
patch level either. Two builds from the same commit with different series are
indistinguishable by metadata alone, which is the trap when rolling back after a
patch-series change. The verifier does not close that gap: it establishes
per-patch presence where an instrument exists, not the level of the installed
pair. Rolled back across a series change, compare a green `verify-local-mods.sh`
run against the output recorded before the update — that comparison is the only
evidence of which level you are on.

| Fact | Value |
|---|---|
| Checkout | `/home/spooky/src/MiMo-Code-main` (must stay on `main`, must stay on ext4) |
| Default build | `~/.local/bin/mimo-exp` → a `build-<commit>-<stamp>` under `~/.local/share/mimo-embedding-experimental/` |
| Legacy build | `~/.local/bin/mimo.real` (`--version` prints `local`), reachable as `mimo-legacy` |
| Wrapper | `~/.local/bin/mimo` exports the server password and execs `mimo-exp` |
| Rollback copy | `~/.local/share/mimo-main/rollback/mimo` |
| Recorded state | `~/.local/share/mimo-main/installed.state` (commit, installed_at, rollback_commit) |
| Local patch series | `~/.local/share/mimo-main/patches/*.patch` |
| Build log | `~/.local/state/mimo-update-<timestamp>.log` |
| Toolchain pin | Bun **1.3.14** at `~/.bun/bin/bun` (override with `MIMO_BUN_BIN`) |
| Verifier | `~/.config/mimocode/scripts/verify-local-mods.sh` |

## The CLI

`~/.local/bin/update-mimo` is on `PATH`.

| Command | Use |
|---|---|
| `update-mimo check` | Show installed commit, upstream, and the commit list an update would bring. Fetches refs only; builds nothing. Exits non-zero when blocked. |
| `update-mimo status` | Read-only, offline: binaries + sizes, recorded commits, checkout HEAD/dirty/behind, bun, lock, patch states. |
| `update-mimo` | Full update: fetch → fast-forward → patch → local patches → build → verify → install. |
| `update-mimo rollback` | Main build only: swap `mimo.real` with the rollback copy (and the recorded commits). The experimental build rolls back by symlink swap — see above. |
| `update-mimo help` | Usage text. |

**Always run `check` first and report what would change before updating.** Do not
run a bare `update-mimo` unless the user asked for the update itself.

## Local inventory — what an update must not lose

The installed binary is rebuilt from the upstream checkout. Anything living only
inside that checkout is lost by design; everything else is preserved by one of
the mechanisms below. The verifier asserts the whole list, so "preserved" is a
checked claim rather than an assumption.

| Item | Where it lives | Preserved by |
|---|---|---|
| Custom merged PRs (the patch series) | `~/.local/share/mimo-main/patches/*.patch` | applied after the ff-only merge, reverted on every exit path; a conflict **aborts** the update |
| Subagent messaging (`actor send` to main or a peer, `actor list` discovery) | patches #2792 + #2794 + the local peer-send patch, source-level | the patch series, plus a per-patch artifact check: the verifier greps each patch's unique marker in **both** artifacts — `mimo.real` and the `mimo-embedding` file beside the `mimo-exp` launcher. A patch with no unique marker is reported `note` and counts as unverified, not as a pass |
| Telegram (MCP server, `telegram-wake`, systemd unit, skill) | `~/.local/bin/`, `~/.config/mimocode/mimocode.jsonc`, `~/.agents/skills/`, `~/.config/systemd/user/` | outside the checkout entirely; `update-mimo` cannot reach any of it |
| `/codex-run` contract pointer | `~/.config/mimocode/commands/codex-run.md` → build input | injected into the codex skill bundle each run, verified inside the artifact |
| Skill deletions | `pruned_skill_names` in both installers, `PRUNED_SKILLS` in the experimental build script | removed from the build input before bundling and restored after; the already-extracted `builtin_skills/*/skills/<name>` copies are deleted by the installer after a successful install |
| User-level skill overrides | `~/.config/mimocode/skills/<name>/SKILL.md` | outside the checkout; overrides win over bundled skills by name at load time |
| User configuration | `~/.config/mimocode/` (`mimocode.jsonc`, `AGENTS.md`, `mimocode_env.sh`, `agent/`, `commands/`) | outside the checkout entirely |
| Harness hooks | `~/.config/mimocode/hooks/*.ts` | outside the checkout entirely |
| Project git hooks | `<repo>/.git/hooks/` (e.g. the meV `post-commit` + `index-sync`) | outside the checkout entirely |
| Rollback binary | `~/.local/share/mimo-main/rollback/mimo` | written before install, every run |

**What is not preserved: any edit inside the checkout that is not in the patch
series.** Preflight refuses a dirty tree, so such an edit blocks the update rather
than vanishing silently — but `git checkout .`, `git reset --hard` or a forgotten
stash loses it. Convert anything worth keeping into a patch file first.

## Every update, in order

1. `~/.config/mimocode/scripts/verify-local-mods.sh` — record the green baseline.
   A FAIL here means something was already lost before this update started.
2. `update-mimo check` **and** `update-mimo-exp check` — report the commit count and a
   grouping of what changed, per build.
3. `update-mimo` then `update-mimo-exp update` (only when the user asked for updates).
   The main build first: the experimental branch merges the same upstream commits, so
   a patch port done once serves both — **but the two conflicts are separate**. The
   series port lands on `main`; the exp build then merges upstream into
   `feat/native-embedding-p0p1`, which can conflict in the same files all over again
   (2026-12-06: 0036 and the exp merge both hit `actor.ts` for #2895). Budget for both.
   Both installers export their own `bun` directory at the front of `PATH`, so the typecheck sees the pinned bun whatever shim (nvm, asdf)
   comes first on `PATH`; neither command needs a `PATH` prefix — only hand-run
   `bun` commands do (see the gotchas below).
4. `~/.config/mimocode/scripts/verify-local-mods.sh` — must be green again. A FAIL
   names the exact item, which is the whole point of running it.
5. Report per §Reporting, naming which build is now default and its commit.

## Skill deletions

Upstream ships skills this machine does not use. They are removed from the
**build input**, and the copies already extracted on disk are removed by the
installer after a successful install:

```sh
pruned_skill_names=(claude-code grok-build modern-python-toolchain loop mate sales
  data-analytics product-design html-to-video-pipeline learn-everything)
```

Two layers, each with its own job.

**The build input.** `InstallationLocal` is true, so `extract.ts` re-extracts the
whole bundle into `~/.local/share/mimocode/builtin_skills/<version>/skills/` on
**every launch**. Deleting a directory there is undone at the next start.
`bundle.macro.ts` walks `.bundle/` while bundling, so a directory missing from
`packages/cli/src/skill/builtin/.bundle/` means the skill is absent from the
binary entirely.

**The extracted copies.** `extract.ts` contains no prune logic. A pruned skill
keeps being served from
`~/.local/share/mimocode/builtin_skills/<version>/skills/<name>/` until something
deletes it; 105 such stale directories had accumulated before this was found. So
both installers, `update-mimo` and `update-mimo-exp`, remove every
`builtin_skills/*/skills/<name>` for each pruned name **after a successful
install**, and only after: a failed build leaves the running tree untouched.
`MIMO_PRUNE_DRY_RUN=1` prints what would be removed instead. The extraction layer
cannot know the list: it lives in the build scripts, so the installer is the only
layer that knows it.

**One list, four copies.** The list is kept in four files, and all four move
together:

| File | Symbol |
|---|---|
| `~/.local/bin/update-mimo` | `pruned_skill_names` |
| `~/.local/bin/update-mimo-exp` | `pruned_skill_names` |
| `~/src/MiMo-Code-embedding-p0p1/script/build-embedding-experiment.sh` | `PRUNED_SKILLS` |
| `~/.config/mimocode/scripts/verify-local-mods.sh` | `PRUNED` |

The build script had silently drifted four names behind. `verify-local-mods.sh`
now fails loudly when any copy disagrees with `PRUNED`, or when a source file is
missing, so drift is a red line. To
retire a skill, add the name to `PRUNED` first or last, then to the other three;
to bring one back, remove it from all four.

Pruning is required because upstream `18adffc9` replaced a per-binary check with
one global switch, `MIMOCODE_ENABLE_AGENT_CLI_SKILLS`, gating all three agent-CLI
skills together. `codex` must stay available (the AGENTS.md Codex specialist path
and `/codex-run`), so that switch is on in `mimocode_env.sh`, and pruning is how
the other two stay out.

Two user skills were parked, not pruned: `bdp-best-development-practices` and
`principal-software-architect` now live in `~/.agents/skills-parked/`.

## User-level skills that override bundled ones

A skill at `~/.config/mimocode/skills/<name>/SKILL.md` wins over a bundled skill of
the same name. The loader keys skills by name and states the rule outright:

```ts
// User overrides always win: bundled must not overwrite non-bundled
if (isBundled && !existing.bundled) return
```

Bundled roots are scanned first and external roots second, so the user file replaces
the builtin rather than adding a second entry. `memory-search` is currently such an
override.

Consequence to state when it matters: the bundled copy is still extracted and still
rebuilt by every update, and the override shadows it at load time. An update cannot
undo an override. The cost is the reverse: upstream improvements to that skill are
masked until the override is merged by hand.

Since upstream `128adcb7` (#2840) discovery is no longer cached for the process
lifetime: the roots are rescanned at each turn boundary (`SystemPrompt.refreshSkills`
in `session/system.ts`), on `Command.list`/`get`, and on a `skill`/`skill_search`
name miss, with a `(path, mtime, size)` parse cache. A new or edited override
therefore shows up on the **next turn**, not the next session, and the catalog
arrives as a user-turn reminder rather than in the system prompt. Builtin
extraction still runs once per process, so the extracted copy is still rebuilt at
each start.

## Local patch series (custom merged PRs)

Unmerged upstream fixes this machine wants live in
`~/.local/share/mimo-main/patches/*.patch`, applied after the ff-only merge and
restored from HEAD afterwards. They cannot be commits on `main`: `update-mimo`
runs `merge --ff-only`, which refuses once `main` has local commits.

Each patch is re-tested against every new upstream commit and lands in one of
three states, shown by `update-mimo status` and `update-mimo check`:

| state | meaning |
|---|---|
| `apply` | not in the tree yet, applies cleanly, will be applied |
| `upstream` | already merged upstream, skipped (delete the file when this sticks) |
| `conflict` | neither applies nor is upstream — the update **aborts** rather than ship a build silently missing the fix |

The series is **37 patches** (2026-12-06). Artifact evidence is **not** uniform
across them, so each one carries its own state. Three states exist:
**marker-verified** (a string unique to the patch is found in both binaries),
**behaviourally verified** (the acceptance gate exercises it), and **unverified**.

The behavioural evidence is `~/.config/mimocode/scripts/acceptance-artifact.sh`, a
headless acceptance suite that runs both installed binaries under an isolated
`HOME` with `env -i` — nothing inherited, no network reachable — asserts redaction
on `debug config` and the other debug surfaces, checks the skill catalog, and
proves its own isolation: **34 checks and 5 notes** (2026-12-06), with `--self-test`
proving the suite can fail. `verify-local-mods.sh` calls it, so a gate that fails,
times out or is absent marks the credential patches unverified instead of passing
them.

Check 4b is the model-facing skill canary: it runs an isolated project against a
scripted provider and asserts the skills the agent can actually load — discovery,
origin, authorization, `disable_model_invocation`, body load, and the agent's real
tool path — so a `SKILL.md` that is present on disk but unreachable from the model
catalogue fails at a named stage instead of passing as discovery. It runs last in
the sequence because a canary session would otherwise disturb checks 11 and 13.
`--skills-self-test` exercises all ten nameable stages and proves each can go red;
it launches no artifact of its own.

| State | Patches |
|---|---|
| **marker-verified** (13) | 0005, 0008, 0009, 0010, 0015, 0017, 0021, 0023, 0024, 0028, 0029, 0030, 0033 |
| **behaviourally verified** (8) | 0011, 0012, 0013, 0014, 0018, 0020, 0032, 0034 |
| **test-only** (3, not a gap) | 0016, 0025, 0031 |
| **no artifact check** (13) | 0001, 0002, 0003, 0004, 0006, 0007, 0019, 0022, 0026, 0027, 0035, 0036, 0037 |

Thirteen patches have no unique string at all and no behavioural check, so a green
verifier is **not** evidence that every patch in the series reached both binaries.
Say which state a patch is in; never summarise the series as verified. A patch can
gain a marker cheaply: pick a literal only it introduces, prove the literal is
absent from the rollback copy, then add the probe to the verifier.

The verifier checks artifact parity per patch, in **both** artifacts: the main
`mimo.real`, and the `mimo-embedding` file that is the sibling of the launcher
`~/.local/bin/mimo-exp` symlinks to — not the symlink itself. Each patch is probed
by a marker string unique to it. A patch with no unique marker prints a `note`
line and is reported as unverified in the artifact; it does not count as a pass. A
marker must be proven unique against a pre-patch artifact before it is trusted:
`clientsecret` was proven that way (zero occurrences in the pre-patch experimental
artifact and in the rollback copy, one in each patched artifact), and `<redacted`
was rejected because it already occurs upstream.

Five gotchas, each already paid for once:

- **Never revert with `git apply --reverse`.** A multi-commit patch file (a PR
  series) edits lines its own earlier commit created, so the reverse fails
  partway and leaves new files behind. Revert by path: `git checkout --` for
  tracked paths, `rm -f` for added ones, both derived from `git apply --numstat`.
- **Tests under `packages/**` refuse to run from the repo root.** Run them with
  `env -C <repo>/packages/cli bun test ./test/...`, and strip the
  `packages/cli/` prefix from the paths.
- **A patch can conflict while `check` says `apply`.** `update-mimo check` tests the
  series in order on a detached worktree at `origin/main` — the same stacking the
  update performs, so an earlier patch's edits are already in the tree — falling
  back to `HEAD` only when that remote ref is absent, and it prints the base it
  used (`tested against origin/main`). Read the displayed `apply` / `upstream` /
  `conflict` states against that base, not against your checkout. The update applies
  the series to the merged tree, so a conflict can still surface after the merge
  ("neither applies nor is upstream; refusing to build"). Port it like this,
  without touching `main`:

  ```sh
  git switch -c port-0009                      # name it for the first patch you port
  for f in ~/.local/share/mimo-main/patches/*.patch; do
    git apply --3way "$f" || { echo "conflict in $f — resolve, commit, resume at the next patch"; break; }
    git add -A && git commit -m "port ${f##*/}"    # one commit per patch
  done
  git diff "$SHA_0009~1" "$SHA_0009" > /tmp/0009.patch   # SHA_0009 = that patch's commit
  git diff "$SHA_0010~1" "$SHA_0010" > /tmp/0010.patch
  env ~/.bun/bin/bun run typecheck
  env -C packages/cli ~/.bun/bin/bun test ./test/tool/actor-send.test.ts ./test/tool/actor-subagent-gating.test.ts ./test/tool/actor-args-coercion.test.ts
  git switch main && git branch -D port-0009
  ```

  Then copy the exported diffs over the patch files and re-run `update-mimo`.
- **`describeReadMedia` is gone.** Upstream `b24e577f` split media reading out of `read`
  into `read_image`/`read_audio`/`read_video` (`read-media.ts`, `media-kind.ts`) and the
  description now comes from those tools. Both `registry.ts` conflicts (patch 0005 and
  the experimental branch merge) resolve the same way: drop the `describeReadMedia`
  line, keep `actorToolVariant(input.agent) === "full" ? describeTask(...) : undefined`.
  Keeping the dead call compiles nowhere; the function is defined in neither tree.
- **Paths must be rebased.** PRs opened before the `packages/opencode` →
  `packages/cli` rename conflict on every file. Rewrite the prefix in the patch
  first (`sed 's|packages/opencode/|packages/cli/|g'`), then re-test; a patch
  that still conflicts after that has a real content conflict and needs porting.

## Gotchas added 2026-12-06 (from a real port of 0005/0007/0036)

- **The experimental build is a git WORKTREE of the main checkout.**
  `~/src/MiMo-Code-embedding-p0p1` is a worktree of `~/src/MiMo-Code-main` on branch
  `feat/native-embedding-p0p1`; `git log --all` in either sees both. Its "patches"
  are branch commits, not the patch series, so **a series port and the exp-branch
  merge are two independent conflicts on the same upstream commit** — fix both.
  A port done only for `update-mimo` leaves `update-mimo-exp update` to abort.
- **`update-mimo check` probes with plain `git apply`, not `--3way`.** A patch that
  needs three-way merging shows as `conflict` even though it ports cleanly. Before
  hand-porting, retry with `git apply --3way` in a scratch branch: 0005 and 0007
  looked blocked and were not. Only 0036 needed real decisions.
- **An nvm `bun` shim precedes the pin and breaks workspace commands.**
  `~/.nvm/versions/node/*/bin/bun` sits first on PATH and aborts
  `bun run --workspaces` with "Bun's postinstall script was not run". Any manual
  typecheck or test run needs `PATH="$HOME/.bun/bin:$PATH"`; the installers export
  it themselves, so only hand-run commands are affected.
- **15 tests under `packages/cli/test/tool/` fail on a pristine upstream
  `08a2313e`** (output plugins, `.env` read/write permissions, Exa toolset). Know
  the baseline before blaming a port: run the suite on unpatched `origin/main`.
- **Re-export EVERY patch after a port, not only the ported ones.** `git diff` on
  the new base produces a tighter file (34 of 37 shrank, e.g. 0001 240→203 lines,
  0008 922→875) while the meaning is unchanged; re-exporting all keeps the series
  consistent with the base it will be applied to. Three kept their size and only
  had their line anchors rebased.
- **Prove a re-export before trusting it**: apply all 37 with plain `git apply` to
  a scratch worktree at `origin/main` and compare the resulting tree hash with the
  port branch's. A mismatch means a patch lost a hunk in the re-export.
- **Back up the series before touching it**: the installer writes
  `~/.local/share/mimo-main/patches-<stamp>.bak/`, and that directory is the only
  copy of the pre-port diffs.
- **An upstream commit can rewrite the very lines a local patch adds.** `08a2313e`
  (#2895) shortened `MODEL_PARAM_DESCRIPTION` and rewrote the `actor models` output
  while 0036 edited both. The rule that worked: keep upstream's strings (its own
  test asserts them verbatim) and graft only the local functional change —
  never re-introduce the old wording, or the upstream test fails.

## The experimental branch carries local feature commits (2026-12-06)

The owner decided the harness plan applies to the **experimental build only**. Items 3, 4 and 5 of
`~/.config/mimocode/specs/implementation-plan-exp-build.md` are therefore **commits on
`feat/native-embedding-p0p1`**, not patches in the main series:

| item | what landed on the exp branch |
|---|---|
| 3 | actor terminal receipt: `actor/notification.ts`, `inbox/inbox.ts`, `inbox/controller.ts`, `tool/actor.ts` (+ `.txt`), and `actor status` projecting `delivery` |
| 4 | `/goal check=<id> -- <condition>`: `session/goal.ts`, `session/prompt.ts`; real exit codes, no judge request, deadline ends at process exit |
| 5 | shell/`exec` output caps: `tool/bash.ts`, `tool/tool-script.ts` (+ `.txt`), `tool/preview.ts`, `tool/truncate.ts` — 4 000 estimated-token default, 8 000 ceiling, raw-byte spill, terminal sink failure |

Consequences for the next update:

- `update-mimo-exp update` merges upstream into that branch, so a conflict is now possible in those
  files (2026-12-06: upstream `08a2313e` was already merged, so the first merge is clean). The main
  series and `update-mimo` are unaffected — `main` must stay clean and ff-only.
- The main build (`mimo.real`, `mimo-legacy`) does **not** have these features. Do not verify item 3,
  4 or 5 behaviour against `mimo-legacy` and call a difference a regression.
- Item 6's acceptance check 4b and item 1's probe run against both artifacts, but the feature
  behaviour they gate is exp-only.

### 2026-12-14: Codex gpt-6.2+ prompt-cache fix (new default exp build)

A measured GPT-6.2 cache defect was fixed and installed as the default exp build:
`build-561bbf57-cachefix` (`mimo-exp --version` = `0.0.0-embedding-experiment.561bbf57ed0f…`).

- The `codex-proxy` Chat translator hoists system/developer messages into top-level Responses
  `instructions`, which GPT-6.2 excludes from the reusable prefix (openai/codex#62312). The fix
  routes gpt-6.2+ models through `/v1/responses` (`api.npm` → `@ai-sdk/openai`) and sends a stable
  `session-id` affinity header so the proxy pins one account. Predicate `isCodexProxyCacheable`
  matches `major>6` or `6.x` with `minor>=2` — sol 6.2, astra 6.3, future models; 6.1/6.0
  (terra/luna) stay on Chat because they already cache `instructions`.
- Measured on two fresh sessions per arm: cache hit **0.00% (Chat) → 96.68% (Responses)**.
- Files: `packages/cli/src/provider/transform.ts` (predicate), `provider/provider.ts` (npm switch),
  `session/llm.ts` (session-id header), `test/provider/codex-proxy.test.ts`.
- **Branch caveat:** the fix and the 2026-12-13 context-opt work live on `feat/ctx-opt-integration`
  (merged from `feat/gpt62-cache-fix`), NOT `feat/native-embedding-p0p1`. `update-mimo-exp update`
  still merges upstream into `feat/native-embedding-p0p1` and builds from it, so it will **not**
  reproduce this build until those commits land on that branch or the build ref changes. Rollback:
  `ln -sfn ~/.local/share/mimo-embedding-experimental/build-281bf495-ctxopt/mimo-embedding-experiment ~/.local/bin/mimo-exp`.

Local surfaces outside the checkout that an update cannot reach and must not lose:

| surface | what it is |
|---|---|
| `~/.config/mimocode/plugins/harness-tools.ts` | `scratch` (put/get/drop) and `activity` tools. **Auto-discovered** — `ConfigPlugin.load(dir)` globs `{plugin,plugins}/*.{ts,js}` in every config dir, so there is no `mimocode.jsonc` entry to add or preserve |
| `~/.config/mimocode/scripts/mcp-cache-probe.py` | MCP request-prefix probe: five wire criteria per artifact, plus `--lock-self-test` for its own lock mechanics |
| `~/.config/mimocode/scripts/tests/test_harness_tools.py` | drives the plugin through both installed artifacts (`--case scratch`, `--case activity`) |
| `~/.config/mimocode/goal-checks/` | executables `/goal check=<id>` resolves; `example` ships as a fixture |
| `~/.local/state/harness-artifact-runs.lock` / `.log` | host-wide serialization for artifact runs (see the gotchas) |

## Artifact-run lock: how to run a gate without starving the machine

Any check that launches `mimo-exp`/`mimo-legacy` contends for one host-wide lock,
`~/.local/state/harness-artifact-runs.lock`. Rules learned the hard way on 2026-12-06:

- **Bound the payload inside the lock**: `flock -w 1800 -E 77 <lock> -c 'timeout 900 <cmd>'`. An
  unbounded payload whose parent dies leaves the lock held forever and every actor deadlocks.
- **Never wrap a self-locking tool in an outer `flock`.** `test_harness_tools.py` takes its own
  case-scoped lock (`--locked`); an outer `flock` makes the inner one wait on the outer holder — a
  self-deadlock until the outer timeout fires. Run it bare.
- `mcp-cache-probe.py` takes its own in-process `fcntl.flock` (exit 4 on timeout) and detects a
  genuine ancestor `flock` holder by parsing flock's operand grammar — it must not re-acquire, and it
  must not be fooled by the lock path appearing as some other argument.
- Kill only PIDs you recorded yourself. Matching `mimo-embedding serve` by pattern kills a peer's
  server: `mimo run` auto-spawns with `--hostname 127.0.0.1`, a probe's own `serve` does not.

## What an update actually does

1. Preflight: checkout exists, ext4, origin is `XiaomiMiMo/MiMo-Code`, branch
   `main`, Bun is exactly 1.3.14, working tree clean. Any failure aborts before
   touching anything.
2. `git fetch origin main` + `git merge --ff-only origin/main`.
3. Injects the `/codex-run` pointer into
   `packages/cli/src/skill/builtin/.bundle/codex/SKILL.md` (the build input).
4. Prunes `pruned_skill_names` from `packages/cli/src/skill/builtin/.bundle/`.
5. Applies the local patch series.
6. `bun ci`, `bun run typecheck`, `bun run build:local`.
7. Verifies the artifact is a Linux x86-64 ELF **and** contains the codex
   pointer; fails closed otherwise.
8. Runs the tests the local patches add, from `packages/cli`.
9. Smoke-tests it under an isolated `MIMOCODE_HOME` (`--version`, `--help`,
   `debug skill`).
10. Saves the current binary as the rollback copy, installs atomically, records
    the new state, then removes the extracted copies of the pruned skills, and
    reverts the skill patch, the prune and the patch series.

A failed run never leaves a half-installed binary: install happens last, and the
trap reverts the skill patch, the prune and the patch series on every exit path.

## Replacing the binary while an agent is running is safe

`install_atomic` uses `mv -fT`, which swaps the directory entry. A running
process keeps its original inode, so it continues on the old code untouched.
Confirm with:

```bash
ls -l /proc/<pid>/exe      # shows ".../mimo (deleted)" for the running process
ls -i ~/.local/bin/mimo.real   # new inode
```

Consequence to state plainly: **the running agent does not get the new build.**
Features and fixes apply on the next launch.

## Why the codex skill is patched at build time

`InstallationLocal` is true for a local build, which skips the `.extracted`
marker short-circuit in `packages/cli/src/skill/builtin/extract.ts`. The whole
bundled-skill tree is therefore re-extracted into
`~/.local/share/mimocode/builtin_skills/local/skills/` on **every launch**.
Patching that extracted copy is pointless — it is overwritten at the next start.
The patch belongs in the build input, and it must be inserted **after** the YAML
frontmatter or skill metadata parsing breaks.

## Clearing a refusal

| Refusal | Fix |
|---|---|
| dirty checkout | Commit or stash the user's work. Never `git checkout .` or reset — ask first. Leftover codex/patch-series edits are reverted by the script and never block. |
| patch conflict | The patch series no longer applies and is not upstream. Port it or delete the file; the update refuses until then. |
| not ext4 | The checkout must move to an ext4 filesystem; the script refuses by design. |
| not on `main` | `git -C /home/spooky/src/MiMo-Code-main switch main`. |
| Bun mismatch | Reinstall Bun 1.3.14 or point `MIMO_BUN_BIN` at it. |
| lock held | Another update is running; wait or investigate the process. |
| smoke test failed | Read the log path printed on failure; the installed binary is unchanged. |
| verifier FAIL after an update | The named item was lost. For a skill deletion, re-check `PRUNED` and the three copies it guards — a drift is the usual cause; for a patch, `update-mimo status`; for an override or hook, restore from `~/.config/mimocode/`. Do not report the update as complete while it is red. |

## Footgun: `mimo upgrade`

`mimo upgrade` is the **official release** path. It installs a released binary
over the custom build and bypasses the rollback slot. Do not run it on this
machine. If it happens, `update-mimo` rebuilds from the checkout, and
`update-mimo rollback` restores the saved copy — but neither restores a build the
script never saved. `verify-local-mods.sh` is how you tell whether an accidental
release install actually cost anything.

## Reporting

After an update, report: the installed commit, whether checks passed, the
verifier result, the log path, the rollback command, and that the change takes
effect on the next launch. After `check`, report the commit count and a short
grouping of what changed — not the raw `git log`.