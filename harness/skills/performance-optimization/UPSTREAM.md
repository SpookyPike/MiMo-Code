# Upstream

- Source: https://github.com/magnus919/agent-skills (`performance-optimization/`)
- Revision installed: `affec9d` (2026-10-04)
- License: MIT (the collection's `LICENSE.md` is copied alongside this file)

## Local modifications (minimal)

1. Links to non-installed siblings (`site-reliability-engineering`,
   `capacity-and-cost-engineering`, `qa-methodology`,
   `product-experimentation`, `telemetry`, `grafana`,
   `frontend-engineering`, `agent-evals-and-observability`,
   `release-engineering`) converted to plain inline-code mentions. The
   `backend-engineering` link was left working.
2. `systematic-debugging` route retargeted to the installed
   `../debugging-and-error-recovery/`, and its link label corrected to match.

The whole methodology ("The loop", measurement discipline, working record,
scope routing) is unmodified.

## Re-apply after an upstream update

Diff against `performance-optimization/` upstream and re-apply the two edits.
