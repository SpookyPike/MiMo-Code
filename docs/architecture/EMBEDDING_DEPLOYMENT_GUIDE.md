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

The artifact directory must not already exist. It contains `mimo-embedding`, the `mimo-embedding-experiment` launcher, `semindex-semantic.py`, the maintained `semindex.py`, and build metadata. The binary is built with a unique `0.0.0-embedding-experiment...` version and the non-`local` `embedding-experiment` channel. Its extracted bundled skills therefore use a version-specific directory rather than the installed `local` skills directory.

Run the non-building safety and launcher checks with:

```bash
script/test-embedding-experiment.sh
```

The script uses a synthetic catalog, fake dependency directories, and a temporary password file under `${TMPDIR:-/tmp}`. It runs only `--check-only` for build preflight and a harmless fixture executable for launcher behavior; it does not launch MiMoCode or read installed password contents.

## Launch defaults and data isolation

The user-facing command is `mimo-exp`, installed as `/home/spooky/.local/bin/mimo-exp` and currently linked to `/home/spooky/.local/share/mimo-embedding-experimental/build-a03c78d0/mimo-embedding-experiment`. Its source is `a03c78d07a62379a915aeb382e09717fa1a099d6`. The artifact contains the `mimo-embedding-experiment` launcher. Use the launcher's own help option to inspect wrapper behavior, while ordinary CLI help is passed through:

```bash
mimo-exp --launcher-help
mimo-exp --help
```

The default launch uses the existing MiMo configuration and shared XDG data roots. It sets the master semantic gate and all six feature gates to `true` unless an explicit environment override is supplied. The launcher points `MIMOCODE_SEMINDEX_HELPER` at the adjacent helper and `MIMOCODE_SEMINDEX_UPDATER` at the adjacent maintained writer. `--shared-data` is a compatibility alias for the default behavior.

The launcher does not run automatic binary updates. The Memory and History tool descriptions and query schemas reflect the active semantic flags: when enabled they describe BM25 plus local semantic retrieval and its lexical fallback; when disabled, their original descriptions and schemas remain in use.

Shared mode reads the normal config, DB, memory tree, and semindex roots. Normal CLI startup and writes also use those locations. If `MIMOCODE_SERVER_PASSWORD` is unset and `$HOME/.local/share/acpbot/server-password` is readable, the launcher exports its value for the existing local API integration; it does not print the value and preserves an inherited password. The CLI still runs in the caller's current project, and project-local configuration or explicit environment values can affect the run.

Use `--isolated-data` to opt into a version-specific `MIMOCODE_HOME` under `~/.local/share/mimocode/embedding-experiment/<build-version>`. By default its DB, memory, and semindex roots start empty under that home. An explicitly supplied absolute `MIMOCODE_HOME` is respected and uses that home's existing data; relative paths are rejected. `MIMOCODE_CONFIG_DIR` and the other explicit configuration environment overrides remain effective. Isolated mode does not read the shared password file.

Each of the seven gates can be explicitly overridden. Setting `MIMOCODE_SEMANTIC_ENABLED=false` is the kill switch for the complete semantic stack, regardless of individual feature values. Feature gates are `MIMOCODE_SEMANTIC_MEMORY`, `_HISTORY`, `_FAILURE`, `_REBUILD`, `_INJECT`, and `_INDEX`.

## Index snapshots and manual updates

Attested, versioned snapshots for the existing memory and trajectory corpora have been prepared from the legacy indexes without reindexing them. Attestation checked three sample documents per corpus; minimum cosine was 1.0 for memory and 0.99999988 for trajectory. This sample check is not a claim about relevance or a proof of every vector's full provenance. The original `.npy`/JSON files remain untouched. Search never builds or updates an index. Attestation and index maintenance remain explicit operator actions.

Legacy `.npy`/JSON indexes are unverified and are never upgraded automatically. If preparing a different data root, an operator may snapshot and attest a corpus by explicitly running the helper with the intended paths. Derive the installed artifact directory from the command so the matching helper is used:

```bash
artifact_dir="$(dirname "$(readlink -f "$(command -v mimo-exp)")")"
SEMINDEX_HOME="$HOME/.local/share/semindex" \
SEMINDEX_MODEL=embeddinggemma2 \
SEMINDEX_OLLAMA=http://localhost:11434 \
python3 "$artifact_dir/semindex-semantic.py" --attest memory
```

For trajectory history, use `--attest traj`. Attestation preserves the legacy files and publishes a versioned snapshot. It checks vector shape, dtype, finiteness and normalization, verifies the resident Ollama model digest, and compares up to three document embeddings with that model. This sample is only a compatibility check for those sampled rows; it does **not** prove every legacy vector was produced by that model. Attestation is an explicit operator action, never a search side effect.

After attestation, incremental refresh is an explicit operation. For example:

```bash
artifact_dir="$(dirname "$(readlink -f "$(command -v mimo-exp)")")"
SEMINDEX_HOME="$HOME/.local/share/semindex" \
SEMINDEX_DB="$HOME/.local/share/mimocode/mimocode.db" \
SEMINDEX_MEMORY_DIR="$HOME/.local/share/mimocode/memory" \
python3 "$artifact_dir/semindex.py" update memory

SEMINDEX_HOME="$HOME/.local/share/semindex" \
SEMINDEX_DB="$HOME/.local/share/mimocode/mimocode.db" \
python3 "$artifact_dir/semindex.py" update traj
```

