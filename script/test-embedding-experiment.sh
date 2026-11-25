#!/usr/bin/env bash
set -euo pipefail

repo="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
build_script="$repo/script/build-embedding-experiment.sh"
launcher="$repo/script/mimo-embedding-experiment"
tmp="$(mktemp -d "${TMPDIR:-/tmp}/mimo-embed-check.XXXXXXXX")"
trap 'rm -rf -- "$tmp"' EXIT

bun_bin="${MIMO_BUN_BIN:-$HOME/.bun/bin/bun}"
[[ -x "$bun_bin" ]] || { printf 'Set MIMO_BUN_BIN to Bun 1.3.14\n' >&2; exit 1; }
[[ "$("$bun_bin" --version)" == 1.3.14 ]] || { printf 'MIMO_BUN_BIN must be Bun 1.3.14\n' >&2; exit 1; }

# Exercise only the build script's preflight. These fake dependency entries
# satisfy preflight checks; no bundler is invoked and no package is loaded.
reference="$tmp/reference"
mkdir -p "$reference/node_modules/@opentui/core" \
  "$reference/packages/cli/node_modules/@opentui/core"
printf '{"synthetic":true}\n' >"$tmp/catalog.json"
printf 'Synthetic test contract.\n' >"$tmp/contract.md"
MIMO_BUN_BIN="$bun_bin" MIMO_CODEX_CONTRACT="$tmp/contract.md" \
  MIMO_NODE_MODULES_DIR="$reference/node_modules" \
  "$build_script" --ref HEAD --artifact-dir "$tmp/output" \
    --reference-checkout "$reference" --models-catalog "$tmp/catalog.json" --check-only \
    >"$tmp/preflight.out"
grep -q '^Preflight passed$' "$tmp/preflight.out"
[[ ! -e "$tmp/output" ]]

if MIMO_BUN_BIN="$bun_bin" "$build_script" --ref not-a-real-ref \
  --artifact-dir "$tmp/invalid" >"$tmp/invalid.out" 2>&1; then
  printf 'invalid ref unexpectedly passed\n' >&2
  exit 1
fi
if MIMO_BUN_BIN="$bun_bin" "$build_script" --ref HEAD \
  --artifact-dir "$repo/.embedding-experiment-test-output" --check-only \
  >"$tmp/inside.out" 2>&1; then
  printf 'checkout output path unexpectedly passed\n' >&2
  exit 1
fi
mkdir "$tmp/existing"
if MIMO_BUN_BIN="$bun_bin" "$build_script" --ref HEAD \
  --artifact-dir "$tmp/existing" --check-only >"$tmp/existing.out" 2>&1; then
  printf 'pre-existing output path unexpectedly passed\n' >&2
  exit 1
fi

# Exercise the full build-script path with a controlled fake Bun. It creates a
# fake compiled artifact and invokes its --version smoke command, recording the
# environment of both processes so host config/cache roots cannot be touched.
fake_reference="$tmp/fake-reference"
mkdir -p "$fake_reference/node_modules/@opentui/core" \
  "$fake_reference/packages/cli/node_modules/@opentui/core" \
  "$fake_reference/packages/shared/node_modules/zod" \
  "$fake_reference/packages/plugin/node_modules/zod" \
  "$fake_reference/packages/plugin/node_modules/@mimo-ai" \
  "$fake_reference/packages/sdk/node_modules/cross-spawn" \
  "$fake_reference/packages/cli/src/provider" "$tmp/build-tmp"
ln -s ../../../shared "$fake_reference/packages/plugin/node_modules/@mimo-ai/shared"
printf 'export const snapshot = {}\n' >"$fake_reference/packages/cli/src/provider/models-snapshot.js"
cat >"$tmp/fake-bun" <<'FAKE_BUN'
#!/usr/bin/env bash
set -euo pipefail
if [[ "${1:-}" == --version ]]; then
  printf '1.3.14\n'
  exit 0
