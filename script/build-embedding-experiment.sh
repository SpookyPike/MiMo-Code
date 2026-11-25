#!/usr/bin/env bash
set -euo pipefail

readonly BUN_VERSION="1.3.14"
readonly OVERLAY_COMMIT="b3a93f68"
readonly BUNDLE_ROOT="packages/cli/src/skill/builtin/.bundle"
readonly CODEX_SKILL="$BUNDLE_ROOT/codex/SKILL.md"
readonly CODEX_MARKER="<!-- mimo-local:codex-run-contract -->"
readonly PRUNED_SKILLS=(claude-code grok-build modern-python-toolchain loop mate sales
  data-analytics product-design html-to-video-pipeline learn-everything)

usage() {
  cat <<'USAGE'
Usage: build-embedding-experiment.sh --ref REF --artifact-dir DIR [options]

Builds a detached experimental binary without changing the current checkout,
installing dependencies, touching indexes, or replacing an installed binary.

Options:
  --ref REF                    Required commit, tag, or branch to build
  --artifact-dir DIR           New isolated output directory; must not exist
  --reference-checkout DIR     Checkout with the generated model snapshot and node_modules
  --models-catalog FILE        Offline raw models.dev JSON catalog override
  --check-only                 Validate the ref and local inputs without building
  -h, --help                   Show this help

The target ref must contain overlay commit b3a93f68. Bun must be exactly 1.3.14.
USAGE
}

fail() {
  printf 'build-embedding-experiment: %s\n' "$*" >&2
  exit 1
}

