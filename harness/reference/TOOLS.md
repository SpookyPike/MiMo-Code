# Tool manuals — read on demand

Command lines, measured operating facts and failure modes for the tools that are *not*
obvious from their own descriptions. `AGENTS.md` carries the policies; this file carries the
mechanics. Nothing here is injected automatically.

Contents: repowise · semindex · code navigation · browser MCP · provenance.

---

## repowise — the per-repository code index

### Storage and size

`.repowise/` must stay in `.git/info/exclude`, never in git. Measured sizes: **37 MB** on
`meV` (237 pages, 122 code files) and 60–160 MB on larger repos. Budget for the larger
figure but do not treat it as a floor.

### `serve` and the database

All three databases (`wiki.db`, `episodes.db`, `omissions.db`) are in **WAL** mode, so one
writer coexists with the dashboard's readers. **`serve` does not block `update`**, corrected
2026-11-10; the previous note here claimed it did.

Verified with `serve` running:

```
repowise update --dry-run      # exit 0, no lock error
repowise update                # after a commit: 5 files refreshed in 14.9 s, last_sync advanced
```

Stop `serve` only for a **full vector rebuild** (`reindex`) or `generate`. That pair is
untested against a live dashboard, so stop it there rather than risk a half-written LanceDB.

### The index follows commits, not the working tree

`update` diffs from the `last_sync` commit recorded in `.repowise/state.json`, so untracked
and uncommitted files are invisible to it and it answers `Already up to date` while a
brand-new document sits on disk.

```
repowise status    # shows Last sync commit, Total/Stale pages, Git coverage
repowise doctor    # stale pages, SQL↔Vector drift, SQL↔FTS drift, hook state, in one table
```

`repowise hook install` installs a `post-commit` hook that runs `repowise update` in the
background and appends to `.repowise/.update.log`. `update` is the native incremental
updater and needs no full rebuild.

### What a markdown document becomes

A `.md` file is indexed as a **file entry** with its heading structure and a preview, not as
a semantic page:

```
repowise context docs/SIMULATION_METHODS.md
# → "1016-line document, 92 headings, no indexed symbols ... Read the file for its content."
```

Prose is therefore listed by repowise but not retrievable through `search_codebase`. Use
`semindex` for prose.

### Retrieval

Semantic search runs locally (`embeddinggemma2` in ollama, which `:latest` resolves to **BF16**,
768d, 100% GPU, keep-alive forever; `embeddinggemma2:q8` is kept as the rollback tag). Every `search_codebase` hit carries `sources` (`fts` / `vector` / `symbol`), so
you can see which leg found it. `get_answer` without an LLM provider returns ranked evidence
with citations rather than prose; that is still usable, just not synthesised.

### New repository

```
repowise init --yes --no-prose --no-editor-setup
repowise hook install
repowise reindex --embedder ollama
```

The embedder model name comes from `<repo>/.repowise/.env`, which the MCP server loads on
start. In workspace mode the CLI reports which repo it targets; pass `--no-workspace` to
force single-repo, `--workspace` to run across all stale repos.

---

## semindex — local semantic indexes over prose

Three text corpora the harness does not index itself, embedded locally (`embeddinggemma2` = BF16,
768d, GPU, resident), plus a page-image index over the same literature:

| corpus | contents |
|---|---|
| `traj` | past session transcripts |
| `memory` | memory tree: checkpoints, MEMORY, notes, task progress |
| `lit` | meV PDFs and docs (text layer) |
| `lit` pages | every PDF page as an image, same 768d space (`lit-img`) |

```bash
semindex search all "sqlite lock timeout on a large database" -k 5   # every corpus, merged
semindex search traj "..." --kind assistant_text --since 2026-10-01
semindex search lit "debye-waller shock compressed copper" --json
semindex search lit "..." --path /data/projects/meV/research -k 5   # one tree only
semindex search lit "..." --flat          # ignore the MiMoCode generation pointer
semindex pages "phase diagram of warm dense matter" -k 8   # literature pages, text+image fused
semindex update                 # incremental: only new or changed sources
semindex status                 # per corpus: chunks, size, age, and which store answers
```

