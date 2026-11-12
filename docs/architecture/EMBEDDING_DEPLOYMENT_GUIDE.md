# Experimental embedding build and launch

This workflow produces an isolated experimental MiMoCode artifact from an explicit commit or ref. It does not install dependencies, replace `mimo`/`mimo.real`, update the checkout, attest indexes, build indexes, or start an interactive runtime.

## Build from a pinned ref

Use the worktree containing `build-embedding-experiment.sh` and name the final commit explicitly:

```bash
./script/build-embedding-experiment.sh \
  --ref <final-commit-or-ref> \
  --artifact-dir /tmp/mimo-embedding-example
```

The target must descend from overlay commit `b3a93f68`; this keeps the six pre-existing build patches in the overlay commit in the tested build. `--check-only` runs preflight checks without creating a worktree or artifact:

```bash
./script/build-embedding-experiment.sh \
  --ref <final-commit-or-ref> \
  --artifact-dir /tmp/mimo-embedding-example \
  --check-only
```

The build uses Bun **1.3.14** and invokes `packages/cli/script/build.ts --single --skip-install`. It creates a detached temporary Git worktree and assembles root and package-local dependency overlays from symlinks into the reference checkout's existing `node_modules` trees. Workspace `@mimo-ai` links are redirected into the detached target ref, so the target source is built rather than the reference checkout's workspace source. It never invokes a package installer; the linked dependencies are used for reads only.

The model-snapshot export, build process and the build script's compiled `--version` smoke command run with a temporary `HOME`, `MIMOCODE_HOME`, `MIMOCODE_CONFIG_DIR`, DB path, XDG config/data/cache/state paths, semindex paths and semantic gates disabled. Inherited `MIMOCODE_CONFIG`, `MIMOCODE_CONFIG_CONTENT`, and `MIMOCODE_CONFIG_DEFAULTS` overrides are cleared for these subprocesses. Those locations live under the temporary build scratch directory and are removed with the worktree, so a smoke command cannot initialize or clear the caller's normal MiMoCode data/cache roots or load caller-supplied config content.

The script mirrors the updater's build-only skill changes in that temporary worktree. It inserts the local `/codex-run` pointer after the bundled Codex skill's YAML frontmatter, then removes these six bundles before compilation: `claude-code`, `grok-build`, `modern-python-toolchain`, `loop`, `mate`, and `sales`. It verifies the compiled binary contains the Codex pointer and its contract path. The temporary worktree is removed on success or failure.

For the offline model catalog, the default is the generated `models-snapshot.js` from the sibling `MiMo-Code-main` reference checkout. The script exports that snapshot to temporary JSON and passes it to `generate.ts`; it does not fetch `models.dev` or use the test fixture catalog. If no reference checkout is available, pass a valid raw catalog JSON file:

```bash
./script/build-embedding-experiment.sh \
  --ref <final-commit-or-ref> \
  --artifact-dir /tmp/mimo-embedding-example \
  --reference-checkout /path/to/reference-checkout

# Or provide an offline models.dev catalog directly:
./script/build-embedding-experiment.sh \
  --ref <final-commit-or-ref> \
  --artifact-dir /tmp/mimo-embedding-example \
  --models-catalog /tmp/models-catalog.json
```

The artifact directory must not already exist. It contains `mimo-embedding`, the `mimo-embedding-experiment` launcher, `semindex-semantic.py`, the maintained `semindex.py`, and build metadata. The binary is built with a unique `0.0.0-embedding-experiment...` version and the non-`local` `embedding-experiment` channel. Its extracted bundled skills therefore use a version-specific directory rather than the installed `local` skills directory, including when shared data is explicitly selected.

Run the non-building safety and launcher checks with:

```bash
script/test-embedding-experiment.sh
```

The script uses a synthetic catalog, fake dependency directories, and a temporary password file under `${TMPDIR:-/tmp}`. It runs only `--check-only` for build preflight and a harmless fixture executable for launcher behavior; it does not launch MiMoCode or read installed password contents.

## Launch defaults and data isolation

Run the launcher from the artifact directory:

```bash
/tmp/mimo-embedding-example/mimo-embedding-experiment
```

All semantic gates default to `false`, including the master gate. The launcher sets `MIMOCODE_SEMINDEX_HELPER` to the adjacent helper and, by default, uses a version-specific `MIMOCODE_HOME` under:

```text
~/.local/share/mimocode/embedding-experiment/<build-version>
```

In this isolated mode, the CLI's config, DB and memory files live under that `MIMOCODE_HOME`. The wrapper points the maintainer at the corresponding `data/mimocode.db`, `data/memory`, and `data/semindex` paths. They start empty; the binary will not see the installed CLI's history, memory, config, or semantic indexes. A semantic search therefore stays unavailable until matching data and a verified index are prepared in those paths.

The CLI still runs in the caller's current project. Project-local configuration and explicitly supplied environment values can affect that run. Setting `MIMOCODE_CONFIG_DIR` or `MIMOCODE_HOME` yourself overrides the corresponding defaults. The wrapper rejects relative `MIMOCODE_HOME` paths.

For a manual evaluation against the existing installed DB, memory tree, and semindex data, opt in to shared XDG data explicitly:

```bash
env -u MIMOCODE_HOME \
  /tmp/mimo-embedding-example/mimo-embedding-experiment --shared-data
```

`--shared-data` is refused if `MIMOCODE_HOME` is already set. In shared mode, the CLI uses the ordinary XDG config/data roots; semindex reads the default `~/.local/share/semindex` generation, and the maintainer reads `~/.local/share/mimocode/mimocode.db` plus `~/.local/share/mimocode/memory`. Existing config and data are then visible to the experimental binary. Normal CLI startup and writes also use those shared locations, so use this mode only when you intend to evaluate against that existing state. You can instead provide explicit `SEMINDEX_HOME`, `SEMINDEX_DB`, and `SEMINDEX_MEMORY_DIR` values when the index and authoritative sources live elsewhere.