fi
if [[ "${1:-}" == -e ]]; then
  printf 'export\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$HOME" "$TMPDIR" "$MIMOCODE_HOME" "$MIMOCODE_CONFIG_DIR" "$MIMOCODE_DB" "$XDG_CONFIG_HOME" "$XDG_DATA_HOME" "$XDG_CACHE_HOME" "$XDG_STATE_HOME" "$SEMINDEX_HOME" "$SEMINDEX_DB" "$SEMINDEX_MEMORY_DIR" "$MIMOCODE_SEMANTIC_ENABLED" "$MIMOCODE_SEMANTIC_INJECT" "$MIMOCODE_CONFIG" "$MIMOCODE_CONFIG_CONTENT" "$MIMOCODE_CONFIG_DEFAULTS" >>"$MIMO_EXPERIMENT_TEST_LOG"
  printf '{"synthetic":true}\n' >"$MIMO_MODELS_CATALOG_OUT"
  exit 0
fi
if [[ "${1:-}" == script/build.ts ]]; then
  [[ "${2:-}" == --single && "${3:-}" == --skip-install ]]
  [[ -L "$PWD/../shared/node_modules/zod" ]]
  [[ -L "$PWD/../plugin/node_modules/zod" ]]
  [[ -L "$PWD/../sdk/node_modules/cross-spawn" ]]
  python3 - "$PWD/../plugin/node_modules/@mimo-ai/shared" "$PWD/../shared" <<'CHECK_WORKSPACE_LINK'
import os, sys
assert os.path.realpath(sys.argv[1]) == os.path.realpath(sys.argv[2]), (sys.argv[1], sys.argv[2])
CHECK_WORKSPACE_LINK
  printf 'build\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$HOME" "$TMPDIR" "$MIMOCODE_HOME" "$MIMOCODE_CONFIG_DIR" "$MIMOCODE_DB" "$XDG_CONFIG_HOME" "$XDG_DATA_HOME" "$XDG_CACHE_HOME" "$XDG_STATE_HOME" "$SEMINDEX_HOME" "$SEMINDEX_DB" "$SEMINDEX_MEMORY_DIR" "$MIMOCODE_SEMANTIC_ENABLED" "$MIMOCODE_SEMANTIC_INJECT" "$MIMOCODE_CONFIG" "$MIMOCODE_CONFIG_CONTENT" "$MIMOCODE_CONFIG_DEFAULTS" >>"$MIMO_EXPERIMENT_TEST_LOG"
  binary="$PWD/dist/mimocode-linux-x64/bin/mimo"
  mkdir -p "$(dirname "$binary")"
  cat >"$binary" <<'FAKE_BINARY'
#!/usr/bin/env bash
if [[ "${1:-}" == --version ]]; then
  printf 'smoke\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$HOME" "$TMPDIR" "$MIMOCODE_HOME" "$MIMOCODE_CONFIG_DIR" "$MIMOCODE_DB" "$XDG_CONFIG_HOME" "$XDG_DATA_HOME" "$XDG_CACHE_HOME" "$XDG_STATE_HOME" "$SEMINDEX_HOME" "$SEMINDEX_DB" "$SEMINDEX_MEMORY_DIR" "$MIMOCODE_SEMANTIC_ENABLED" "$MIMOCODE_SEMANTIC_INJECT" "$MIMOCODE_CONFIG" "$MIMOCODE_CONFIG_CONTENT" "$MIMOCODE_CONFIG_DEFAULTS" >>"$MIMO_EXPERIMENT_TEST_LOG"
fi
FAKE_BINARY
  printf '# compiled marker: <!-- mimo-local:codex-run-contract -->\n# contract: %s\n' "$MIMO_CODEX_CONTRACT" >>"$binary"
  chmod 755 "$binary"
  "$binary" --version
  exit 0
