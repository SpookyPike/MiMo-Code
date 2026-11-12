# Embedding A/B benchmark — inconclusive pilot

The controlled benchmark did not pass its smoke gate. **No performance, token-saving or task-success improvement can be established**, and no upstream PR was opened. Results and each preserved attempt are in `benchmarks/embedding-ab/results.json` and the adjacent `smoke*.json` files.

Both arms targeted the real `semantic-failure.ts` Bearer-token redaction task with `bailian-token-plan-openai/deepseek-v4.1-flash-1017`. The test used fresh profiles, databases and disposable cloned worktrees. Experimental gates were enabled. One synthetic project-memory note was indexed for the test; it is a constructed fixture, not a measured past production experience. The negative-control filesystem task and all requested repetitions remain unrun.

| Attempt | Outcome | Wall time | Input / output | Cache reads |
|---|---|---:|---:|---:|
| Baseline startup 1 | SQLite WAL startup failed; no model step | 4.07 s | unavailable | unavailable |
| Baseline startup 2 | SQLite WAL startup failed; no model step | 2.36 s | unavailable | unavailable |
| Baseline, 8-step cap | stopped at step guard; verifier failed | 71.08 s | 47,438 / 1,230 | 217,856 |
| Baseline, 12-step cap | stopped at step guard; verifier failed | 118.47 s | 45,764 / 2,956 | 395,264 |
| Candidate, 12-step / 180 s | timed out; verifier returned success, task completion and model activity unverified | 180 s | unavailable | unavailable |

The candidate database contained one synthetic part tagged `memory.hybridSearch`, which is evidence that an injection was persisted. The CLI JSON stream supplied no step/tool events or usage for that attempt. The verifier success is not sufficient to establish that the task completed or attribute any improvement. Neither timing nor tokens can be compared as a completed-task A/B result.

The runner initially mounted the SQLite DB without a writable parent; this was fixed before the later runs. It then stopped on the configured budget, and its cost field reported zero for the selected subscription provider. Zero is not a verified actual charge. The [Alibaba Cloud pay-as-you-go price table](https://www.alibabacloud.com/help/en/model-studio/model-pricing) has region and time-dependent rates; those rates do not establish the user's token-plan charge or credit consumption. Cost remains unknown. Raw model event streams were not retained by this draft, so required full per-run telemetry, cache analysis and causal attribution are incomplete.

No other comparisons were run because the pilot was unstable and incomplete. Next steps: investigate candidate first-response/event-stream behavior and the verifier discrepancy, capture privacy-safe raw events, validate the negative control and scope, then rerun a bounded comparable pair before considering repetitions. Any upstream contribution needs a separately verified clean branch without the personal overlay, paths, credentials or private data.