ref=""
artifact_arg=""
reference_arg=""
models_arg=""
check_only=0
while (($#)); do
  case "$1" in
    --ref)
      (($# >= 2)) || fail "--ref requires a value"
      ref="$2"
      shift 2
      ;;
    --artifact-dir)
      (($# >= 2)) || fail "--artifact-dir requires a value"
      artifact_arg="$2"
      shift 2
      ;;
    --reference-checkout)
      (($# >= 2)) || fail "--reference-checkout requires a value"
      reference_arg="$2"
      shift 2
      ;;
    --models-catalog)
      (($# >= 2)) || fail "--models-catalog requires a value"
      models_arg="$2"
      shift 2
      ;;
    --check-only)
      check_only=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      fail "unknown option: $1"
      ;;
  esac
done

[[ -n "$ref" ]] || fail "--ref is required"
[[ -n "$artifact_arg" ]] || fail "--artifact-dir is required"

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
repo="$(git -C "$script_dir" rev-parse --show-toplevel 2>/dev/null)" || fail "script must be run from a Git checkout"
commit="$(git -C "$repo" rev-parse --verify "$ref^{commit}" 2>/dev/null)" || fail "ref does not resolve to a commit: $ref"
overlay="$(git -C "$repo" rev-parse --verify "$OVERLAY_COMMIT^{commit}" 2>/dev/null)" || fail "required overlay commit $OVERLAY_COMMIT is missing"
git -C "$repo" merge-base --is-ancestor "$overlay" "$commit" || fail "ref $commit does not preserve overlay commit $overlay"

if [[ "$artifact_arg" = /* ]]; then
  artifact_dir="$artifact_arg"
else
  artifact_dir="$PWD/$artifact_arg"
fi
artifact_dir="$(python3 -c 'import os,sys; print(os.path.realpath(sys.argv[1]))' "$artifact_dir")"
[[ ! -e "$artifact_dir" && ! -L "$artifact_dir" ]] || fail "artifact directory already exists: $artifact_dir"
case "$artifact_dir/" in
  "$repo/"*|"$HOME/.local/bin/"*) fail "artifact directory must be outside the checkout and ~/.local/bin" ;;
esac
for installed in "$HOME/.local/bin/mimo" "$HOME/.local/bin/mimo.real" "$HOME/.local/bin/mimo-embedding-experiment"; do
  [[ "$artifact_dir" != "$installed" ]] || fail "refusing to use installed executable path: $installed"
done

bun_bin="${MIMO_BUN_BIN:-$HOME/.bun/bin/bun}"
[[ -x "$bun_bin" ]] || fail "pinned Bun executable is unavailable: $bun_bin"
actual_bun="$("$bun_bin" --version)"
[[ "$actual_bun" == "$BUN_VERSION" ]] || fail "expected Bun $BUN_VERSION, found $actual_bun"

if [[ -n "$reference_arg" ]]; then
  reference_checkout="$(cd -- "$reference_arg" 2>/dev/null && pwd -P)" || fail "reference checkout does not exist: $reference_arg"
else
  sibling="$(dirname -- "$repo")/MiMo-Code-main"
  if [[ -d "$sibling" ]]; then
    reference_checkout="$(cd -- "$sibling" && pwd -P)"
  else
    reference_checkout="$repo"
  fi
fi
case "$artifact_dir/" in
  "$reference_checkout/"*) fail "artifact directory must be outside the reference checkout" ;;
esac

if [[ -n "$models_arg" ]]; then
  models_catalog="$(cd -- "$(dirname -- "$models_arg")" 2>/dev/null && pwd -P)/$(basename -- "$models_arg")" || fail "model catalog directory is unavailable"
  [[ -r "$models_catalog" ]] || fail "model catalog is unreadable: $models_catalog"
  case "$models_catalog" in
    */test/*|*/tests/*|*/fixture/*) fail "refusing a test or fixture model catalog: $models_catalog" ;;
  esac
  snapshot_js=""
else
  snapshot_js="$reference_checkout/packages/cli/src/provider/models-snapshot.js"
  [[ -r "$snapshot_js" ]] || fail "generated offline model snapshot not found: $snapshot_js (pass --models-catalog FILE or --reference-checkout DIR)"
  case "$snapshot_js" in
    */test/*|*/tests/*|*/fixture/*) fail "refusing a test or fixture model snapshot: $snapshot_js" ;;
  esac
  models_catalog=""
fi

deps_source="${MIMO_NODE_MODULES_DIR:-$reference_checkout/node_modules}"
[[ -d "$deps_source" ]] || fail "existing node_modules tree not found: $deps_source"
deps_root="$(cd -- "$deps_source" && pwd -P)"
cli_deps_source="$reference_checkout/packages/cli/node_modules"
[[ -d "$cli_deps_source" ]] || fail "existing CLI node_modules tree not found: $cli_deps_source"
cli_deps_root="$(cd -- "$cli_deps_source" && pwd -P)"
[[ -d "$cli_deps_root/@opentui/core" ]] || fail "existing CLI node_modules is incomplete: $cli_deps_root"

codex_contract="${MIMO_CODEX_CONTRACT:-$HOME/.config/mimocode/commands/codex-run.md}"
[[ -r "$codex_contract" ]] || fail "Codex contract is required for the bundled pointer: $codex_contract"

if ((check_only)); then
  printf 'Preflight passed\nCommit: %s\nOverlay: %s\nBun: %s\nDependencies: %s (symlinked, no install)\n' \
    "$commit" "$overlay" "$actual_bun" "$deps_root"
  if [[ -n "$snapshot_js" ]]; then printf 'Offline model snapshot: %s\n' "$snapshot_js"; else printf 'Offline model catalog: %s\n' "$models_catalog"; fi
  printf 'Artifact directory (must remain absent): %s\n' "$artifact_dir"
  exit 0
fi

artifact_parent="$(dirname -- "$artifact_dir")"
mkdir -p "$artifact_parent"
[[ ! -e "$artifact_dir" && ! -L "$artifact_dir" ]] || fail "artifact directory appeared during preflight: $artifact_dir"
stage="$(mktemp -d "$artifact_parent/.mimo-embedding-stage.XXXXXXXX")"
scratch="$(mktemp -d "${TMPDIR:-/tmp}/mimo-embedding-worktree.XXXXXXXX")"
worktree="$scratch/worktree"
build_home="$scratch/home"
runtime_home="$scratch/runtime/mimocode"
mkdir -p -- "$build_home" "$scratch/tmp" "$scratch/xdg/config" "$scratch/xdg/data" "$scratch/xdg/cache" "$scratch/xdg/state" "$runtime_home/config"
build_env=(
  "HOME=$build_home"
  "TMPDIR=$scratch/tmp"
  "XDG_CONFIG_HOME=$scratch/xdg/config"
  "XDG_DATA_HOME=$scratch/xdg/data"
  "XDG_CACHE_HOME=$scratch/xdg/cache"
  "XDG_STATE_HOME=$scratch/xdg/state"
  "MIMOCODE_HOME=$runtime_home"
  "MIMOCODE_CONFIG_DIR=$runtime_home/config"
  "MIMOCODE_CONFIG="
  "MIMOCODE_CONFIG_CONTENT="
  "MIMOCODE_CONFIG_DEFAULTS="
  "MIMOCODE_DB=$runtime_home/mimocode.db"
  "SEMINDEX_HOME=$runtime_home/semindex"
  "SEMINDEX_DB=$runtime_home/semindex/mimocode.db"
  "SEMINDEX_MEMORY_DIR=$runtime_home/memory"
  "MIMOCODE_SEMINDEX_HELPER="
  "MIMOCODE_SEMANTIC_ENABLED=false"
  "MIMOCODE_SEMANTIC_MEMORY=false"
  "MIMOCODE_SEMANTIC_HISTORY=false"
  "MIMOCODE_SEMANTIC_FAILURE=false"
  "MIMOCODE_SEMANTIC_REBUILD=false"
  "MIMOCODE_SEMANTIC_INJECT=false"
  "MIMOCODE_SEMANTIC_INDEX=false"
)

cleanup() {
  local status=$?
  trap - EXIT
  set +e
  if [[ -d "$worktree" ]]; then git -C "$repo" worktree remove --force "$worktree" >/dev/null 2>&1; fi
  [[ -n "${scratch:-}" ]] && rm -rf -- "$scratch"
  [[ -n "${stage:-}" ]] && rm -rf -- "$stage"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

git -C "$repo" worktree add --detach "$worktree" "$commit"

# Build against existing dependency trees without installing or mutating them.
# Workspace packages in @mimo-ai must resolve to this detached ref, not the
# reference checkout from which the preinstalled dependency tree was borrowed.
link_dependencies() {
  local source="$1" target="$2" name scope member resolved
  mkdir -p -- "$target"
  while IFS= read -r -d '' name; do
    name="${name##*/}"
    if [[ "$name" == "@mimo-ai" ]]; then
      mkdir -p -- "$target/@mimo-ai"
      for member in shared plugin sdk; do
        if [[ -d "$worktree/packages/$member" ]]; then
          ln -s "$worktree/packages/$member" "$target/@mimo-ai/$member"
        fi
      done
      while IFS= read -r -d '' scope; do
        member="${scope##*/}"
        [[ "$member" == shared || "$member" == plugin || "$member" == sdk ]] && continue
        resolved="$(python3 -c 'import os,sys; print(os.path.realpath(sys.argv[1]))' "$scope")"
        ln -s "$resolved" "$target/@mimo-ai/$member"
      done < <(find "$source/@mimo-ai" -mindepth 1 -maxdepth 1 -print0 2>/dev/null)
    elif [[ "$name" == @* ]]; then
      mkdir -p -- "$target/$name"
      while IFS= read -r -d '' scope; do
        member="${scope##*/}"
        resolved="$(python3 -c 'import os,sys; print(os.path.realpath(sys.argv[1]))' "$scope")"
        ln -s "$resolved" "$target/$name/$member"
      done < <(find "$source/$name" -mindepth 1 -maxdepth 1 -print0)
    else
      resolved="$(python3 -c 'import os,sys; print(os.path.realpath(sys.argv[1]))' "$source/$name")"
      ln -s "$resolved" "$target/$name"
    fi
  done < <(find "$source" -mindepth 1 -maxdepth 1 -print0)
}
[[ ! -e "$worktree/node_modules" && ! -L "$worktree/node_modules" ]] || fail "target worktree unexpectedly contains node_modules"
link_dependencies "$deps_root" "$worktree/node_modules"
while IFS= read -r -d '' package_deps; do
  relative_deps="${package_deps#"$reference_checkout/packages/"}"
  [[ "$relative_deps" != "$package_deps" ]] || fail "unexpected package dependency path: $package_deps"
  package_path="${relative_deps%/node_modules}"
  target_deps="$worktree/packages/$package_path/node_modules"
  [[ ! -e "$target_deps" && ! -L "$target_deps" ]] || fail "target worktree unexpectedly contains package node_modules: $package_path"
  link_dependencies "$package_deps" "$target_deps"
done < <(find "$reference_checkout/packages" -mindepth 2 -maxdepth 2 -type d -name node_modules -print0)

codex_file="$worktree/$CODEX_SKILL"
[[ -f "$codex_file" ]] || fail "target ref has no bundled Codex skill: $CODEX_SKILL"
if ! grep -qF "$CODEX_MARKER" "$codex_file"; then
  codex_tmp="$(mktemp "$(dirname -- "$codex_file")/.codex-skill.XXXXXXXX")"
  awk -v marker="$CODEX_MARKER" -v contract="$codex_contract" '
    { line[NR] = $0 }
    END {
      close_at = 0
      if (NR >= 1 && line[1] == "---")
        for (i = 2; i <= NR; i++) if (line[i] == "---") { close_at = i; break }
      if (!close_at) exit 2
      for (i = 1; i <= NR; i++) {
        print line[i]
        if (i != close_at) continue
        print ""
        print marker
        print "> **AUTHORITATIVE ON THIS MACHINE — read this before running `codex`.**"
        print "> The invocation surface (verified model list and effort routing, the flag"
        print "> matrix and its `exec`-vs-subcommand trap, the detached launch form,"
        print "> monitoring, and resume) is the global `/codex-run` contract at"
        print "> `" contract "`. It is machine-verified against the installed CLI and"
        print "> is the source of truth. This bundled skill is generic upstream"
        print "> guidance: where the two disagree, `/codex-run` wins."
      }
    }' "$codex_file" >"$codex_tmp" || fail "could not insert the Codex pointer after frontmatter"
  mv -f -- "$codex_tmp" "$codex_file"
fi
grep -qF "$CODEX_MARKER" "$codex_file" || fail "Codex pointer is missing from the build input"

for name in "${PRUNED_SKILLS[@]}"; do
  rm -rf -- "$worktree/$BUNDLE_ROOT/$name"
  [[ ! -e "$worktree/$BUNDLE_ROOT/$name" ]] || fail "could not prune bundled skill $name"
done

if [[ -z "$models_catalog" ]]; then
  models_catalog="$scratch/models-catalog.json"
  MIMO_MODELS_SNAPSHOT_JS="$snapshot_js" MIMO_MODELS_CATALOG_OUT="$models_catalog" \
    env "${build_env[@]}" "$bun_bin" -e '
      import { pathToFileURL } from "node:url"
      const module = await import(pathToFileURL(process.env.MIMO_MODELS_SNAPSHOT_JS).href)
      if (!module.snapshot || typeof module.snapshot !== "object") throw new Error("invalid model snapshot export")
      await Bun.write(process.env.MIMO_MODELS_CATALOG_OUT, JSON.stringify(module.snapshot))
    '
fi
[[ -s "$models_catalog" ]] || fail "offline model catalog is empty"

short_commit="$(git -C "$repo" rev-parse --short=12 "$commit")"
build_version="0.0.0-embedding-experiment.${short_commit}.$(date -u +%Y%m%dT%H%M%SZ).$$"
printf 'Building detached commit %s with version %s\n' "$commit" "$build_version"
(
  cd -- "$worktree/packages/cli"
  env "${build_env[@]}" \
    MODELS_DEV_API_JSON="$models_catalog" \
    MIMOCODE_MODELS_URL="http://127.0.0.1:1" \
    MIMOCODE_VERSION="$build_version" \
    MIMOCODE_CHANNEL="embedding-experiment" \
    MIMOCODE_COMMIT_SHA="$commit" \
    "$bun_bin" script/build.ts --single --skip-install
)

case "$(uname -s):$(uname -m)" in
  Linux:x86_64) target="mimocode-linux-x64" ;;
  Linux:aarch64|Linux:arm64) target="mimocode-linux-arm64" ;;
  Darwin:x86_64) target="mimocode-darwin-x64" ;;
  Darwin:arm64) target="mimocode-darwin-arm64" ;;
  *) fail "unsupported single-build host: $(uname -s) $(uname -m)" ;;
