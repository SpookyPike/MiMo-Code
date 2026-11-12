# Embedding A/B benchmark — preparation checkpoint

**Status: not run.** No paid model comparisons, task-quality results, token savings, or speedups have been measured. No upstream PR has been opened. The requested A/B benchmark is incomplete.

The selected model is `bailian-token-plan-openai/deepseek-v4.1-flash-1017`. Both installed binaries support `run --format json`, `--model`, `--variant`, `--dir`, and `--title`. A fixed title avoids an additional title-generation call outside the regular step events. JSON step events can report input/output/reasoning/cache tokens and cost, but missing fields must be recorded as unavailable rather than zero.

Draft preparation lives under `benchmarks/embedding-ab/`. It uses real repository targets: Bearer-token redaction in failure retrieval and file creation permissions. The unmodified-source redaction verifier failed at the intended secret-survives assertion. The filesystem verifier was revised after an earlier version hung and must be rerun and independently validated. The runner and profile helper remain **drafts**, not approved for paid execution.

Before any model calls: review and prove isolation of child credentials, private dependencies, per-run databases and memory; confirm all candidate features are enabled; verify automatic-injection observability and independent test behavior; run the initial pair and stop if invalid; preserve every run including failures. Do not infer that model similarity indicates success. Complete the requested 12-run cap, metrics, regression suite and build only after these gates.

The local implementation branch contains personal patch overlays and machine-specific documentation. A clean upstream branch must be based on a freshly verified upstream main and must exclude those changes and private data. An upstream PR is conditional on successful validation and measured benefit.
