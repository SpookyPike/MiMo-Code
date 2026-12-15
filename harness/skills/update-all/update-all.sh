#!/usr/bin/env bash
# update-all — updates everything installed that can be updated without a reboot
# and without dropping the live session. Never reboots, never force-restarts services.
#
# Never touches: nvidia drivers, tailscale (session transport), mimo / mimo-exp.
# Docker is updated, then every container that was running is brought back up.
set -uo pipefail

DRY=0; ONLY=""; SKIP=""
LOG_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/update-all"
LOG="$LOG_DIR/last.log"
mkdir -p "$LOG_DIR"

# --- the only place where a mistake is expensive ------------------------------
# apt: hold the nvidia stack, the session transport (tailscale), the mimo install,
# the CUDA toolkit (a metapackage upgrade pulls ~3.8 GB / 63 new packages and moves
# the stack torch links against) and the kernel (apt-mark already pins it, and
# nvidia-dkms is pinned too, so a new kernel would boot without a GPU module).
# `libnvidia-*` and `xserver-xorg-video-nvidia-*` are held by name because the
# installed userspace driver is a local build (`+frl1505.2`) and `^nvidia` does not
# match them: upgrading them swaps the FRL build for stock Ubuntu while nvidia-dkms
# stays local, and a later Ubuntu driver bump would then split module from userspace.
# Packages already on `apt-mark hold` are filtered out as well, so the local policy wins.
APT_HOLD='^(nvidia|libnvidia|libnvoptix|libxnvctrl|xserver-xorg-video-nvidia|tailscale|mimo|mimo-exp|cuda-|linux-image|linux-headers|linux-modules|linux-generic)'
# pip: torch and the cuda stack break when one leg moves, so the whole family is held.
# mpmath is pinned because sympy declares mpmath<1.4: upgrading it leaves the venv
# with a requirement its own metadata calls unsatisfiable (`pip check` reports it).
PIP_HOLD='^(nvidia|torch|torchvision|torchaudio|tensorflow|jax|jaxlib|vllm|triton|flash[-_]attn|cupy|cuda|mpmath)'

STATUS=()
note() {
  local g=$1 st=$2 n=$3
  if (( DRY )); then
    [[ $n == updated ]] && n="to update"
    [[ $st == OK ]] && st=CHECK
  fi
  STATUS+=("$g|$st|$n")
}
head_group() { printf '\n=== %s ===\n' "$1"; }

want() {
  local g=$1
  [[ -n $ONLY && ",$ONLY," != *",$g,"* ]] && return 1
  [[ -n $SKIP && ",$SKIP," == *",$g,"* ]] && return 1
  return 0
}

run() { # run <cmd...> — logs, and respects --check
  if (( DRY )); then printf '  [check] %s\n' "$*"; return 0; fi
  printf '  $ %s\n' "$*"
  "$@" 2>&1 | tee -a "$LOG"
  return "${PIPESTATUS[0]}"
}

self_test() {
  local s held kept ph
  s=$'nvidia-driver-615\ntailscale\ndocker-ce\ncontainerd.io\ncuda-toolkit\nlinux-image-generic-hwe-26.04\nfirefox\ngoogle-chrome-stable'
  held=$(grep -E "$APT_HOLD" <<<"$s" | tr '\n' ' ')
  kept=$(grep -vE "$APT_HOLD" <<<"$s" | tr '\n' ' ')
  [[ $held == *nvidia-driver-615* && $held == *tailscale* && $held == *cuda-toolkit* && $held == *linux-image* ]] \
    || { echo "FAIL apt hold: $held"; return 1; }
  [[ $kept == *firefox* && $kept == *docker-ce* && $kept == *containerd.io* && $kept != *nvidia* ]] \
    || { echo "FAIL apt keep: $kept"; return 1; }
  s=$'torch\nnumpy\nnvidia-cuda-runtime-cu12\nruff'
  ph=$(grep -E "$PIP_HOLD" <<<"$s" | tr '\n' ' ')
  [[ $ph == *torch* && $ph == *nvidia* && $ph != *numpy* && $ph != *ruff* ]] \
    || { echo "FAIL pip hold: $ph"; return 1; }
  echo "self-test OK"
}

# --- groups -------------------------------------------------------------------

