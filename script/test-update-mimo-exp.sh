#!/usr/bin/env bash
set -euo pipefail

source_repo="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
updater_source="$source_repo/script/update-mimo-exp.sh"
tmp="$(mktemp -d "${TMPDIR:-/tmp}/mimo-exp-update-test.XXXXXXXX")"
trap 'rm -rf -- "$tmp"' EXIT

fail() { printf 'test-update-mimo-exp: %s\n' "$*" >&2; exit 1; }

make_fixture() {
  local name="$1"
  local base="$tmp/$name"
  mkdir -p "$base"
  git init --bare -q "$base/remote.git"
  git init -q -b main "$base/seed"
  git -C "$base/seed" config user.name 'Synthetic Test'
  git -C "$base/seed" config user.email test@example.invalid
  printf 'base\n' >"$base/seed/common.txt"
  git -C "$base/seed" add common.txt
  git -C "$base/seed" commit -qm 'upstream base'
  git -C "$base/seed" remote add origin "$base/remote.git"
  git -C "$base/seed" push -q origin main
  git --git-dir="$base/remote.git" symbolic-ref HEAD refs/heads/main
  git clone -q -b main "$base/remote.git" "$base/work"
  git -C "$base/work" config user.name 'Synthetic Test'
  git -C "$base/work" config user.email test@example.invalid
  mkdir -p "$base/work/packages/cli/test"
  git -C "$base/work" checkout -qb feat/native-embedding-p0p1
  printf 'feature\n' >"$base/work/feature.txt"
  git -C "$base/work" add feature.txt
  git -C "$base/work" commit -qm 'experimental feature'
  mkdir -p "$base/work/script"
  cp "$updater_source" "$base/work/script/update-mimo-exp.sh"
  chmod +x "$base/work/script/update-mimo-exp.sh"
  printf 'new upstream\n' >"$base/seed/upstream.txt"
  git -C "$base/seed" add upstream.txt
  git -C "$base/seed" commit -qm 'advance upstream'
  git -C "$base/seed" push -q origin main
}

make_mocks() {
  local base="$1"
  mkdir -p "$base/mock"
  cat >"$base/mock/tests" <<'MOCK_TEST'
#!/usr/bin/env bash
set -euo pipefail
printf 'packaging-tests\n' >>"$MIMO_EXP_TEST_LOG"
MOCK_TEST
  cat >"$base/mock/typecheck" <<'MOCK_TYPECHECK'
#!/usr/bin/env bash
set -euo pipefail
[[ -d "$1" ]]
printf 'typecheck\n' >>"$MIMO_EXP_TEST_LOG"
MOCK_TYPECHECK
  cat >"$base/mock/regression" <<'MOCK_REGRESSION'
#!/usr/bin/env bash
set -euo pipefail
[[ -d "$1/packages/cli/test" ]]
printf 'regression-tests\n' >>"$MIMO_EXP_TEST_LOG"
MOCK_REGRESSION
  cat >"$base/mock/bun" <<'MOCK_BUN'
#!/usr/bin/env bash
[[ "${1:-}" == --version ]] || exit 9
printf '1.3.14\n'
MOCK_BUN
  cat >"$base/mock/build" <<'MOCK_BUILD'
#!/usr/bin/env bash
set -euo pipefail
[[ "$1" == --ref && "$2" == HEAD && "$3" == --artifact-dir ]]
artifact="$4"
mkdir -p "$artifact"
printf '#!/usr/bin/env bash\nif [[ "${1:-}" == --launcher-help ]]; then echo validated-launcher; exit 0; fi\nexit 0\n' >"$artifact/mimo-embedding-experiment"
for feature in ENABLED MEMORY HISTORY FAILURE REBUILD INJECT INDEX; do
  printf 'MIMOCODE_SEMANTIC_%s="${MIMOCODE_SEMANTIC_%s:-true}"\n' "$feature" "$feature" >>"$artifact/mimo-embedding-experiment"
done
printf '#!/usr/bin/env bash\nexit 0\n' >"$artifact/mimo-embedding"
printf 'helper\n' >"$artifact/semindex-semantic.py"
printf 'synthetic\n' >"$artifact/mimo-embedding.version"
printf 'channel=embedding-experiment\n' >"$artifact/build-info.txt"
chmod +x "$artifact/mimo-embedding" "$artifact/mimo-embedding-experiment"
printf 'build %s\n' "$artifact" >>"$MIMO_EXP_TEST_LOG"
MOCK_BUILD
  chmod +x "$base/mock/tests" "$base/mock/typecheck" "$base/mock/regression" "$base/mock/bun" "$base/mock/build"
}