`search` with no corpus argument searches all of them and labels each hit. `--json` emits
machine-readable results. `--kind` (`traj` transcript kind, `lit` `pdf`/`doc`), `--since`
(`traj`) and `--path PREFIX` (repeatable, OR) restrict a search, and they mask the scores
**before** ranking, so a filtered query still fills `-k`. A chunk with no timestamp survives
`--since`; a chunk with no path never satisfies `--path`.

`update` re-embeds only what changed: a file is skipped when its `mtime:size` matches the
manifest, and `traj` resumes from a stored watermark, so a no-op update costs under a second.
Measured: two edited documents produced 68 new chunks in 1.2 s and 63 dropped. Use `build`
only for a first run or a schema change. Adding 29 PDFs once produced 3 560 chunks in 64 s.

### Two writers, one reader

The MiMoCode build publishes sealed snapshots under `generations/<corpus>/<uuid>/` and points
`<corpus>.current` at one of them. Standalone `semindex update` writes flat `<corpus>.npy`.
Reads follow the pointer when it exists, so `search` sees the freshest data; `status` shows the
source in brackets (`[generation:89768287ee48]` vs `[flat]`). `save()` prints a note when it
writes a flat file that the pointer currently shadows, and `--flat` forces the old view.
`lit` has no pointer, so it is always flat.

### Pages: text + image fusion

`semindex pages` ranks literature pages, not chunks. Text chunks are collapsed to their page by
best score. Page images can be fused in by reciprocal rank (`61/(60+rank)`), because cosine scores
from the two encoders are not comparable and must never be added. Markdown notes have no page and
are excluded (they remain visible through `search lit`).

**Default is fused at 0.5/0.5**, from 92 labelled queries split by paper into a tuning half
(A) and a held-out half (B):

| split | system | recall@5 | recall@10 | recall@20 | MRR@10 |
|---|---|---|---|---|---|
| A (46) | text-only | 0.61 | 0.76 | 0.80 | 0.548 |
| A (46) | fused 0.5 | 0.67 | 0.76 | 0.87 | 0.553 |
| B (46) | text-only | 0.70 | 0.78 | 0.80 | 0.594 |
| B (46) | fused 0.3 | 0.72 | 0.76 | 0.80 | 0.637 |
| B (46) | fused 0.5 | 0.72 | 0.72 | 0.80 | 0.631 |
| all 92 | text-only | 0.65 | 0.77 | 0.80 | 0.571 |
| all 92 | fused 0.3 | 0.71 | 0.75 | 0.83 | 0.585 |
| all 92 | fused 0.5 | 0.70 | 0.74 | 0.84 | 0.592 |

Fusion wins MRR on both splits and recall@5 everywhere. The 0.3 versus 0.5 difference is one
query, so the exact weight is not established: 0.5 wins on all-92 MRR and on A, 0.3 wins on B.
Image-only alone scores MRR 0.517 with recall@5 0.70, so the vision path carries real signal.

Cost: a fused query takes 8 s because each call imports torch and loads the model; text-only
(`--w-image 0`) takes 0.28 s. A resident vision service would remove that, and is the obvious
next step if fused queries become frequent.

An earlier 8-query and 20-query read said fusion was worth 0.750 versus 0.688 and then that it
was worthless. Both were small-sample noise. Only the paper-split 92-query comparison survived.

```bash
lit-img build              # render + embed every page (cache makes a rerun ~7 s)
lit-img build --dpi 200    # higher dpi measured WORSE: 110 -> 0.740, 200 -> 0.691 self-score
lit-img query "..." -k 8   # page search straight from the vision encoder
lit-img rank "..." --limit 100   # JSON page scores, used by semindex pages
lit-img status; lit-img selftest
```

`lit-img` keeps a content-addressed cache (`cache/<sha256>-dpi110-img.npz`), so only changed PDFs
are re-embedded: 412 PDFs / 1539 pages cost 157 s cold and 7 s warm.