g_apt() {
  want apt || return 0
  head_group "apt (system packages)"
  run sudo apt-get update -qq || { note apt FAIL "apt-get update"; return; }
  local all held pkgs localhold sim newpkgs
  localhold=$(apt-mark showhold 2>/dev/null | tr '\n' '|' | sed 's/|$//')
  all=$(apt list --upgradable 2>/dev/null | tail -n +2 | cut -d/ -f1 | sort -u)
  [[ -z $all ]] && { note apt OK "up to date"; return; }
  held=$(grep -E "$APT_HOLD" <<<"$all" | tr '\n' ' ')
  [[ -n $localhold ]] && held+="$(grep -xE "$localhold" <<<"$all" | tr '\n' ' ')"
  pkgs=$( { grep -vE "$APT_HOLD" <<<"$all"; } | { [[ -n $localhold ]] && grep -vxE "$localhold" || cat; } | sort -u | tr '\n' ' ')
  [[ -n ${held// /} ]] && echo "  held: $(tr ' ' '\n' <<<"$held" | sort -u | tr '\n' ' ')"
  [[ -z ${pkgs// /} ]] && { note apt OK "held packages only"; return; }
  echo "  upgrading: $(wc -w <<<"$pkgs")"

  # a metapackage can silently drag in dozens of new packages: check before applying
  sim=$(DEBIAN_FRONTEND=noninteractive apt-get -s install --only-upgrade $pkgs 2>&1)
  newpkgs=$(sed -n 's/.*, \([0-9]\+\) newly installed.*/\1/p' <<<"$sim" | head -1)
  if [[ ${newpkgs:-0} -gt 20 ]]; then
    printf '%s\n' "$sim" | tail -40 >>"$LOG"
    note apt FAIL "would pull ${newpkgs} new packages, aborted"
    return
  fi

  DEBIAN_FRONTEND=noninteractive run sudo apt-get install -y --only-upgrade \
    -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold $pkgs \
    || { note apt FAIL "apt-get install"; return; }
  note apt OK "$(wc -w <<<"$pkgs") packages"
}

g_docker() {
  want docker || return 0
  head_group "docker (bring containers back up)"
  command -v docker >/dev/null || { note docker SKIP "no docker"; return; }
  if (( DRY )); then
    printf '  [check] would start: %s\n' "$(tr '\n' ' ' <<<"${DOCKER_BEFORE:-nothing was running}")"
    note docker SKIP "check"
    return
  fi
  local i up=0 n
  for i in $(seq 1 30); do docker info >/dev/null 2>&1 && { up=1; break; }; sleep 1; done
  if (( !up )); then
    echo "  daemon not responding, trying systemctl start docker"
    sudo systemctl start docker
    for i in $(seq 1 30); do docker info >/dev/null 2>&1 && { up=1; break; }; sleep 1; done
  fi
  (( up )) || { note docker FAIL "daemon did not come up"; return; }

  local missing=()
  while read -r n; do
    [[ -z $n ]] && continue
    docker ps --format '{{.Names}}' | grep -qx "$n" || missing+=("$n")
  done <<<"${DOCKER_BEFORE:-}"

  if ((${#missing[@]})); then
    echo "  starting: ${missing[*]}"
    run docker start "${missing[@]}" || { note docker FAIL "docker start"; return; }
  fi

  # wait for healthy where a healthcheck exists (ix memory-layer, arangodb)
  local deadline=$((SECONDS + 90)) hc bad
  while (( SECONDS < deadline )); do
    bad=0
    for n in $(docker ps --format '{{.Names}}'); do
      hc=$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{end}}' "$n" 2>/dev/null)
      [[ -n $hc && $hc != healthy ]] && bad=1
    done
    (( bad )) || break
    sleep 3
  done

  # searxng has no healthcheck, probe its port instead
  local warn=""
  if docker ps --format '{{.Names}}' | grep -qx searxng; then
    for i in $(seq 1 20); do
      curl -sf -o /dev/null --max-time 3 http://127.0.0.1:8888/ && break
      sleep 2
    done
    curl -sf -o /dev/null --max-time 3 http://127.0.0.1:8888/ || warn=" (searxng not answering on 8888)"
  fi

  docker ps --format '  {{.Names}} {{.Status}}'
  if [[ -n $warn ]]; then note docker WARN "running: $(docker ps -q | wc -l)$warn"
  else note docker OK "running: $(docker ps -q | wc -l)"; fi
}

g_snap() {
  want snap || return 0
  head_group "snap"
  command -v snap >/dev/null || { note snap SKIP "no snap"; return; }
  local list; list=$(timeout 60 snap refresh --list 2>/dev/null | tail -n +2)
  [[ -z ${list// /} ]] && { note snap OK "up to date"; return; }
  echo "$list"
  run sudo snap refresh || { note snap FAIL "snap refresh"; return; }
  note snap OK "updated"
}

g_flatpak() {
  want flatpak || return 0
  head_group "flatpak"
  command -v flatpak >/dev/null || { note flatpak SKIP "no flatpak"; return; }
  local ups; ups=$(timeout 90 flatpak remote-ls --updates --columns=application 2>/dev/null)
  [[ -z ${ups// /} ]] && { note flatpak OK "up to date"; return; }
  echo "$ups"
  run timeout 900 flatpak update -y --noninteractive || { note flatpak FAIL "flatpak update"; return; }
  note flatpak OK "updated"
}

g_uv() {
  want uv || return 0
  head_group "uv tools (ruff, bandit, semgrep, ty, repowise, ...)"
  command -v uv >/dev/null || { note uv SKIP "no uv"; return; }
  local out; out=$(timeout 120 uv tool list --outdated 2>&1)
  [[ -z ${out// /} ]] && { note uv OK "up to date"; return; }
  echo "$out"
  run uv tool upgrade --all || { note uv FAIL "uv tool upgrade"; return; }
  note uv OK "updated"
}

g_pipx() {
  want pipx || return 0
  head_group "pipx"
  command -v pipx >/dev/null || { note pipx SKIP "no pipx"; return; }
  [[ -z $(pipx list --short 2>/dev/null) ]] && { note pipx OK "empty"; return; }
  run pipx upgrade-all || { note pipx FAIL "pipx upgrade-all"; return; }
  note pipx OK "updated"
}

g_pip() {
  want pip || return 0
  head_group "pip (venv /opt/science-python)"
  local V=/opt/science-python
  [[ -x $V/bin/pip ]] || { note pip SKIP "no venv"; return; }
  local out keep held
  out=$(timeout 180 $V/bin/pip list --outdated --format=columns 2>/dev/null | tail -n +3 | awk '{print $1}')
  [[ -z $out ]] && { note pip OK "up to date"; return; }
  held=$(grep -E "$PIP_HOLD" <<<"$out" | tr '\n' ' ')
  keep=$(grep -vE "$PIP_HOLD" <<<"$out" | tr '\n' ' ')
  [[ -n $held ]] && echo "  held: $held"
  [[ -z ${keep// /} ]] && { note pip OK "held packages only"; return; }
  echo "  upgrading: $(wc -w <<<"$keep")"
  run $V/bin/pip install -q --upgrade $keep || { note pip FAIL "pip install"; return; }
  # a blind upgrade can leave a broken pair (sympy pinned mpmath<1.4 while mpmath moved)
  local pc; pc=$($V/bin/pip check 2>&1)
  if [[ $pc != *"No broken requirements"* ]]; then
    printf '%s\n' "$pc" >>"$LOG"
    note pip WARN "conflicts: $(head -1 <<<"$pc")"
    return
  fi
  note pip OK "$(wc -w <<<"$keep") packages"
}

g_npm() {
  want npm || return 0
  head_group "npm -g"
  command -v npm >/dev/null || { note npm SKIP "no npm"; return; }
  local names; names=$(npm outdated -g --json 2>/dev/null | python3 -c '
import json,sys
try: d=json.load(sys.stdin)
except Exception: sys.exit(0)
for k,v in d.items(): print(k, v.get("current"), "->", v.get("latest"))' 2>/dev/null)
  [[ -z $names ]] && { note npm OK "up to date"; return; }
  echo "$names"
  local failed=0
  while read -r name cur arrow latest; do
    run npm install -g "$name@latest" || failed=$((failed+1))
  done <<<"$names"
  (( failed )) && note npm FAIL "$failed failed" || note npm OK "$(wc -l <<<"$names") packages"
}

g_pnpm() {
  want pnpm || return 0
  head_group "pnpm -g"
  command -v pnpm >/dev/null || { note pnpm SKIP "no pnpm"; return; }
  local out; out=$(timeout 120 pnpm outdated -g 2>/dev/null)
  [[ -z ${out// /} ]] && { note pnpm OK "up to date"; return; }
  echo "$out"
  run pnpm update -g --latest || { note pnpm FAIL "pnpm update"; return; }
  note pnpm OK "updated"
}

g_bun() {
  want bun || return 0
  head_group "bun -g"
  command -v bun >/dev/null || { note bun SKIP "no bun"; return; }
  local out; out=$(timeout 120 bun pm ls -g 2>/dev/null | tail -n +2)
  [[ -z ${out// /} ]] && { note bun OK "empty"; return; }
  run bun update -g || { note bun FAIL "bun update"; return; }
  note bun OK "updated"
}

g_yarn() {
  want yarn || return 0
  head_group "yarn global"
  command -v yarn >/dev/null || { note yarn SKIP "no yarn"; return; }
  local out; out=$(timeout 120 yarn global list --depth=0 2>/dev/null | grep -c '"')
  (( out == 0 )) && { note yarn OK "empty"; return; }
  run yarn global upgrade --latest || { note yarn FAIL "yarn global upgrade"; return; }
  note yarn OK "updated"
}

g_rustup() {
  want rustup || return 0
  head_group "rustup"
  command -v rustup >/dev/null || { note rustup SKIP "no rustup"; return; }
  run rustup update || { note rustup FAIL "rustup update"; return; }
  note rustup OK "updated"
}

g_cargo() {
  want cargo || return 0
  head_group "cargo install"
  command -v cargo >/dev/null || { note cargo SKIP "no cargo"; return; }
  if ! command -v cargo-install-update >/dev/null; then
    note cargo SKIP "cargo-update missing (cargo install cargo-update)"
    return
  fi
  run cargo install-update -a || { note cargo FAIL "cargo install-update"; return; }
  note cargo OK "updated"
}

g_ix() {
  want ix || return 0
  head_group "ix"
  command -v ix >/dev/null || { note ix SKIP "no ix"; return; }
  run ix upgrade || { note ix FAIL "ix upgrade"; return; }
  note ix OK "updated"
}

# --- report -------------------------------------------------------------------

report() {
  printf '\n=== SUMMARY ===\n'
  printf '%-8s %-5s %s\n' GROUP STATE NOTE
  local line g st n
  for line in "${STATUS[@]:-}"; do
    [[ -z $line ]] && continue
    IFS='|' read -r g st n <<<"$line"
    printf '%-8s %-5s %s\n' "$g" "$st" "$n"
  done
  echo
  echo "held: nvidia drivers, cuda-toolkit, kernel, tailscale, mimo, mimo-exp (+ anything on apt-mark hold)"
  if [[ -f /var/run/reboot-required ]]; then
    echo "reboot required: $(tr '\n' ' ' </var/run/reboot-required.pkgs 2>/dev/null) — not rebooting"
  fi
  local newest; newest=$(ls /boot/vmlinuz-* 2>/dev/null | sort -V | tail -1 | sed 's#.*/vmlinuz-##')
  if [[ -n ${newest:-} && $newest != "$(uname -r)" ]]; then
    echo "kernel in /boot: $newest, running: $(uname -r) — takes effect after reboot"
    echo "note: nvidia-dkms was held, its module is built for the running kernel only"
  fi
  echo "log: $LOG"
  [[ ${STATUS[*]:-} == *"|FAIL|"* ]] && return 1 || return 0
}

usage() {
  cat <<'EOF'
update-all — updates everything that can be updated without a reboot or losing the session.

  update-all                 update everything
  update-all -n|--check      only show what would be updated
  update-all --only apt,uv   only these groups
  update-all --skip pip      everything except these
  update-all --self-test     verify the hold filters

Groups: apt docker snap flatpak uv pipx pip npm pnpm bun yarn rustup cargo ix
Never touches nvidia, tailscale, mimo, mimo-exp. Never reboots.
EOF
}

main() {
  while (($#)); do
    case $1 in
      -n|--check|--dry-run) DRY=1 ;;
      --only) ONLY=${2:-}; shift ;;
      --skip) SKIP=${2:-}; shift ;;
      --self-test) self_test; exit $? ;;
      -h|--help) usage; exit 0 ;;
      *) echo "unknown argument: $1" >&2; usage; exit 2 ;;
    esac
    shift
  done

  : >"$LOG"
  {
    echo "update-all $(date -Is) dry=$DRY only=$ONLY skip=$SKIP"
    echo "host=$(hostname) kernel=$(uname -r) free=$(df -h / | awk 'NR==2{print $4}')"
  } >>"$LOG"
  (( DRY )) && echo "check mode, nothing will change"

  # capture what is running before apt can restart the docker daemon
  DOCKER_BEFORE=""
  command -v docker >/dev/null && DOCKER_BEFORE=$(docker ps --format '{{.Names}}' 2>/dev/null)

  g_apt; g_docker; g_snap; g_flatpak; g_uv; g_pipx; g_pip
  g_npm; g_pnpm; g_bun; g_yarn; g_rustup; g_cargo; g_ix

  report
}

main "$@"