configure() {
  local base="$1"
  export MIMO_EXP_REMOTE=origin MIMO_EXP_BRANCH=feat/native-embedding-p0p1 MIMO_EXP_UPSTREAM_BRANCH=main
  export MIMO_EXP_LINK="$base/home/.local/bin/mimo-exp"
  export MIMO_EXP_ARTIFACT_ROOT="$base/home/.local/share/mimo-embedding-experimental"
  export MIMO_EXP_BUILD_SCRIPT="$base/mock/build" MIMO_EXP_TEST_SCRIPT="$base/mock/tests"
  export MIMO_EXP_TYPECHECK_COMMAND="$base/mock/typecheck" MIMO_EXP_REGRESSION_COMMAND="$base/mock/regression"
  export MIMO_EXP_BUN_BIN="$base/mock/bun"
  export MIMO_EXP_TEST_LOG="$base/actions.log" HOME="$base/home"
  mkdir -p "$HOME/.local/bin"
}

# Successful check/update merges into the current experimental branch only,
# preserves untracked files, tests before building, then swaps mimo-exp.
make_fixture success
make_mocks "$tmp/success"
configure "$tmp/success"
printf 'keep me\n' >"$tmp/success/work/benchmarks-untracked.txt"
mkdir -p "$tmp/success/real-artifacts" "$HOME/.local/bin"
ln -s "$tmp/success/real-artifacts" "$tmp/success/artifact-root-link"
export MIMO_EXP_ARTIFACT_ROOT="$tmp/success/artifact-root-link"
printf 'production mimo\n' >"$HOME/.local/bin/mimo"
printf 'production mimo.real\n' >"$HOME/.local/bin/mimo.real"
mimo_hash="$(sha256sum "$HOME/.local/bin/mimo" | cut -d' ' -f1)"
real_hash="$(sha256sum "$HOME/.local/bin/mimo.real" | cut -d' ' -f1)"
ln -s "$tmp/success/work/script/update-mimo-exp.sh" "$HOME/.local/bin/update-mimo-exp"
"$HOME/.local/bin/update-mimo-exp" --check >"$tmp/check.out"
grep -q '^Behind: 1$' "$tmp/check.out" || fail 'check did not report upstream drift'
[[ "$(git -C "$tmp/success/work" branch --show-current)" == feat/native-embedding-p0p1 ]] || fail 'check switched branches'
"$HOME/.local/bin/update-mimo-exp" >"$tmp/update.out"
[[ -f "$tmp/success/work/benchmarks-untracked.txt" ]] || fail 'untracked benchmark file was removed'
[[ -f "$tmp/success/work/upstream.txt" ]] || fail 'upstream change was not merged'
[[ -f "$tmp/success/work/feature.txt" ]] || fail 'feature commit was lost'
[[ "$(git -C "$tmp/success/work" rev-list --parents -n1 HEAD | wc -w | tr -d ' ')" == 3 ]] || fail 'upstream merge history was not preserved'
[[ "$(git -C "$tmp/success/work" branch --format='%(refname:short)' | sort | tr '\n' ' ')" == "feat/native-embedding-p0p1 main " ]] || fail 'updater created or removed a local branch'
[[ -L "$MIMO_EXP_LINK" ]] || fail 'mimo-exp symlink was not installed'
grep -q '^packaging-tests$' "$MIMO_EXP_TEST_LOG" || fail 'packaging checks did not run'
grep -q '^typecheck$' "$MIMO_EXP_TEST_LOG" || fail 'workspace typecheck did not run'
grep -q '^regression-tests$' "$MIMO_EXP_TEST_LOG" || fail 'focused regression tests did not run'
package_line="$(grep -n '^packaging-tests$' "$MIMO_EXP_TEST_LOG" | cut -d: -f1)"
typecheck_line="$(grep -n '^typecheck$' "$MIMO_EXP_TEST_LOG" | cut -d: -f1)"
regression_line="$(grep -n '^regression-tests$' "$MIMO_EXP_TEST_LOG" | cut -d: -f1)"
build_line="$(grep -n '^build ' "$MIMO_EXP_TEST_LOG" | cut -d: -f1)"
((package_line < typecheck_line && typecheck_line < regression_line && regression_line < build_line)) || fail 'build ran before required checks'
"$MIMO_EXP_LINK" --launcher-help >/dev/null || fail 'promoted launcher did not validate'
[[ "$(sha256sum "$HOME/.local/bin/mimo" | cut -d' ' -f1)" == "$mimo_hash" ]] || fail 'mimo changed'
[[ "$(sha256sum "$HOME/.local/bin/mimo.real" | cut -d' ' -f1)" == "$real_hash" ]] || fail 'mimo.real changed'
resolved_target="$(readlink -f "$MIMO_EXP_LINK")"
[[ "$resolved_target" == "$tmp/success/real-artifacts"/*/mimo-embedding-experiment ]] || fail 'symlinked artifact root was not canonicalized' 

# The explicit update subcommand remains supported independently of the
# no-argument default above.
make_fixture explicit-update
make_mocks "$tmp/explicit-update"
configure "$tmp/explicit-update"
"$tmp/explicit-update/work/script/update-mimo-exp.sh" update >"$tmp/explicit-update.out"
[[ -L "$MIMO_EXP_LINK" ]] || fail 'explicit update did not promote mimo-exp'
[[ "$(grep -c '^packaging-tests$' "$MIMO_EXP_TEST_LOG")" == 1 ]] || fail 'explicit update did not run packaging checks'
[[ "$(grep -c '^typecheck$' "$MIMO_EXP_TEST_LOG")" == 1 ]] || fail 'explicit update did not run workspace typecheck'
[[ "$(grep -c '^regression-tests$' "$MIMO_EXP_TEST_LOG")" == 1 ]] || fail 'explicit update did not run focused regressions'
[[ "$(grep -c '^build ' "$MIMO_EXP_TEST_LOG")" == 1 ]] || fail 'explicit update did not build once'

# Tracked changes block update before fetch/merge/build; untracked data is not
# treated as dirty and remains untouched.
make_fixture dirty
make_mocks "$tmp/dirty"
configure "$tmp/dirty"
printf 'local change\n' >>"$tmp/dirty/work/common.txt"
if "$tmp/dirty/work/script/update-mimo-exp.sh" update >"$tmp/dirty.out" 2>&1; then fail 'tracked dirty tree was accepted'; fi
grep -q 'tracked files have changes' "$tmp/dirty.out" || fail 'dirty-tree error was not clear'
[[ ! -e "$MIMO_EXP_LINK" ]] || fail 'dirty update changed mimo-exp'
[[ ! -e "$MIMO_EXP_TEST_LOG" ]] || fail 'dirty update ran tests/build'

# Merge conflicts abort without changing branch/HEAD, untracked files, or link.
make_fixture conflict
make_mocks "$tmp/conflict"
configure "$tmp/conflict"
printf 'feature conflict\n' >"$tmp/conflict/work/common.txt"
git -C "$tmp/conflict/work" add common.txt
git -C "$tmp/conflict/work" commit -qm 'feature edits shared file'
printf 'upstream conflict\n' >"$tmp/conflict/seed/common.txt"
git -C "$tmp/conflict/seed" add common.txt
git -C "$tmp/conflict/seed" commit -qm 'upstream edits shared file'
git -C "$tmp/conflict/seed" push -q origin main
printf 'keep conflict fixture\n' >"$tmp/conflict/work/benchmark.txt"
head_before="$(git -C "$tmp/conflict/work" rev-parse HEAD)"
if "$tmp/conflict/work/script/update-mimo-exp.sh" update >"$tmp/conflict.out" 2>&1; then fail 'conflicting merge unexpectedly succeeded'; fi
grep -q 'merge conflicted; it was aborted' "$tmp/conflict.out" || fail 'conflict error was not clear'
[[ "$(git -C "$tmp/conflict/work" rev-parse HEAD)" == "$head_before" ]] || fail 'conflict did not restore original HEAD'
[[ "$(git -C "$tmp/conflict/work" branch --show-current)" == feat/native-embedding-p0p1 ]] || fail 'conflict changed branches'
[[ -f "$tmp/conflict/work/benchmark.txt" ]] || fail 'conflict removed untracked data'
[[ ! -e "$MIMO_EXP_LINK" ]] || fail 'conflict changed mimo-exp'

# Existing links outside the artifact root are protected from replacement.
make_fixture unsafe-link
make_mocks "$tmp/unsafe-link"
configure "$tmp/unsafe-link"
mkdir -p "$tmp/unsafe-link/external"
printf '#!/bin/sh\n' >"$tmp/unsafe-link/external/other"
chmod +x "$tmp/unsafe-link/external/other"
ln -s "$tmp/unsafe-link/external/other" "$MIMO_EXP_LINK"
if "$tmp/unsafe-link/work/script/update-mimo-exp.sh" update >"$tmp/unsafe-link.out" 2>&1; then fail 'unrelated symlink was replaced'; fi
grep -q 'outside the experimental artifact root' "$tmp/unsafe-link.out" || fail 'unsafe-link error was not clear'
[[ "$(readlink "$MIMO_EXP_LINK")" == "$tmp/unsafe-link/external/other" ]] || fail 'unsafe link changed'

bash -n "$updater_source"
printf 'mimo-exp updater checks passed.\n'