fi
printf 'unexpected fake Bun arguments: %s\n' "$*" >&2
exit 2
FAKE_BUN
chmod 755 "$tmp/fake-bun"
printf 'Synthetic build-test contract.\n' >"$tmp/fake-contract.md"
MIMO_BUN_BIN="$tmp/fake-bun" MIMO_CODEX_CONTRACT="$tmp/fake-contract.md" \
  MIMO_NODE_MODULES_DIR="$fake_reference/node_modules" \
  MIMO_EXPERIMENT_TEST_LOG="$tmp/build-env.tsv" TMPDIR="$tmp/build-tmp" \
  HOME="$tmp/host-home" XDG_CONFIG_HOME="$tmp/host-config" \
  XDG_DATA_HOME="$tmp/host-data" XDG_CACHE_HOME="$tmp/host-cache" XDG_STATE_HOME="$tmp/host-state" \
  MIMOCODE_HOME="$tmp/host-mimocode" MIMOCODE_CONFIG_DIR="$tmp/host-config-dir" \
  MIMOCODE_DB="$tmp/host.db" MIMOCODE_CONFIG="$tmp/host-config-file" \
  MIMOCODE_CONFIG_CONTENT='{"host_config":true}' MIMOCODE_CONFIG_DEFAULTS='{"host_defaults":true}' \
  "$build_script" --ref HEAD --artifact-dir "$tmp/experiment-artifact" \
    --reference-checkout "$fake_reference" \
    >"$tmp/fake-build.out"
python3 - "$tmp/build-env.tsv" "$tmp/build-tmp" "$tmp" <<'CHECK_BUILD_ENV'
import pathlib, sys
log, scratch_root, host_root = map(pathlib.Path, sys.argv[1:])
rows = [line.rstrip("\n").split("\t") for line in log.read_text().splitlines()]
assert [row[0] for row in rows] == ["export", "build", "smoke"], rows
for row in rows:
    _, home, tmp, mimo, config, db, xdg_config, xdg_data, xdg_cache, xdg_state, semindex_home, semindex_db, memory_dir, enabled, inject, config_file, config_content, config_defaults = row
    for value in (home, tmp, mimo, config, db, xdg_config, xdg_data, xdg_cache, xdg_state, semindex_home, semindex_db, memory_dir):
        assert pathlib.Path(value).is_relative_to(scratch_root), row
    assert enabled == inject == "false", row
    assert config_file == config_content == config_defaults == "", row
    host_paths = [host_root / name for name in ("host-home", "host-config", "host-data", "host-cache", "host-mimocode", "host.db")]
    assert not any(value.startswith(str(host)) for value in row for host in host_paths), row
CHECK_BUILD_ENV
[[ -x "$tmp/experiment-artifact/mimo-embedding" ]]
grep -q '^channel=embedding-experiment$' "$tmp/experiment-artifact/build-info.txt"

# A fake executable reports only whether a synthetic password matches; it
# never prints the password value. The launcher itself must not reveal it.
fixture="$tmp/launcher"
mkdir -p "$fixture"
cp "$launcher" "$fixture/mimo-embedding-experiment"
chmod 755 "$fixture/mimo-embedding-experiment"
printf 'synthetic-version\n' >"$fixture/mimo-embedding.version"
: >"$fixture/semindex-semantic.py"
: >"$fixture/semindex.py"
cat >"$fixture/mimo-embedding" <<'FAKE_BINARY'
#!/usr/bin/env bash
if [[ "${MIMOCODE_SERVER_PASSWORD:-}" == synthetic-test-secret ]]; then password_file=true; else password_file=false; fi
if [[ "${MIMOCODE_SERVER_PASSWORD:-}" == inherited-secret ]]; then password_inherited=true; else password_inherited=false; fi
printf 'HOME=%s\nSEMINDEX_HOME=%s\nSEMINDEX_DB=%s\nSEMINDEX_MEMORY_DIR=%s\nHELPER=%s\nUPDATER=%s\nFLAGS=%s\nARG=%s\nPASSWORD_FILE=%s\nPASSWORD_INHERITED=%s\nAUTOUPDATE=%s\n' \
  "${MIMOCODE_HOME:-}" "$SEMINDEX_HOME" "$SEMINDEX_DB" "$SEMINDEX_MEMORY_DIR" \
  "$MIMOCODE_SEMINDEX_HELPER" "$MIMOCODE_SEMINDEX_UPDATER" \
  "$MIMOCODE_SEMANTIC_ENABLED/$MIMOCODE_SEMANTIC_MEMORY/$MIMOCODE_SEMANTIC_HISTORY/$MIMOCODE_SEMANTIC_FAILURE/$MIMOCODE_SEMANTIC_REBUILD/$MIMOCODE_SEMANTIC_INJECT/$MIMOCODE_SEMANTIC_INDEX" \
  "${1:-}" "$password_file" "$password_inherited" "${MIMOCODE_DISABLE_AUTOUPDATE:-}"