**Page numbering contract.** The renderer and the cache use 0-based indices; published metadata,
CLI output, the text index and gold labels use 1-based pages. The conversion happens once, at
publication, and `build` asserts that the published identities equal `(path, cached_index + 1)`
for every cached page. `selftest` also checks `page_base == 1` and `min(page) >= 1`. This bug
already happened once: a refactor dropped the `+1` and image retrieval silently scored 0.042
instead of 0.618, because every gold page was one number off.

### Operations

```bash
python3 /data/embeddings/ops/gen-gc.py            # dry run: what would be pruned
python3 /data/embeddings/ops/gen-gc.py --apply    # prune to the current generation (keep=1)
~/.local/share/mm-embed/venv/bin/python /data/embeddings/ops/lit-eval.py
~/.local/share/mm-embed/venv/bin/python /data/embeddings/ops/bench-backends.py
```

`semindex` now prunes to the current generation inside `save()`, so `gen-gc` is only a manual
sweeper and `SEMINDEX_KEEP_GENERATIONS` raises the default of 1. The retention decision
supersedes the older current+previous+newest-per-day rule. `gen-gc` freed 22.25 GB
(36 traj + 84 memory snapshots down to 9) and leaves the live feature
intact: the current generation still passes MiMo's per-query attestation of size, mtime, ctime,
inode and mode. Never move `~/.local/share/semindex` to NTFS: that attestation pins inode and
ctime, so a copy invalidates every generation.

`bench-backends` compares the ollama GGUF against sentence-transformers on identical inputs:
cosine 0.9998 mean (min 0.9988), top-10 ranking overlap 8.8/10, batch 200 in 2.66 s vs 1.67 s,
single embed 18 ms vs 20 ms. The spaces agree, so the text path stays on ollama: it is already
resident and MiMo's embedding call has a 2 s timeout that a cold torch process would blow.

### Storage

| what | where |
|---|---|
| text indexes + generations | `~/.local/share/semindex` → `/data/semindex` (ext4, 595 MB, one generation per corpus) |
| page index, venv, cache | `~/.local/share/mm-embed` → `/data/embeddings/mm-embed` (symlink) |
| HF weights | `~/models/huggingface` → `/data/models/huggingface` (symlink, `HF_HOME` in `.bashrc`) |
| ops scripts, eval sets | `/data/embeddings/{ops,eval,archive}` |

`/data` is NTFS (ntfs3, 1.1 TB free). Verified there: symlinks, exec bit, case sensitivity,
`chmod 400` (mode bits are enforced, unlike a plain `fmask` guess), numpy mmap, and venv imports
only 2.5% slower than ext4 (2.61 s vs 2.55 s for torch+transformers+torchvision). No hardlinks,
so pip installs copy instead of linking.

---

## Code navigation — the measured example

Granularity differs between tools, and a smaller count is not a bug. Measured on `observe()`
in `forward_model/temperature_recovery.py`, which has 9 real call sites per Python `ast`:

| tool | result |
|---|---|
| `ast-grep` | 9 sites |
| `ix callers` | 3 **caller functions**, correctly collapsing the 7 sites inside `_self_test` |

Enumerate with `ast-grep`; attribute impact with `ix`. Cross-check when the count is
decision-critical.

`ix doctor` reports workspace-health faults (stray nested workspaces, missing map). Run it
when `ix` answers look wrong, rather than assuming the graph is empty.

`sG` note: `sg` is a Node shim that prints `WARNING: 'sg' is deprecated. Use 'ast-grep'
instead.` It is **not** the `sg` from shadow-utils, which is a setgid helper and will block
waiting for a group if invoked bare.

## difftastic — structural diff

`difft` (difftastic 0.72.0, `~/.cargo/bin/difft`, from `cargo install difftastic`) compares
syntax trees, not lines: a function moved 40 lines down reads as a move, not 40 deletions plus 40
additions. tree-sitter, 30+ languages, no config. Installed through cargo, so the `cargo` group
of `update-all` keeps it current.

| what | command |
|---|---|
| two files | `difft --color=never --syntax-highlight=off old new` (add `--display inline` to stay one column) |
| working tree vs HEAD | `git -c diff.external=difft diff` |
| one commit | `git -c diff.external=difft show --ext-diff <rev>` — `show`/`log` ignore `diff.external` without `--ext-diff` |
| branch range | `git -c diff.external=difft diff main...HEAD` |
| script gate | `difft --check-only --exit-code old new` — prints "Has syntactic changes." and exits 1; both flags are needed, `--check-only` alone still exits 0 |

