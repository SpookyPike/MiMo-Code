# Upstream

- Source: https://github.com/magnus919/agent-skills (`software-architecture/`)
- Revision installed: `affec9d` (2026-10-04)
- License: MIT (`LICENSE.md` alongside this file)

## Local modifications (minimal)

The upstream collection is a coherent ~200-skill library whose SKILL.md files
cross-link sibling skills. Only a subset is installed here, so references to
non-installed siblings were converted to plain inline-code mentions (keeping the
skill name and the routing intent) or retargeted to the installed equivalent.
Nothing else was reworded.

1. **Reference Guide**, replication/partitioning/coordination row: dropped the
   `../programming-principles/references/designing-data-intensive-apps.*.md`
   link, because `programming-principles` is not installed. The row now points
   only at the skill's own `references/distributed-workflows-and-consistency.md`.
2. **Closing paragraph after the Reference Guide**: removed the DDIA ownership
   split and the sibling routing list; replaced with a statement that
   unsupplied coverage must be reported as unavailable rather than invented.
3. **Ownership Boundaries**: ADR handoff retargeted from the non-installed
   `adr-authoring` to the installed `documentation-and-adrs`, which owns ADR
   creation in this setup.

Cross-skill mentions elsewhere in "Ownership Boundaries" were left as prose.
They are ownership guidance (which concern is *not* this skill's), and the agent
can see which skills are actually installed from its skill list.

## Re-apply after an upstream update

Diff this directory against `software-architecture/` upstream and re-apply the
three edits above. All are small and localised: one table row, one paragraph,
one list item.