`update` refuses missing indexes; use the explicit `build memory` or `build traj` command for a new full index. Trajectory updates reconcile the bounded source snapshot and reuse vectors for unchanged chunks. The resident model tag and digest must match the published generation.

## Write-driven maintenance

When `MIMOCODE_SEMANTIC_INDEX` is enabled and the launcher supplied `MIMOCODE_SEMINDEX_UPDATER`, the running CLI keeps the index level with the lexical writers. It observes two completed writes and coalesces them: `File.Event.Edited` for files under the memory root, and `History.Event.Indexed`, which the history writer publishes only after its lexical row lands or is removed. After a three-second quiet period it runs the updater for exactly the affected sources:

```bash
semindex.py update memory --source /path/to/MEMORY.md
semindex.py update traj --source <part-id> --drop <removed-part-id>
```

A targeted run re-reads only the named sources, so it costs one read and one embed per changed chunk instead of a full source scan. It never infers deletion from absence, so it cannot prune the rest of the generation; explicit removals use `--drop`, and a batch above 400 targets is split into several targeted runs rather than widened to a full reconcile. Deletions caused by paths no targeted run can see, and anything written while the process was not running, are caught by the full `update memory` and `update traj` the watcher runs once at startup.

This is maintenance, not a search side effect: search still never creates, updates or rebuilds an index, and it never waits for one. A lagging index costs recall, not correctness, because every candidate is revalidated against the live source before display. Each corpus has a single writer (the flock plus the serialized child process), and a failed or refused run leaves the previous generation published. `MIMOCODE_SEMANTIC_INDEX=false` turns the watcher off and returns the index to manual-only maintenance.

## Feature gates

All gates are enabled by default in the experimental launcher. Automatic updates are disabled for this experimental command to protect the separate installed build. To explicitly enable them in the current shell:

```bash
MIMOCODE_SEMANTIC_ENABLED=true \
MIMOCODE_SEMANTIC_MEMORY=true \
MIMOCODE_SEMANTIC_HISTORY=true \
MIMOCODE_SEMANTIC_FAILURE=true \
MIMOCODE_SEMANTIC_REBUILD=true \
MIMOCODE_SEMANTIC_INJECT=true \
MIMOCODE_SEMANTIC_INDEX=true \
mimo-exp
```

For the individual-disable examples below, first export the gates for this shell; each command then overrides only the named gate for that invocation:

```bash
export MIMOCODE_SEMANTIC_ENABLED=true MIMOCODE_SEMANTIC_MEMORY=true MIMOCODE_SEMANTIC_HISTORY=true
export MIMOCODE_SEMANTIC_FAILURE=true MIMOCODE_SEMANTIC_REBUILD=true MIMOCODE_SEMANTIC_INJECT=true
export MIMOCODE_SEMANTIC_INDEX=true
```

Each feature can be disabled independently while other gates remain enabled:

```bash
MIMOCODE_SEMANTIC_MEMORY=false  mimo-exp
MIMOCODE_SEMANTIC_HISTORY=false mimo-exp
MIMOCODE_SEMANTIC_FAILURE=false mimo-exp
MIMOCODE_SEMANTIC_REBUILD=false mimo-exp
MIMOCODE_SEMANTIC_INJECT=false mimo-exp
MIMOCODE_SEMANTIC_INDEX=false  mimo-exp
```

The master switch disables the full stack regardless of individual feature flags:

```bash
MIMOCODE_SEMANTIC_ENABLED=false mimo-exp
```

Search never creates or rebuilds an index. Index maintenance is driven by the lexical writes described above, and each consumer remains responsible for revalidating current source identity and content before it displays or injects a candidate.

## Promotion and rollback

Keep the experiment under its own command name, `mimo-exp`. Do not replace `mimo` or `mimo.real`. The `mimo-exp` symlink is already installed at `/home/spooky/.local/bin/mimo-exp` and points to the delivered launcher below. Do not create a duplicate link. Verify its current target with:

```bash
readlink -f "$(command -v mimo-exp)"
```

The wrapper resolves its symlink before locating the adjacent binary and helper. To roll back the promotion, remove only the experimental launcher link and, if desired, that versioned release directory:

```bash
rm "$HOME/.local/bin/mimo-exp"
rm -rf "$HOME/.local/share/mimocode/embedding-experiments/<build-version>"
```

The installed `mimo` and `mimo.real` paths are not part of this workflow.

## Delivered experimental build

The installed command is `/home/spooky/.local/bin/mimo-exp`, linked to:

```text
/home/spooky/.local/share/mimo-embedding-experimental/build-a03c78d0/mimo-embedding-experiment
```

It was built from `a03c78d07a62379a915aeb382e09717fa1a099d6`. The installed `mimo` and `mimo.real` are not replaced.

## Updating the experimental build

`update-mimo-exp check` fetches upstream main and reports whether the existing experimental branch is behind. `update-mimo-exp status` shows the current branch and installed link. Run `update-mimo-exp` or `update-mimo-exp update` to merge upstream into that branch, run packaging, typecheck and focused regression gates, build a new versioned artifact, and atomically promote the `mimo-exp` link only after success. It refuses tracked modifications or merge conflicts, preserves untracked files and does not change `mimo` or `mimo.real`. Running MiMo processes continue with their existing executable; restart `mimo-exp` to use the new artifact.