FAKE_BINARY
chmod 755 "$fixture/mimo-embedding"
ln -s mimo-embedding-experiment "$fixture/launcher-link"
test_home="$tmp/home"
mkdir -p "$test_home/.local/share/acpbot"
printf 'synthetic-test-secret\n' >"$test_home/.local/share/acpbot/server-password"
# The assertions below are about the launcher's own defaults, so every knob the
# launcher reads from the environment is cleared first: a caller running inside a
# semantic-enabled session exports SEMINDEX_HOME and the MIMOCODE_SEMANTIC_*
# switches, and inheriting them silently turns these checks into no-ops.
base_env=(env -u MIMOCODE_HOME -u MIMOCODE_SERVER_PASSWORD
  -u SEMINDEX_HOME -u SEMINDEX_DB -u SEMINDEX_MEMORY_DIR
  -u MIMOCODE_SEMINDEX_HELPER -u MIMOCODE_SEMINDEX_UPDATER
  -u MIMOCODE_SEMANTIC_ENABLED -u MIMOCODE_SEMANTIC_MEMORY -u MIMOCODE_SEMANTIC_HISTORY
  -u MIMOCODE_SEMANTIC_FAILURE -u MIMOCODE_SEMANTIC_REBUILD -u MIMOCODE_SEMANTIC_INJECT
  -u MIMOCODE_SEMANTIC_INDEX -u MIMO_EMBEDDING_BINARY -u MIMO_EMBEDDING_HOME
  HOME="$test_home" XDG_DATA_HOME="$tmp/xdg")

"${base_env[@]}" MIMOCODE_DISABLE_AUTOUPDATE=false \
  "$fixture/launcher-link" --probe >"$tmp/default-shared.out"
grep -q '^HOME=$' "$tmp/default-shared.out"
grep -q "$tmp/xdg/semindex" "$tmp/default-shared.out"
grep -q '^UPDATER=.*/semindex.py$' "$tmp/default-shared.out"
grep -q "$tmp/xdg/mimocode/mimocode.db" "$tmp/default-shared.out"
grep -q 'FLAGS=true/true/true/true/true/true/true' "$tmp/default-shared.out"
grep -q 'ARG=--probe' "$tmp/default-shared.out"
grep -q 'PASSWORD_FILE=true' "$tmp/default-shared.out"
grep -q 'AUTOUPDATE=true' "$tmp/default-shared.out"
! grep -q 'synthetic-test-secret' "$tmp/default-shared.out"
"${base_env[@]}" "$fixture/mimo-embedding-experiment" --help >"$tmp/cli-help-long.out"
grep -q 'ARG=--help' "$tmp/cli-help-long.out"
"${base_env[@]}" "$fixture/mimo-embedding-experiment" -h >"$tmp/cli-help-short.out"
grep -q 'ARG=-h' "$tmp/cli-help-short.out"
"${base_env[@]}" "$fixture/mimo-embedding-experiment" --launcher-help >"$tmp/launcher-help.out"
grep -q '^Usage: mimo-embedding-experiment' "$tmp/launcher-help.out"

