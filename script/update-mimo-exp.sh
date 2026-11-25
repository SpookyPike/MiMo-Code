#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'USAGE'
Usage: update-mimo-exp.sh [status|check|update]

status  Show the local experimental branch, upstream tracking point, and mimo-exp link.
check   Fetch upstream main and report whether the experimental branch is behind.
update  Merge upstream main into the existing experimental branch, build a new artifact,
        validate it, then atomically replace only the mimo-exp link.

The commands also accept --status, --check, and --update.
With no argument, update is performed.

  --tests      also run the pre-build suite (test script, typecheck, regression tests)
  --no-tests   skip it (default)

Environment overrides for maintainers and isolated tests:
  MIMO_EXP_REMOTE, MIMO_EXP_UPSTREAM_BRANCH, MIMO_EXP_BRANCH
  MIMO_EXP_LINK, MIMO_EXP_ARTIFACT_ROOT
  MIMO_EXP_BUILD_SCRIPT, MIMO_EXP_TEST_SCRIPT
  MIMO_EXP_BUN_BIN, MIMO_EXP_TYPECHECK_COMMAND, MIMO_EXP_REGRESSION_COMMAND
USAGE
}

fail() { printf 'update-mimo-exp: %s\n' "$*" >&2; exit 1; }

command_name=""
run_checks=0
rest=()
for arg in "$@"; do
  case "$arg" in
    --tests) run_checks=1 ;;
    --no-tests) run_checks=0 ;;
    *) rest+=("$arg") ;;
  esac
done
set -- ${rest[@]+"${rest[@]}"}
command_name="${1:-}"
[[ $# -le 1 ]] || { usage >&2; exit 2; }
[[ -n "$command_name" ]] || command_name=update
case "$command_name" in --status) command_name=status ;; --check) command_name=check ;; --update) command_name=update ;; esac
case "$command_name" in status|check|update) ;; -h|--help) usage; exit 0 ;; *) usage >&2; exit 2 ;; esac

