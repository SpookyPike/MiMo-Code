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

# A fake executable reports only whether a synthetic password matches; it
# never prints the password value. The launcher itself must not reveal it.
fixture="$tmp/launcher"
mkdir -p "$fixture"
cp "$launcher" "$fixture/mimo-embedding-experiment"
chmod 755 "$fixture/mimo-embedding-experiment"
printf 'synthetic-version\n' >"$fixture/mimo-embedding.version"
: >"$fixture/semindex-semantic.py"
cat >"$fixture/mimo-embedding" <<'FAKE_BINARY'
#!/usr/bin/env bash
if [[ "${MIMOCODE_SERVER_PASSWORD:-}" == synthetic-test-secret ]]; then password_ok=true; else password_ok=false; fi
printf 'HOME=%s\nSEMINDEX_HOME=%s\nSEMINDEX_DB=%s\nSEMINDEX_MEMORY_DIR=%s\nHELPER=%s\nFLAGS=%s\nARG=%s\nPASSWORD_OK=%s\n' \
  "${MIMOCODE_HOME:-}" "$SEMINDEX_HOME" "$SEMINDEX_DB" "$SEMINDEX_MEMORY_DIR" \
  "$MIMOCODE_SEMINDEX_HELPER" \
  "$MIMOCODE_SEMANTIC_ENABLED/$MIMOCODE_SEMANTIC_MEMORY/$MIMOCODE_SEMANTIC_HISTORY/$MIMOCODE_SEMANTIC_FAILURE/$MIMOCODE_SEMANTIC_REBUILD/$MIMOCODE_SEMANTIC_INJECT" \
  "${1:-}" "$password_ok"
FAKE_BINARY
chmod 755 "$fixture/mimo-embedding"
ln -s mimo-embedding-experiment "$fixture/launcher-link"
test_home="$tmp/home"
mkdir -p "$test_home/.local/share/acpbot"
printf 'synthetic-test-secret\n' >"$test_home/.local/share/acpbot/server-password"
base_env=(env -u MIMOCODE_HOME -u MIMOCODE_SERVER_PASSWORD HOME="$test_home" XDG_DATA_HOME="$tmp/xdg")

"${base_env[@]}" "$fixture/launcher-link" --probe >"$tmp/isolated.out"
grep -q "^HOME=$test_home/.local/share/mimocode/embedding-experiment/synthetic-version$" "$tmp/isolated.out"
grep -q "$test_home/.local/share/mimocode/embedding-experiment/synthetic-version/data/semindex" "$tmp/isolated.out"
grep -q 'FLAGS=false/false/false/false/false/false' "$tmp/isolated.out"
grep -q 'ARG=--probe' "$tmp/isolated.out"
grep -q 'PASSWORD_OK=false' "$tmp/isolated.out"

"${base_env[@]}" "$fixture/mimo-embedding-experiment" --shared-data --probe >"$tmp/shared.out"
grep -q "$tmp/xdg/semindex" "$tmp/shared.out"
grep -q "$tmp/xdg/mimocode/mimocode.db" "$tmp/shared.out"
grep -q 'PASSWORD_OK=true' "$tmp/shared.out"
! grep -q 'synthetic-test-secret' "$tmp/shared.out"
"${base_env[@]}" MIMOCODE_SERVER_PASSWORD=inherited-secret \
  "$fixture/mimo-embedding-experiment" --shared-data --probe >"$tmp/inherited.out"
grep -q 'PASSWORD_OK=false' "$tmp/inherited.out"
if "${base_env[@]}" MIMOCODE_HOME="$tmp/explicit" \
  "$fixture/mimo-embedding-experiment" --shared-data >"$tmp/refused.out" 2>&1; then
  printf 'shared-data unexpectedly accepted explicit MIMOCODE_HOME\n' >&2
  exit 1
fi

bash -n "$build_script" "$launcher"
printf 'Embedding experiment build and launcher checks passed.\n'
