---
name: "update-all"
description: "Use when the user asks to update, upgrade or check everything installed on this machine — 'update all', 'update everything', 'what's outdated', 'update my packages', 'update ruff/ix/bandit', 'update system packages', 'update browsers', 'update-all'. Runs the `update-all` CLI, which upgrades apt/snap/flatpak, uv tools, pipx, the science-python venv, npm/pnpm/bun/yarn globals, rustup/cargo and ix in one pass, restarts the docker containers it stopped, and never reboots. Holds back nvidia drivers, tailscale and mimo/mimo-exp by design."
---

# update-all

One bash script, one symlink, no daemon:

| Fact | Value |
|---|---|
| Source | `~/.config/mimocode/skills/update-all/update-all.sh` |
| CLI | `~/.local/bin/update-all` → symlink to the script |
| Log | `~/.local/state/update-all/last.log` (truncated each run) |
| Self-check | `update-all --self-test` (verifies the hold filters) |

## Two-step flow

Always run `--check` first and show the user the summary, then apply. Applying moves
40+ system packages, 30 venv packages and 9 npm globals on a typical run.

```sh
update-all --check          # nothing changes, prints what would
update-all                  # applies
update-all --only apt,uv    # narrow
update-all --skip pip       # everything except the risky group
```

## Groups

| Group | Command | Covers |
|---|---|---|
| `apt` | `apt-get install -y --only-upgrade <filtered>` | system packages, kernel, google-chrome, docker, spotify, postgres clients |
| `docker` | daemon wait, then `docker start <missing>` | the three containers (ix memory-layer, searxng, arangodb) |
| `snap` | `snap refresh` | firefox, core24 |
| `flatpak` | `flatpak update -y` | flathub apps |
| `uv` | `uv tool upgrade --all` | ruff, bandit, semgrep, ty, zizmor, repowise, scalene, py-spy, pip-audit, pre-commit |
| `pipx` | `pipx upgrade-all` | currently empty on this box |
| `pip` | `pip install -U <filtered>` | the `/opt/science-python` venv (user-owned, no sudo) |
| `npm` | `npm i -g <name>@latest` per outdated pkg | agent-browser, oxlint, oxfmt, knip, ast-grep, mcp-searxng, typescript-language-server, npm itself |
| `pnpm` `bun` `yarn` | `update -g --latest` | empty on this box, kept for parity |
| `rustup` | `rustup update` | toolchain |
| `cargo` | `cargo install-update -a` | skipped until `cargo install cargo-update` is run once |
| `ix` | `ix upgrade` | the ix CLI itself |

Browsers need no own group: chrome rides `apt`, firefox rides `snap`, and the
playwright chromium builds under `~/.cache/ms-playwright` come with the
`agent-browser` npm package.

## Held on purpose

`APT_HOLD='^(nvidia|libnvidia|libnvoptix|libxnvctrl|xserver-xorg-video-nvidia|tailscale|mimo|mimo-exp|cuda-|linux-image|linux-headers|linux-modules|linux-generic)'`
`PIP_HOLD='^(nvidia|torch|torchvision|torchaudio|tensorflow|jax|jaxlib|vllm|triton|flash[-_]attn|cupy|cuda|mpmath)'`

- **nvidia** — the driver stack is pinned deliberately, and on this box it is a
  local build (`615.78.08-…+frl1505.2`, the HDMI FRL patch). Note the trap: with the
  driver held and the kernel allowed to move, a newly installed kernel has no
  `nvidia` module built for it. The running kernel is fine; after the next reboot
  the GPU may come up without a driver. Fix is `sudo dkms autoinstall` or an
  intentional driver update, never a reboot into the new kernel on autopilot.
  `^nvidia` does **not** match `libnvidia-*` or `xserver-xorg-video-nvidia-*`, so
  those are named explicitly: without them apt offers the stock Ubuntu userspace
  libs while `nvidia-dkms` stays local, and a later driver bump splits module from
  userspace. `/etc/apt/preferences.d/nvidia-frl-experiment` is documentation only —
  the pinned version is not in any source, so the `apt-mark hold` entries do the work.
- **tailscale** — the transport this session runs over. A refresh restarts
  `tailscaled` and can drop the connection mid-run.
- **mimo / mimo-exp** — updated by `update-mimo`, not by a package manager. See the
  `mimo-update` skill.
- **pip torch/cuda family** — upgrading one leg of that stack breaks the rest.

## Guarantees

- Never reboots. Reports `/var/run/reboot-required` and the gap between the kernel
  in `/boot` and the running one instead.
- apt runs `--only-upgrade`: it cannot install a new package or remove one.
  `--force-confdef --force-confold` keeps existing config files (sshd, tailscale).
- Docker containers that were running before the run are started again afterwards,
  healthchecks are awaited, and searxng is probed on `127.0.0.1:8888`.
- Exit code is non-zero if any group reports `FAIL`.

## Known disruption

Upgrading `docker-ce`/`containerd.io` restarts the daemon, so the ix and searxng
MCP backends blip. The `docker` group waits for them, but an MCP tool call issued
during the run can still fail. Run this when no MCP-dependent work is in flight.

## Adding a group

Write `g_<name>()`, guard it with `want <name> || return 0`, use `run <cmd...>` so
`--check` and the log keep working, and end with one `note <name> OK|FAIL|SKIP <text>`.
Then add the name to the `main` call list and to `usage`.