esac
binary="$worktree/packages/cli/dist/$target/bin/mimo"
[[ -x "$binary" ]] || fail "build output not found: $binary"
grep -aFq "$CODEX_MARKER" "$binary" || fail "compiled artifact is missing the bundled Codex pointer"
grep -aFq "$codex_contract" "$binary" || fail "compiled artifact is missing the Codex contract path"

cp -- "$binary" "$stage/mimo-embedding"
cp -- "$worktree/packages/cli/script/semindex-semantic.py" "$stage/semindex-semantic.py"
cp -- "$worktree/packages/cli/script/semindex.py" "$stage/semindex.py"
[[ -f "$worktree/script/mimo-embedding-experiment" ]] || fail "specified ref does not contain the experimental launcher"
cp -- "$worktree/script/mimo-embedding-experiment" "$stage/mimo-embedding-experiment"
chmod 755 "$stage/mimo-embedding" "$stage/semindex.py" "$stage/mimo-embedding-experiment"
chmod 644 "$stage/semindex-semantic.py"
printf '%s\n' "$build_version" >"$stage/mimo-embedding.version"
{
  printf 'commit=%s\nversion=%s\nchannel=embedding-experiment\nbun=%s\n' \
    "$commit" "$build_version" "$actual_bun"
  if command -v sha256sum >/dev/null 2>&1; then
    catalog_hash="$(sha256sum "$models_catalog" | awk '{print $1}')"
  else
    catalog_hash="$(shasum -a 256 "$models_catalog" | awk '{print $1}')"
  fi
  printf 'models_catalog_sha256=%s\n' "$catalog_hash"
} >"$stage/build-info.txt"

git -C "$repo" worktree remove --force "$worktree"
rm -rf -- "$scratch"
scratch=""
mv -- "$stage" "$artifact_dir"
stage=""
printf 'Experimental artifact ready: %s\nBinary: %s/mimo-embedding\nLauncher: %s/mimo-embedding-experiment\n' \
  "$artifact_dir" "$artifact_dir" "$artifact_dir"