In shared mode only, if `MIMOCODE_SERVER_PASSWORD` is unset and `$HOME/.local/share/acpbot/server-password` is readable, the launcher exports that file's value to preserve the existing local API integration. It never prints the value and preserves an already inherited password. Isolated mode does not read this shared credential file.

## Explicit index preparation

Legacy `.npy`/JSON indexes are unverified and are never upgraded automatically. To snapshot and attest an existing legacy corpus, explicitly run the helper with the data paths you intend to use:

```bash
SEMINDEX_HOME="$HOME/.local/share/semindex" \
SEMINDEX_MODEL=embeddinggemma2 \
SEMINDEX_OLLAMA=http://localhost:11434 \
python3 /tmp/mimo-embedding-example/semindex-semantic.py --attest memory
```

For trajectory history, use `--attest traj`. Attestation preserves the legacy files and publishes a versioned snapshot. It checks vector shape, dtype, finiteness and normalization, verifies the resident Ollama model digest, and compares up to three document embeddings with that model. This sample is only a compatibility check for those sampled rows; it does **not** prove every legacy vector was produced by that model. Attestation is an explicit operator action, never a search side effect.

After attestation, incremental refresh is an explicit operation. For example:

```bash
SEMINDEX_HOME="$HOME/.local/share/semindex" \
SEMINDEX_DB="$HOME/.local/share/mimocode/mimocode.db" \
SEMINDEX_MEMORY_DIR="$HOME/.local/share/mimocode/memory" \
python3 /tmp/mimo-embedding-example/semindex.py update memory

SEMINDEX_HOME="$HOME/.local/share/semindex" \
SEMINDEX_DB="$HOME/.local/share/mimocode/mimocode.db" \
python3 /tmp/mimo-embedding-example/semindex.py update traj
```

`update` refuses missing indexes; use the explicit `build memory` or `build traj` command for a new full index. Trajectory updates reconcile the bounded source snapshot and reuse vectors for unchanged chunks. The resident model tag and digest must match the published generation.

## Feature gates

Enable the complete experimental stack only when you are ready to test each behavior:

```bash
MIMOCODE_SEMANTIC_ENABLED=true \
MIMOCODE_SEMANTIC_MEMORY=true \
MIMOCODE_SEMANTIC_HISTORY=true \
MIMOCODE_SEMANTIC_FAILURE=true \
MIMOCODE_SEMANTIC_REBUILD=true \
MIMOCODE_SEMANTIC_INJECT=true \
/tmp/mimo-embedding-example/mimo-embedding-experiment --shared-data
```

For the individual-disable examples below, first export the gates for this shell; each command then overrides only the named gate for that invocation:

```bash
export MIMOCODE_SEMANTIC_ENABLED=true MIMOCODE_SEMANTIC_MEMORY=true MIMOCODE_SEMANTIC_HISTORY=true
export MIMOCODE_SEMANTIC_FAILURE=true MIMOCODE_SEMANTIC_REBUILD=true MIMOCODE_SEMANTIC_INJECT=true
```

Each feature can be disabled independently while other gates remain enabled:

```bash
MIMOCODE_SEMANTIC_MEMORY=false  /tmp/mimo-embedding-example/mimo-embedding-experiment --shared-data
MIMOCODE_SEMANTIC_HISTORY=false /tmp/mimo-embedding-example/mimo-embedding-experiment --shared-data
MIMOCODE_SEMANTIC_FAILURE=false /tmp/mimo-embedding-example/mimo-embedding-experiment --shared-data
MIMOCODE_SEMANTIC_REBUILD=false /tmp/mimo-embedding-example/mimo-embedding-experiment --shared-data
MIMOCODE_SEMANTIC_INJECT=false /tmp/mimo-embedding-example/mimo-embedding-experiment --shared-data
```

The master switch disables the full stack regardless of individual feature flags:

```bash
MIMOCODE_SEMANTIC_ENABLED=false /tmp/mimo-embedding-example/mimo-embedding-experiment --shared-data
```

Search never creates or rebuilds an index. Each consumer remains responsible for revalidating current source identity and content before it displays or injects a candidate.

## Promotion and rollback

Keep the experiment under its own command name. Do not replace `mimo` or `mimo.real`. After reviewing an artifact, promote it into a versioned directory and add a separate launcher symlink:

```bash
release="$HOME/.local/share/mimocode/embedding-experiments/<build-version>"
mkdir -p "$(dirname "$release")"
cp -a /tmp/mimo-embedding-example "$release"
ln -s "$release/mimo-embedding-experiment" "$HOME/.local/bin/mimo-embedding-experiment"
```

The wrapper resolves its symlink before locating the adjacent binary and helper. To roll back the promotion, remove only the experimental launcher link and, if desired, that versioned release directory:

```bash
rm "$HOME/.local/bin/mimo-embedding-experiment"
rm -rf "$HOME/.local/share/mimocode/embedding-experiments/<build-version>"
```

The installed `mimo` and `mimo.real` paths are not part of this workflow.

## Delivered experimental build

The tested build from commit `3c8bbaee9288eb970ae04d1143479c0ac2800cf1` is available at:

```text
/home/spooky/.local/share/mimo-embedding-experimental/build-3c8bbaee/mimo-embedding-experiment
```

For example, invoke that launcher directly with no flags for isolated default-off operation. To use the complete-stack examples above, replace `/tmp/mimo-embedding-example/mimo-embedding-experiment` with this path. The binary, matching helpers, version and build metadata reside next to the launcher. The installed `mimo` and `mimo.real` were not replaced.
