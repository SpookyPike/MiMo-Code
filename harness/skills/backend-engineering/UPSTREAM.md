# Upstream

- Source: https://github.com/magnus919/agent-skills (`backend-engineering/`)
- Revision installed: `affec9d` (2026-10-04)
- License: MIT (`LICENSE.md` alongside this file)

## Local modifications (minimal)

1. "Related Skills" list: links to non-installed siblings
   (`programming-principles`, `api-design-and-evolution`,
   `migration-engineering`, `data-engineering`,
   `secure-software-engineering`, `release-engineering`, `supabase`)
   converted to plain inline-code mentions. Links to installed siblings
   (`software-architecture`) left working.
2. PostgreSQL route retargeted from `../postgres/` to the installed
   `../postgres-production-survival/`, and its description corrected to that
   skill's actual scope (query/index/plan evidence, vacuum/bloat, locking,
   connection budgeting, online migrations) with an explicit note that
   instance operations — backups, replication, major-version upgrades — are
   not covered by any installed skill.
3. "Implementation Decision Path" step 1: `programming-principles` link
   converted to a plain mention.

## Re-apply after an upstream update

Diff against `backend-engineering/` upstream and re-apply the three edits.