source_path="${BASH_SOURCE[0]}"
if [[ "$source_path" != /* ]]; then source_path="$(pwd -P)/$source_path"; fi
while [[ -L "$source_path" ]]; do
  source_parent="$(cd -- "$(dirname -- "$source_path")" && pwd -P)"
  source_target="$(readlink "$source_path")"
  if [[ "$source_target" == /* ]]; then source_path="$source_target"; else source_path="$source_parent/$source_target"; fi
done
script_dir="$(cd -- "$(dirname -- "$source_path")" && pwd -P)"
repo="$(git -C "$script_dir" rev-parse --show-toplevel 2>/dev/null)" || fail 'not inside a Git checkout'
remote="${MIMO_EXP_REMOTE:-origin}"
upstream_branch="${MIMO_EXP_UPSTREAM_BRANCH:-main}"
branch="${MIMO_EXP_BRANCH:-feat/native-embedding-p0p1}"
remote_ref="refs/remotes/$remote/$upstream_branch"
link="${MIMO_EXP_LINK:-$HOME/.local/bin/mimo-exp}"
artifact_root="${MIMO_EXP_ARTIFACT_ROOT:-$HOME/.local/share/mimo-embedding-experimental}"
build_script="${MIMO_EXP_BUILD_SCRIPT:-$repo/script/build-embedding-experiment.sh}"
test_script="${MIMO_EXP_TEST_SCRIPT:-$repo/script/test-embedding-experiment.sh}"
bun_bin="${MIMO_EXP_BUN_BIN:-${MIMO_BUN_BIN:-$HOME/.bun/bin/bun}}"
typecheck_command="${MIMO_EXP_TYPECHECK_COMMAND:-}"
regression_command="${MIMO_EXP_REGRESSION_COMMAND:-}"

# Bundled skills the artifact must not carry. The build script prunes them from
# the build input, but extraction has no prune step, so an extracted copy under
# ~/.local/share/mimocode/builtin_skills/*/skills/<name> keeps being served until
# it is deleted. Keep this identical to PRUNED_SKILLS in
# script/build-embedding-experiment.sh and pruned_skill_names in update-mimo;
# prune_extracted_skills removes the stale copies after a successful install.
# MIMO_PRUNE_DRY_RUN=1 prints what would go instead of removing it.
pruned_skill_names=(claude-code grok-build modern-python-toolchain loop mate sales
  data-analytics product-design html-to-video-pipeline learn-everything)
prune_extracted_skills() {
  local name root
  for name in "${pruned_skill_names[@]}"; do
    for root in "$HOME"/.local/share/mimocode/builtin_skills/*/skills/"$name"; do
      [[ -d "$root" ]] || continue
      if [[ ${MIMO_PRUNE_DRY_RUN:-0} == 1 ]]; then
        printf 'Would remove extracted pruned skill %s: %s\n' "$name" "$root"
        continue
      fi
      rm -rf -- "$root"
      printf 'Removed extracted pruned skill %s: %s\n' "$name" "$root"
    done
  done
}

[[ "$remote" =~ ^[A-Za-z0-9._/-]+$ && "$upstream_branch" =~ ^[A-Za-z0-9._/-]+$ ]] || fail 'invalid remote or upstream branch name'
[[ "$link" = /* && "$artifact_root" = /* ]] || fail 'link and artifact root must be absolute paths'
[[ "$(basename -- "$link")" == mimo-exp ]] || fail 'the target link must be named mimo-exp'
[[ "$link" != "$HOME/.local/bin/mimo" && "$link" != "$HOME/.local/bin/mimo.real" ]] || fail 'refusing to target the production mimo command'

current_branch() { git -C "$repo" branch --show-current; }
branch_guard() {
  local current
  current="$(current_branch)"
  [[ "$current" == "$branch" ]] || fail "expected existing branch '$branch', found '${current:-detached HEAD}'"
}
dirty_guard() {
  local unmerged
  unmerged="$(git -C "$repo" ls-files -u)"
  [[ -z "$unmerged" ]] || fail 'index has unresolved conflicts; resolve them before updating'
  git -C "$repo" diff-index --quiet HEAD -- || fail 'tracked files have changes; commit or revert them before updating'
  [[ ! -d "$(git -C "$repo" rev-parse --git-path rebase-merge)" && ! -d "$(git -C "$repo" rev-parse --git-path rebase-apply)" ]] || fail 'a rebase is already in progress'
}
fetch_upstream() {
  git -C "$repo" fetch --no-tags "$remote" "+refs/heads/$upstream_branch:$remote_ref"
}
show_relation() {
  local counts ahead behind
  counts="$(git -C "$repo" rev-list --left-right --count "HEAD...$remote_ref")"
  read -r ahead behind <<<"$counts"
  printf 'Branch: %s\nUpstream: %s/%s (%s)\nAhead: %s\nBehind: %s\n' \
    "$(current_branch)" "$remote" "$upstream_branch" \
    "$(git -C "$repo" rev-parse --short "$remote_ref")" "$ahead" "$behind"
}

if [[ "$command_name" == status ]]; then
  branch_guard
  printf 'Branch: %s\nHEAD: %s\n' "$branch" "$(git -C "$repo" rev-parse --short HEAD)"
  if git -C "$repo" diff-index --quiet HEAD --; then printf 'Tracked files: clean\n'; else printf 'Tracked files: modified\n'; fi
  untracked_count="$(git -C "$repo" ls-files --others --exclude-standard | wc -l | tr -d ' ')"
  printf 'Untracked files: %s (preserved)\n' "$untracked_count"
  if git -C "$repo" show-ref --verify --quiet "$remote_ref"; then show_relation; else printf 'Upstream: not fetched (%s/%s)\n' "$remote" "$upstream_branch"; fi
  if [[ -L "$link" ]]; then printf 'mimo-exp: %s\n' "$(readlink "$link")"; elif [[ -e "$link" ]]; then printf 'mimo-exp: occupied by a non-symlink\n'; else printf 'mimo-exp: not installed\n'; fi
  exit 0
fi

branch_guard
dirty_guard
git -C "$repo" remote get-url "$remote" >/dev/null 2>&1 || fail "Git remote '$remote' is unavailable"
fetch_upstream
show_relation
if [[ "$command_name" == check ]]; then exit 0; fi
[[ -x "$test_script" ]] || fail "test script is unavailable: $test_script"
[[ -x "$build_script" ]] || fail "build script is unavailable: $build_script"
[[ -x "$bun_bin" ]] || fail "pinned Bun executable is unavailable: $bun_bin"
actual_bun="$("$bun_bin" --version)"
[[ "$actual_bun" == 1.3.14 ]] || fail "expected Bun 1.3.14, found $actual_bun"
if [[ -n "$typecheck_command" ]]; then [[ -x "$typecheck_command" ]] || fail "typecheck test command is unavailable: $typecheck_command"; fi
if [[ -n "$regression_command" ]]; then [[ -x "$regression_command" ]] || fail "regression test command is unavailable: $regression_command"; fi
export MIMO_BUN_BIN="$bun_bin"
# Run the pinned Bun, not whatever PATH finds first: an nvm `bun` shim ahead of
# it has no postinstall, so the build's typecheck aborts under it.
export PATH="$(dirname "$bun_bin"):$PATH"
mkdir -p -- "$(dirname -- "$link")"
link_parent="$(cd -- "$(dirname -- "$link")" && pwd -P)"
link="$link_parent/$(basename -- "$link")"
mkdir -p -- "$artifact_root"
artifact_root="$(cd -- "$artifact_root" && pwd -P)"
if [[ -e "$link" || -L "$link" ]]; then
  [[ -L "$link" ]] || fail 'mimo-exp target exists and is not a symlink; refusing to replace it'
  old_target="$(readlink -f -- "$link" 2>/dev/null || true)"
  [[ "$old_target" == "$artifact_root"/*/mimo-embedding-experiment ]] || fail 'existing mimo-exp link is outside the experimental artifact root; refusing to replace it'
fi

dirty_guard
old_head="$(git -C "$repo" rev-parse HEAD)"
if ! git -C "$repo" merge --no-ff --no-edit "$remote_ref"; then
  if [[ -f "$(git -C "$repo" rev-parse --git-path MERGE_HEAD)" ]]; then
    git -C "$repo" merge --abort || true
  fi
  [[ "$(git -C "$repo" rev-parse HEAD)" == "$old_head" ]] || fail 'merge failed and HEAD could not be restored; inspect checkout before retrying'
  fail 'merge conflicted; it was aborted and the existing branch was restored'
fi

# Verify the updater did not alter user-created untracked files or leave a dirty
# tracked tree before touching the checkout.
dirty_guard

# The pre-build suite is opt-in (--tests): the artifact is validated after the
# build anyway, and a stale check should not block shipping a known-good build.
if ((run_checks)); then
  "$test_script"
  if [[ -n "$typecheck_command" ]]; then
    [[ -x "$typecheck_command" ]] || fail "typecheck test command is unavailable: $typecheck_command"
    "$typecheck_command" "$repo"
  else
    (cd -- "$repo" && "$bun_bin" run typecheck)
  fi
  if [[ -n "$regression_command" ]]; then
    [[ -x "$regression_command" ]] || fail "regression test command is unavailable: $regression_command"
    "$regression_command" "$repo"
  else
    (cd -- "$repo/packages/cli" && "$bun_bin" test --timeout 30000 \
      test/memory/service.test.ts \
      test/history/semantic-history.test.ts \
      test/session/semantic-context.test.ts \
      test/session/semantic-failure.test.ts \
      test/session/semantic-rebuild.test.ts \
      test/session/checkpoint-render-verify.test.ts)
  fi
fi
dirty_guard

timestamp="$(date -u +%Y%m%dT%H%M%SZ)"
short="$(git -C "$repo" rev-parse --short HEAD)"
artifact="$artifact_root/build-$short-$timestamp-$$"
[[ ! -e "$artifact" && ! -L "$artifact" ]] || fail "unique artifact path already exists: $artifact"
"$build_script" --ref HEAD --artifact-dir "$artifact"
requested_artifact="$artifact"
artifact="$(python3 -c 'import os,sys; print(os.path.realpath(sys.argv[1]))' "$requested_artifact")"
[[ "$artifact" == "$requested_artifact" ]] || fail 'built artifact path resolves through an unexpected symlink'
[[ "$(dirname -- "$artifact")" == "$artifact_root" ]] || fail 'built artifact escaped the canonical artifact root'

for file in mimo-embedding mimo-embedding-experiment semindex-semantic.py mimo-embedding.version build-info.txt; do
  [[ -f "$artifact/$file" ]] || fail "built artifact is missing $file"
done
[[ -x "$artifact/mimo-embedding" && -x "$artifact/mimo-embedding-experiment" ]] || fail 'built executable or launcher is not executable'
[[ -s "$artifact/mimo-embedding.version" ]] || fail 'build version marker is empty'
grep -q '^channel=embedding-experiment$' "$artifact/build-info.txt" || fail 'artifact channel validation failed'
for feature in ENABLED MEMORY HISTORY FAILURE REBUILD INJECT INDEX; do
  grep -q "MIMOCODE_SEMANTIC_${feature}=\"\$[{]MIMOCODE_SEMANTIC_${feature}:-true[}]\"" "$artifact/mimo-embedding-experiment" || fail "launcher default for semantic $feature is missing"
done
"$artifact/mimo-embedding-experiment" --launcher-help >/dev/null

resolved_link="$link_parent/$(basename -- "$link")"
protected_bin="$(python3 -c 'import os,sys; print(os.path.realpath(sys.argv[1]))' "$HOME/.local/bin")"
for protected in "$protected_bin/mimo" "$protected_bin/mimo.real"; do
  [[ "$resolved_link" != "$protected" ]] || fail "refusing to alter protected command: $protected"
done
tmp_link="$(dirname -- "$link")/.mimo-exp.$$.tmp"
[[ ! -e "$tmp_link" && ! -L "$tmp_link" ]] || fail 'temporary symlink path already exists'
ln -s "$artifact/mimo-embedding-experiment" "$tmp_link"
expected_launcher="$(python3 -c 'import os,sys; print(os.path.realpath(sys.argv[1]))' "$artifact/mimo-embedding-experiment")"
temporary_target="$(readlink -f -- "$tmp_link" 2>/dev/null || true)"
[[ "$temporary_target" == "$expected_launcher" ]] || { rm -f -- "$tmp_link"; fail 'temporary mimo-exp link validation failed'; }
mv -Tf -- "$tmp_link" "$link"
[[ "$(readlink -f -- "$link")" == "$expected_launcher" ]] || fail 'atomic link promotion validation failed'
printf 'Updated mimo-exp to %s\n' "$expected_launcher"
prune_extracted_skills