"${base_env[@]}" "$fixture/mimo-embedding-experiment" --shared-data --probe >"$tmp/shared.out"
grep -q "$tmp/xdg/semindex" "$tmp/shared.out"
grep -q "$tmp/xdg/mimocode/mimocode.db" "$tmp/shared.out"
grep -q 'PASSWORD_FILE=true' "$tmp/shared.out"
! grep -q 'synthetic-test-secret' "$tmp/shared.out"
"${base_env[@]}" "$fixture/mimo-embedding-experiment" --isolated-data --probe >"$tmp/isolated.out"
grep -q "^HOME=$test_home/.local/share/mimocode/embedding-experiment/synthetic-version$" "$tmp/isolated.out"
grep -q "$test_home/.local/share/mimocode/embedding-experiment/synthetic-version/data/semindex" "$tmp/isolated.out"
grep -q 'FLAGS=true/true/true/true/true/true/true' "$tmp/isolated.out"
grep -q 'PASSWORD_FILE=false' "$tmp/isolated.out"
"${base_env[@]}" MIMOCODE_SERVER_PASSWORD=inherited-secret \
  "$fixture/mimo-embedding-experiment" --isolated-data --probe >"$tmp/isolated-inherited.out"
grep -q 'PASSWORD_INHERITED=true' "$tmp/isolated-inherited.out"
grep -q 'PASSWORD_FILE=false' "$tmp/isolated-inherited.out"
"${base_env[@]}" MIMOCODE_SEMANTIC_ENABLED=false MIMOCODE_SEMANTIC_MEMORY=false \
  "$fixture/mimo-embedding-experiment" --probe >"$tmp/kill-switch.out"
grep -q 'FLAGS=false/false/true/true/true/true/true' "$tmp/kill-switch.out"
"${base_env[@]}" MIMOCODE_HOME="$tmp/explicit" MIMOCODE_SEMANTIC_HISTORY=false \
  "$fixture/mimo-embedding-experiment" --shared-data --probe >"$tmp/explicit-home.out"
grep -q "^HOME=$tmp/explicit$" "$tmp/explicit-home.out"
grep -q "$tmp/explicit/data/semindex" "$tmp/explicit-home.out"
grep -q 'FLAGS=true/true/false/true/true/true/true' "$tmp/explicit-home.out"
"${base_env[@]}" MIMOCODE_SERVER_PASSWORD=inherited-secret \
  "$fixture/mimo-embedding-experiment" --shared-data --probe >"$tmp/inherited.out"
grep -q 'PASSWORD_INHERITED=true' "$tmp/inherited.out"
! grep -q 'inherited-secret' "$tmp/inherited.out"

bash -n "$build_script" "$launcher"

# The patch series is applied to the upstream build, not to this branch: the same
# commits are ported here. Run the tests those patches carry, so a port that lost
# one fails before an artifact is installed. The file list is derived from the
# series exactly as update-mimo derives it, so a new patch needs no edit here.
patches_dir="${MIMO_PATCHES:-$HOME/.local/share/mimo-main/patches}"
ported=()
if [[ -d "$patches_dir" ]]; then
  while IFS= read -r file; do
    if [[ -f "$repo/$file" ]]; then
      ported+=("${file#packages/cli/}")
    else
      printf 'Ported patch test is absent from this branch: %s\n' "$file" >&2
      exit 1
    fi
  done < <(
    for patch in "$patches_dir"/*.patch; do
      [[ -f "$patch" ]] || continue
      git -C "$repo" apply --numstat "$patch" 2>/dev/null | awk 'NF >= 3 { print $3 }'
    done | grep -E '\.test\.ts$' | sort -u || true
  )
fi
if (( ${#ported[@]} )); then
  (cd -- "$repo/packages/cli" && "$bun_bin" test --timeout 30000 "${ported[@]}")
else
  printf 'No patch-series tests found under %s; ported tests not run.\n' "$patches_dir" >&2
fi

printf 'Embedding experiment build and launcher checks passed.\n'
