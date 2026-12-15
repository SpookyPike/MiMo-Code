# Writing — the reference behind the contract

The always-on block (`hooks/writing-skills.ts`) carries the routing, the prohibitions, the
deletion right and the pointer here. Everything that only matters while drafting lives in
this file, because it is read once per deliverable instead of once per turn.

## 1. How the genre is decided

An explicit genre in the request wins. Otherwise the project's own assignment decides (a
project names its paths in its AGENTS.md), then the destination path. The reader's purpose is
the tie-breaker when the path is silent — it is the reason the table below looks the way it
does, not a licence to overrule a known destination. The table asks what the reader does with
the text:

| the reader… | genre | typical paths |
|---|---|---|
| will cite the result | PAPER | `paper/`, a manuscript, its supplement |
| will act on the result | REPORT | `REPORT.md`, `docs/`, a brief, a runbook |
| wants the road and the evidence | LEDGER | `NOTES.md`, `POSTMORTEM.md`, `review/`, `spec/`, `AGENT_LOG.md`, `CAMPAIGN.md`, `INVENTORY.md` |
| asked a question | REPLY | conversation |

Two cases the path gets wrong, so classify explicitly: an inline request for a report is a
REPORT even with no path, and a public postmortem is a LEDGER even when it is titled like a
report. Procedural documentation is a REPORT subtype.

## 2. Drafting

**Reverse outline.** Before editing, write one line per paragraph: its job for the reader, and the
evidence that carries it. A paragraph with no job, or a job with no evidence, is
cut or its missing evidence is named. This is the testable form of "one paragraph, one job".

**Section architecture** (Mensh & Kording, *Ten simple rules for structuring papers*,
PLoS Comput Biol 13(9):e1005619): context → the gap → the approach → what was observed →
what limits it. The paper's rules are about section order and one message per section;
Methods serves that argument rather than leading it.

**Open Results with the bounded claim**, then the comparator, the estimate with its units,
the uncertainty, and the consequence. "The gap decreases by 0.12 ± 0.03 eV relative to the
single-particle value" — not "we studied the gap". Say "closes" only when it reaches zero.

**Tense and voice.** Past for work performed ("we measured", "the fit converged"); present
for what a display shows and for standing facts ("Figure 2 shows", "the line narrows").
Active voice where agency matters — who chose the window, who discarded the shots.

**Hedging that carries information.** "Consistent with" states that the observation does not
discriminate between explanations; name the alternative that survives. Qualifiers that narrow different things — a systematic
and a statistical limit, say — both stay; one that narrows nothing is deleted, and a claim
that needs three of those is usually two claims.

**Numbers.** Units on every dimensional quantity (a dimensionless ratio carries none, and
says so), uncertainty with its meaning (standard error of what,
over how many), one precision per quantity across the document, and no bare "improved" —
name the quantity, the direction and the size.

**Captions** identify: the panels; the quantity plotted and its normalization; the conditions
(temperature, field, model, seed); the uncertainty shown; and whether the data are measured
or synthetic. Which pipeline produced the figure is not a caption — it is a manifest.

**Displays.** Trace each one: script → the data it read → the rendered output → the caption.
Read the rendered image, not just the code. A display whose generator changed is re-checked
even when its caption did not.

## 3. The lint layer

`hooks/prose-lint.ts` runs `vale` after a `write`/`edit` to a prose path, after a shell
command that names one, and otherwise over prose files changed since the last scan; findings
arrive in the next request and expire after two minutes. It fails open by design — it never
blocks a write.

Six `House` rules, all `warning`:

- lexical, phrase-level: `DevHistory` (our process leaking into a result), `VerdictVocab`
  (the report grading itself), `Provenance` (`Provenance:` as a label), `MetaScaffold`
  (announcing structure with no content);
- density, document-level: `NegationDensity` (ceiling 15% of sentences negated) and
  `ContrastDensity` (ceiling 1.5 "rather than" per 1000 words, minimum 4 occurrences).

Density is a warning, not an error: a ceiling measures a habit, and instructional prose
("never do X") is *correctly* negative. Errors were demoted on 2026-11-27 after 25 alerts on
30 real skill files, every one of them legitimate.

**Scope.** `[*]` enables the style; `.vale.ini` turns it off by name for ledgers (`NOTES`,
`POSTMORTEM`, `AGENT_LOG`, `REVIEWS_*`, `CAMPAIGN`, `INVENTORY`, `review/`, `spec/`) and for
instructional/index prose (`README`, `SKILL.md`, `AGENTS.md`, `MEMORY*.md`, `reference/`).
The two lists must agree with the contract: a path the contract calls a ledger is exempt
here too.

**Reading a finding.** A lexical hit is a question about a phrase — check whether the phrase
is doing legitimate work before changing it. A density hit is a question about the whole
document. A clean run is not a pass: silence means only that no rule matched.

## 4. The review layer

One pass, `actor` with `subagent_type: reviewer`, task prefixed `Writing review`, carrying
the genre, the exact files, the intended contribution and the source paths. The reviewer
returns three sets: prose against claims, figures against data, and material that belongs in
a ledger rather than the deliverable. It returns a **checkable record**, not proof that the reviewer did the work: one row per
headline claim and per display, `claim locator -> source locator -> compared values with
units and conditions -> checked | mismatch | unavailable`. A missing row is an unchecked
claim, and `READY` is only allowed when every row is `checked` — a `mismatch`, an
`unavailable` that bears on a headline claim, or a missing row all forbid it.

An empty finding set is not evidence that the reviewer checked everything; the coverage block
is. A second, display-only pass is worth it when a generator or its data changed, or when the
lineage of a figure is unresolved.

## 5. Prior art, adopted and rejected

Adopted:

- **Mensh & Kording** for section architecture; **Physical Review** style guide for notation,
  units and display conventions.
- **Vale native TeX** parsing (3.29+) as an option — it omits both `\include` and `\input`, so each
  included source is still linted on its own.
- **TeXtidote** for grammar with findings mapped back to the TeX source, or a local
  **LanguageTool** HTTP server for grammar alone — a standalone LanguageTool does not know
  where in the TeX the sentence came from. Neither checks the evidence.
- Cherry-picked **Google/Microsoft Vale packages** for operator-facing docs, where their
  register assumptions hold.

Rejected, with the measurement that killed each:

- **proselint** — a trial on this machine's two drafts produced no alerts, and one rule
  wanted `30x30x30 k` written with U+00D7. Two documents and one rule are not a verdict on
  the package; beyond that it is unmeasured here.
- **write-good** as a package — rejected on rule design, not on a measurement here: blanket
  passive-voice and adverb checks, where passive voice is correct when the agent is unknown.
- **"Signs of AI writing"** as thresholds — it supplies examples of shapes, not quotas. The
  two density ceilings came from measuring this machine's own documents.
- **An AI-authorship score** — measures a population, not a draft (Liang et al., *Nat Hum
  Behav* 2025), and cannot tell a careful writer from a model.

## 6. Regression

`reference/TOOLS.md` § Prose lint regression holds the runnable list: the two Forte artifacts,
the clean published-paper control, one deliberate lexical defect in a report and the same
sentence in a `NOTES.md`, the boundary fixtures for both density scripts (a 16.0% and a
15.625% document must fire; seven negative sentences must not, with or without a trailing
newline), and the semantic fixture no lexical rule covers — "after the third review round we
moved the fit into a separate script" — which the reviewer must catch.