For an agent reading the output, `--color=never --syntax-highlight=off` is the right default:
ANSI colour and syntax spans are tokens the model pays for and they break plain diff parsing.
Add `--width <cols>` when the wrap splits an expression mid-line. The user's own `git diff` is
untouched — the external diff is passed per command with `-c diff.external=difft` (or
`GIT_EXTERNAL_DIFF=difft`), never written into git config.

---

## Browser MCP

Ordinary browser work uses the `agent-browser` skill and its CLI, with no MCP at all. For
richer inspection: open `/mcp`, select `playwright`, press Space to enable it, and disable it
again when finished.

---

## Provenance

Most of the policies in `AGENTS.md` and the mechanics here were decided in
`~/.config/mimocode/EFFICIENCY.md` (applied 2026-10-19): selective output compression through
`mimo-check`, native `exec` batching, repository-aware `/verify`, focused `/docs`, and the
reduced default MCP surface. Read that file before changing any of the five.
---

## Harness hooks that talk to the model

Two hooks write into a tool result, which is the one channel the model reads at the moment it
chooses the next action. Both are capped once per session per family, keyed by a file under
`$XDG_RUNTIME_DIR/mimocode-tool-nudge/` so the cap survives a restart.

- `hooks/tool-nudge.ts` — `grep -r`/`find . -name` shaped commands get one line pointing at
  the `grep`/`glob`/`ast-grep` tools. Silent on every shape a dedicated tool cannot reproduce.
- The same hook announces **`mimo debug context`** — twice-triggered, once per session: on a
  `mimo debug <x>` call for anything else, or on the session's 25th ordinary shell call. It
  exists because the command appeared in **no** injected document (measured 2026-11-27: 0 hits
  in `AGENTS.md` and 0 in this file), so a session could not learn it existed. The counter is a
  file per session (`<sid>.calls`), because hooks are re-imported when their mtime changes and
  the process restarts on upgrade, so an in-memory count resets.
- A call that earns the grep/glob line never carries the context line as well: one line per
  result, and a two-line nudge is what teaches a model to skip nudges.

Run the hook's own suite after touching either:
`bun ~/.config/mimocode/hooks/tests/tool-nudge.test.ts` — 90 checks, both directions.

## Prose lint regression

The only durable proof that the writing system works is that it catches a defect it has seen
before. Keep this runnable and re-run it after touching `hooks/writing-skills.ts`,
`hooks/prose-lint.ts`, the `House` style or the vale config. Every number below was measured
2026-11-27 with Vale **3.28.1** and the global config at `~/.config/vale/.vale.ini`
(`StylesPath=/home/spooky/.local/share/vale/styles`, `tex = md`).

1. **The two Forte artifacts are still caught.**
   `~/.local/bin/vale --minAlertLevel=warning /data/projects/meV/research/forte2024_rixs_reproduction/REPORT.md`
   → **0 errors, 25 warnings**; `.../paper/main.tex` → **0 errors, 14 warnings**. The
   dev-history and self-verdict hits in `REPORT.md` are real, not drift.
2. **The clean control is the arXiv v1 text, not the journal PDF.** `~/.local/bin/vale
   --minAlertLevel=warning /tmp/forte_paper.md` → 0/0/0. If it does not, a rule has drifted.
3. **One deliberate lexical defect.** "The deck now places the card after the namelists" in a
   report fires `House.DevHistory`; the same sentence in a `NOTES.md` does not.
4. **The scope split.** The 30 `SKILL.md` files under `~/.agents/skills/*/` and
   `~/.config/mimocode/skills/*/` must produce **zero** alerts, as must `spec/*` (either
   extension), `README.md`, `MEMORY*.md` and the harness's own `reference/` manuals. A
   project's own `reference/calibration.md` must still lint — the exemption is by absolute
   path for the harness directory only.
