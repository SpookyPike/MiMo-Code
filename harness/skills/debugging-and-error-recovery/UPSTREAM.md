# Provenance

- Origin: local, single-file skill in this config directory. No upstream
  repository or installer manages it; it is not version-controlled here.
- A pre-edit copy is kept at
  `/tmp/skill-staging/debugging-and-error-recovery.SKILL.md.orig` (session-temporary).

## Local modification

One capability was missing relative to the debugging skill that was evaluated
for this role (`magnus919/agent-skills`, `systematic-debugging/`): escalation
from repeated local patching to the underlying architectural assumption.

Added:

1. **New section "Escalation: When Local Fixes Keep Failing"** — the
   fixes-attempted gate (0-2 failures → return to Step 1; 3+ → stop, do not
   attempt fix #4), the four architectural questions to ask (is the invariant
   wrong or merely unenforced; is the boundary in the wrong place; is state
   ownership ambiguous; is the failure mode unrepresentable), and an explicit
   limit so the gate does not become a licence to redesign.
2. Two entries in **Red Flags** (fourth local fix without questioning the
   assumption; fixing the same bug in a second caller instead of the shared
   function both callers use).
3. One entry in the **Verification** checklist.

Nothing else was changed. In particular the "Treating Error Output as Untrusted
Data" section was kept: it is a security control (error text, CI logs, and
third-party error payloads are an injection surface) that the evaluated
alternative did not have.

## Why the alternative was not installed

`magnus919/systematic-debugging` has the same activation conditions, the same
root-cause-first methodology, and the same regression-test output, so installing
both would be duplication. The existing skill is stronger on triage (git
bisect, layer localization, test/build/runtime decision trees) and on security,
and the only gap was the escalation rule — a small addition rather than a
skill replacement.
