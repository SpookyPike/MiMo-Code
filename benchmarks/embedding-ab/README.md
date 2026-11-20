# Headless embedding A/B harness

This harness compares one baseline and one semantic-enabled MiMoCode run for each
coding task. The tasks are grounded in separate parts of the actual MiMoCode source
checkout and each runs in a fresh detached worktree created from a full disposable
clone. The bearer-redaction task is the memory-positive case; the filesystem
creation-mode task is an unrelated negative control. The memory note cites the real
`f22e9c3b` separator-sanitization change and contains no credential value.

The tasks are deliberately narrow repository maintenance changes, not a broad
software engineering benchmark. They test whether relevant historical evidence
changes work on these two concrete cases; results should not be generalized to all
coding tasks or models. Both arms use the same source commit, exact model reference,
agent, title format, and task text.

## Safe preflight

From the repository root:

```sh
python3 benchmarks/embedding-ab/run.py
python3 benchmarks/embedding-ab/run.py --help
```

These commands make no model or embedding requests. Execution is disabled by
default.

## Prepare and run the smoke pair

The candidate artifact must resolve to the installed experimental launcher with its
binary and adjacent semantic helper. Local Ollama must have the configured
`SEMINDEX_MODEL` (default `embeddinggemma2`). The harness builds and verifies one
memory generation from the synthetic fixture note; this is index preparation only,
not an embedding speed measurement. Each task run gets a newly prepared profile,
isolated DB, private HOME/XDG directories, and a fresh worktree. Candidate profiles
receive an immutable copied generation whose exact source paths are rebound and
reverified; the baseline has the same memory note but semantic flags are unset. The
agent runs in bubblewrap with the host filesystem read-only; only its worktree,
private profile, run database, and disposable clone's Git metadata are writable.

```sh
python3 benchmarks/embedding-ab/run.py \
  --execute --allow-provider-calls \
  --prepare-index --allow-local-embedding \
  --smoke-only
```

The smoke pair is the first two provider-backed runs. The harness stops immediately
if either process fails, the candidate does not pass the protected bearer-redaction
verifier, the candidate reports no vector semantic hits or persisted semantic
injection, or the baseline reports semantic evidence. Both arms must provide cost
telemetry. Positive reported cost is capped at $1 per run and $6 per study. If the
provider reports zero, monetary cost is recorded as unknown; the step and timeout
caps still apply. The verifier source lives outside the model worktree and is copied in
after each run before test execution, so edits to task tests cannot weaken this
acceptance check.

## Full bounded run

After reviewing smoke results, the full run performs three paired repetitions per
task (12 process runs maximum), alternating baseline-first and candidate-first
ordering. The first pair is the smoke gate; failure prevents later calls.

```sh
python3 benchmarks/embedding-ab/run.py \
  --execute --allow-provider-calls \
  --prepare-index --allow-local-embedding \
  --max-runs 12 --repetitions 3 \
  --results /tmp/example/embedding-ab-results.json
```

Each run is bounded to at most 8 model steps and 150 seconds by default (hard caps
are 12 steps and 180 seconds). Event summaries record steps, tool events, persisted
retrieval origins, input/output/reasoning/cache token counts, provider-reported cost,
process status, and the protected regression verifier result. No raw event logs,
provider errors, or credentials are saved. Cost and tokens come only from runtime
`step_finish` usage fields; zero reported cost is not treated as a $0 estimate.

The runner uses the exact configured reference
`bailian-token-plan-openai/deepseek-v4.1-flash-1017` for both arms, and never makes
paid requests unless both execution flags are present. All temporary profiles,
credentials, worktrees, DBs, memory files, and indexes are removed when the process
exits.