5. **The density arithmetic.** A 32-sentence document with 5 negated sentences is the
   regression: it is 15.625% and used to pass silently through `neg*100/n`; it must fire now,
   and the message must read `15.6 percent: 5 of 32` with examples quoted to their first clause. A 25-sentence document with 4 negated
   (16.0%) fired before the fix and must still fire — it is the control, not the regression.
6. **The sentence floor.** Seven negated sentences must **not** fire, with or without a
   trailing newline: the empty trailing split element used to push them over the 8-sentence
   floor. And a document of seven real sentences whose last one begins `Fig. 2` must not
   fire either — the abbreviation used to be counted as a sentence boundary.
7. **Fenced code is not prose.** Ten clean sentences plus a fenced block of six negated
   comment lines must not fire; without the `re_replace` strip the same input fires.
8. **The contrast boundary, both sides.** 301 words with 3 occurrences fires (9.97/1000);
   301 words with 2 does not (the count floor). 2666 words with 4 fires (40000 > 39990);
   2667 words with 4 does not (40000 > 40005). Build the fixtures by filler words, not by
   hand: each occurrence contributes three words.
9. **The semantic fixture no rule covers.** "After the third review round we moved the fit
   into a separate script" is lint-clean **by design**. The reviewer must catch it under the
   prose set, and its coverage table must not mark a row `checked` without both values.
10. **Two checks that need a fresh process, not this one.** The GATE and the reviewer prompt
    are read at startup: ask for a short report in a fresh session and confirm the genre
    routed to `report`, that `reference/WRITING.md` was read before the draft, and that a
    `Writing review` run emits the coverage table with `claim locator -> source locator ->
    values -> status` rows. Neither has been observed end to end yet. The reviewer's reads are scoped to the session
workspace, so a probe file in `/tmp` comes back as `unavailable` — put the fixture inside the
project. Measured once on 2026-11-27: the coverage table appeared with every row `unavailable`
and the verdict was `NOT READY - 0 material findings; headline-claim coverage unavailable`, so
the shape works and the gate holds; a review of a readable file is still unobserved.

**The fixtures, exactly.** Build them, lint them, and every number above follows from this.

```bash
cd /tmp && rm -rf prose-reg && mkdir -p prose-reg
python3 /dev/stdin <<'PY'
import pathlib
neg = ["This result is not reproducible.", "No correction was applied.", "The fit never converged.",
       "Neither dataset reaches it.", "The residual cannot be explained.", "Without the mask the tail drifts."]
def neg_doc(path, total, k):
    plain = [f"Sentence {i} states a plain fact." for i in range(total - k)]
    pathlib.Path(path).write_text(" ".join(plain + neg[:k]) + "\n")
neg_doc("/tmp/prose-reg/neg-32-5.md", 32, 5)
neg_doc("/tmp/prose-reg/neg-25-4.md", 25, 4)
pathlib.Path("/tmp/prose-reg/abbrev.md").write_text(
    "The gap closes. The line is not flat. The fit converges. The mask holds. "
    "The shots survive. No tail appears. Fig. 2 shows the corrected spectrum.\n")
prose = " ".join(f"Statement {i} describes a measured quantity." for i in range(1, 11))
pathlib.Path("/tmp/prose-reg/fenced.md").write_text(
    prose + "\n\n```\n# not a result.\n# no retry.\n# never cache.\n# cannot parse.\n"
    "# without mask.\n# none left.\n```\n")
def contrast(path, words, hits):
    filler = words - 3 * hits
    parts = ["w"] * filler
    for i in range(hits):
        parts.insert(min(len(parts), (i + 1) * max(1, filler // hits)), "rather than x")
    pathlib.Path(path).write_text(" ".join(parts) + "\n")
contrast("/tmp/prose-reg/con-301-3.md", 301, 3)
contrast("/tmp/prose-reg/con-301-2.md", 301, 2)
contrast("/tmp/prose-reg/con-2666-4.md", 2666, 4)
contrast("/tmp/prose-reg/con-2667-4.md", 2667, 4)
PY
for f in /tmp/prose-reg/*.md; do printf '%-22s ' "$(basename "$f")"; \
  ~/.local/bin/vale --minAlertLevel=warning --output=line "$f" | sed 's/.*House\.//; s/:.*//' | sort | uniq -c | tr '\n' ' '; echo; done
```

Expected, measured 2026-11-27 on Vale 3.28.1:

| file | expected |
|---|---|
| `neg-32-5.md` | 1 `NegationDensity`, message reads `15.6 percent: 5 of 32` |
| `neg-25-4.md` | 1 `NegationDensity`, `16.0 percent: 4 of 25` |
| `abbrev.md` | none — seven real sentences, and `Fig. 2` is not a boundary |
| `fenced.md` | none — the fenced block is stripped before counting |
| `con-301-3.md` | 1 `ContrastDensity` |
| `con-301-2.md` | none — below the count floor |
| `con-2666-4.md` | 1 `ContrastDensity` (40000 > 39990) |
| `con-2667-4.md` | none (40000 > 40005 is false) |
Six `House` rules, all `warning`: `DevHistory`, `Provenance`, `VerdictVocab` and
`MetaScaffold` are lexical and fire on a phrase; `NegationDensity` (ceiling 15 percent of
sentences, floor 8) and `ContrastDensity` (ceiling 1.5 per 1000 words, floor 3 occurrences)
are density triggers. Both ceilings were measured on this machine's own documents; a ceiling
is a habit, so a hit is a question about the exposition and never a defect claim.

Two lexical false positives survive on purpose, because the phrase is ambiguous rather than
wrong: "The default basis was replaced by an adaptive basis" (`DevHistory`,
`(is|was|are|were) (replaced|withdrawn|superseded)`) and "The first limitation is the sample
size" (`MetaScaffold`). Both are questions, not defects.

`proselint` is installed but nothing from it is switched on: a trial on this machine's two
drafts produced no alerts, and one of its rules wanted `30x30x30 k` written with U+00D7. That
is a measurement on two documents, not a verdict on the package.

## Skill mechanics the frontmatter does not carry

Moved out of the injected global memory on 2026-11-26, verbatim, because the injected file is an index: these are read on demand, and keeping them inline pushed the file 296 tokens over its rebuild cap so the tail of the file was being truncated.

- **security-audit skill — its operating rules, which the frontmatter omits.** Scanner baseline: `semgrep`, `bandit`, `gitleaks`, `osv-scanner`, `hadolint`, `trivy`, `pip-audit`. **Guidance by default** — the full six-phase workflow runs only when an audit/pen-test or a report artefact is explicitly requested. A run must **not** install a scanner or let one fetch rules: install the toolchain parent-side beforehand (`sudo` is passwordless here). A scanner is a **lead generator, not a finding producer** — its severity is a triage ordering hint, never a finding severity, and exit code 1 is the expected success path for most of them, so read the log instead of treating it as failure.
- **media-generation skill — the facts its frontmatter does not carry.** Models: images `qwen-image-3.0-pro` (default) / `wan2.7-image` (fast iteration) / `wan2.7-image-pro` (4K T2I, >3 refs, sequential sets, bbox, color_palette); video `happyhorse-1.1-t2v|i2v|r2v` (**async only**; r2v = images are semantic references, i2v = first frame). Host `https://token-plan.ap-southeast-1.maas.aliyuncs.com/api/v1/...` on the `bailian-token-plan` credential. Outputs → `~/.local/share/mimocode/generated-media/<date>/`. **NEVER change text provider/model routing for media work**, and never trust `BAILIAN_TOKEN_PLAN_API_KEY` from the environment (the helper validates key shape and falls back to the config key).
- **cron skill — the scheduler mechanics, which are not documented upstream.** 1s tick, idle-gated on session busy (late never skipped); fires injected at `later` priority (user input preempts); max one fire/tick; UTC 5-field exprs; one-shot jitter up to 90s **EARLY** at :00/:30; recurring age-out 7d; durable jobs in `<worktree>/.mimocode/scheduled_tasks.json` with `.cron-lock` owner election; loops die after `MIMOCODE_LOOP_KEEPALIVE_BUDGET` (1) un-rearmed beats. Big prompts → write a file brief (JSON parse footgun).
