---
name: "memory-search"
description: "Search past sessions cheapest-first. Start with the local semantic index (semindex) over the trajectory transcripts, the memory tree and the literature: it answers fuzzy recall like 'how did I solve this before', 'what was already settled', 'where did I read this number'. Then the memory and history tools for exact strings. Then direct read-only SQL over the trajectory database, which is the only layer that can aggregate, count, filter by tool/status/agent/time and replay an execution chain. Use when recalling prior work, verifying what actually ran, counting repeated failures, or locating a past command the text tools cannot surface."
---

# Memory search: semantic index first, SQLite for structure

Three layers answer different questions, and they are not interchangeable. Take the cheapest
layer that can answer, and escalate only when it cannot. The common failure is starting at the
bottom: writing SQL to recover a decision the embedding search would have found in one call.

## Layer 0 — `semindex`, the semantic index (start here)

Local embeddings (`embeddinggemma2` = BF16, 768d, GPU, resident) over three corpora the harness does
not index itself:

| corpus | contents | ask it |
|---|---|---|
| `traj` | past session transcripts | "how did I solve this before", recovering a command or a decision |
| `memory` | memory tree: checkpoints, MEMORY, notes, task progress | prior conclusions, what was already settled |
| `lit` | the external paper library (185 PDFs) plus this project's docs and skill files (27.6k chunks) | literature, citations, "where did I read this" |
| `lit` pages | 5,938 rendered pages, same 768d space, fused with the text leg by reciprocal rank | "which figure/table shows X", plots the text layer never mentions; also the only route to the 2 PDFs that have no text layer |

```bash
semindex search traj "codex detached launch setsid" -k 5
semindex search memory "shot plan block allocation" -k 3
semindex search lit "debye-waller shock compressed copper" --json
semindex search all "sqlite lock timeout on a large database" -k 5   # all corpora, labelled
semindex search traj "..." --kind assistant_text --since 2026-10-01
semindex search lit "..." --kind pdf --path /data/projects/meV/research -k 5   # filters
semindex search traj "..." --full          # whole chunk instead of a 700-char cut
semindex pages "phase diagram of warm dense matter" -k 8   # literature pages, text+image
semindex status                            # chunks, size, age, and which store answers
```

Filters (`--kind`, `--since`, `--path PREFIX`, repeatable) are applied before ranking, so a
filtered query still fills `-k` instead of returning a short list. A chunk with no timestamp
survives `--since`; a chunk with no path never satisfies `--path`.

**Use `pages` for figures.** `search lit` only sees the PDF text layer, so a plot, a table image
or a scanned page is invisible to it. `semindex pages` ranks pages instead of chunks and fuses page
images in by default (`--w-image 0.5`). On 92 labelled queries split by paper, fused beats
text-only on MRR@10 (0.592 vs 0.571) and recall@5 (0.70 vs 0.65); image-only alone reaches
MRR 0.517. Fused costs 8 s per query because it loads the vision model, text-only
(`--w-image 0`) costs 0.28 s, so use text-only when you only need text pages. Details, the
page-numbering contract and the eval harness are in `reference/TOOLS.md`.

**A hit is a handle, not an answer.** `traj` returns `session ses_…` and `part prt_…`; `memory`
returns a file path. The snippet locates the source, so read the source before quoting a number
from it: `Read` the memory file, or `history get(part_id)` for the verbatim text.

If a query returns nothing useful, retry with fewer, rarer terms. Common words bury the hit.
Then widen: `traj` → `memory` → `lit` → `all`.

Do **not** use semindex for an exact identifier, a file path, or code: `grep`, `lsp`, repowise
and `ix` are cheaper and precise there.

## Layer 1 — the `memory` and `history` tools

- `memory` — BM25 over curated markdown (checkpoints, MEMORY.md, notes, task progress). Good for
  a distinctive term when you want the curated form rather than an embedding match.
- `history` — FTS over raw messages, tool inputs and tool errors, with `search` / `around` /
  `get`. Good for an exact literal the tokenizer keeps intact, and the only way to read original
  text a summary paraphrased.

Escalate to Layer 2 when the question is about **structure**: counts, filters by tool or status
or agent or time, ordering, or a complete execution chain.

## Layer 2 — direct SQL over the trajectory database

This is what neither of the layers above can do: aggregate, group, filter by column, and replay
what actually happened in order. The database is the source of truth for execution.

### Locating the database

```bash
# Typically at this path. MIMOCODE_DB env var overrides if set.
sqlite3 -readonly ~/.local/share/mimocode/mimocode.db ".tables"
```

Always use `-readonly` or only SELECT queries — never modify the database.

### Schema

| Table | Purpose | Key columns |
|-------|---------|-------------|
| `session` | Session metadata | `id`, `project_id`, `title`, `time_created`, `parent_id` |
| `message` | User/assistant turns | `id`, `session_id`, `agent_id`, `time_created`, `data` (JSON: `$.role`) |
| `part` | Message parts (text, tool calls, steps) | `id`, `message_id`, `session_id`, `time_created`, `data` (JSON) |
| `task` | Task tree | `id`, `session_id`, `summary`, `status` |
| `task_event` | Task state transitions | `id`, `session_id`, `task_id`, `at`, `kind`, `summary` |
| `actor_registry` | Subagent/peer history | `session_id`, `actor_id`, `agent`, `mode`, `status`, `description` |

### Part types in `part.data`

- `{"type":"text","text":"..."}` — agent text output
- `{"type":"tool","tool":"<name>","callID":"...","state":{"status":"completed","input":{...},"output":"..."}}` — completed tool call
- `{"type":"tool","tool":"<name>","callID":"...","state":{"status":"error","input":{...},"error":"..."}}` — failed tool call (no `output` field; error message in `$.state.error`)
- `{"type":"step-start"}` / `{"type":"step-finish","tokens":...}` — step boundaries
- `{"type":"compaction","auto":true/false}` — compaction boundary
- `{"type":"checkpoint",...}` — checkpoint/rebuild boundary

### Key conventions

- `agent_id = 'main'` = main agent; other values = subagent (e.g. `"explore-1"`, `"general-1"`).
- `$.state.output` only exists when `$.state.status = "completed"`. Failures store the message in `$.state.error`.
- `time_created` is Unix milliseconds.

### Query templates

**List recent sessions for this project:**

```sql
SELECT id, title, time_created,
       datetime(time_created/1000, 'unixepoch', 'localtime') as created
FROM session
WHERE project_id = '<PROJECT_ID>'
  AND parent_id IS NULL
ORDER BY time_created DESC
LIMIT 20;
```

**Find user messages containing a keyword:**

```sql
SELECT m.session_id, m.id,
       substr(json_extract(p.data, '$.text'), 1, 200) as preview
FROM message m
JOIN part p ON p.message_id = m.id AND p.session_id = m.session_id
WHERE json_extract(m.data, '$.role') = 'user'
  AND json_extract(p.data, '$.type') = 'text'
  AND json_extract(p.data, '$.text') LIKE '%keyword%'
ORDER BY m.time_created DESC
LIMIT 10;
```

**Find tool calls by tool name:**

```sql
SELECT m.session_id, m.id, m.agent_id,
       json_extract(p.data, '$.tool') as tool,
       json_extract(p.data, '$.state.status') as status,
       substr(COALESCE(json_extract(p.data, '$.state.output'), json_extract(p.data, '$.state.error')), 1, 300) as result_preview
FROM message m
JOIN part p ON p.message_id = m.id AND p.session_id = m.session_id
WHERE json_extract(m.data, '$.role') = 'assistant'
  AND json_extract(p.data, '$.type') = 'tool'
  AND json_extract(p.data, '$.tool') = '<TOOL_NAME>'
  AND m.session_id = '<SESSION_ID>'
ORDER BY m.time_created DESC
LIMIT 20;
```

**View a session's full execution chain:**

```sql
SELECT m.id, m.agent_id,
       json_extract(p.data, '$.type') as part_type,
       json_extract(p.data, '$.tool') as tool,
       substr(p.data, 1, 800) as preview
FROM message m
JOIN part p ON p.message_id = m.id AND p.session_id = m.session_id
WHERE m.session_id = '<SESSION_ID>'
  AND json_extract(m.data, '$.role') = 'assistant'
ORDER BY m.time_created, p.time_created;
```

**Find repeated stdout errors (completed bash calls, last 7 days):**

```sql
SELECT substr(json_extract(p.data, '$.state.output'), 1, 200) as error_output,
       COUNT(*) as occurrences,
       GROUP_CONCAT(DISTINCT m.session_id) as sessions
FROM part p
JOIN message m ON m.id = p.message_id AND m.session_id = p.session_id
WHERE json_extract(p.data, '$.type') = 'tool'
  AND json_extract(p.data, '$.tool') = 'bash'
  AND json_extract(p.data, '$.state.status') = 'completed'
  AND json_extract(p.data, '$.state.output') LIKE '%error%'
  AND m.time_created > (strftime('%s', 'now') - 7*86400) * 1000
GROUP BY substr(json_extract(p.data, '$.state.output'), 1, 200)
HAVING occurrences > 1
ORDER BY occurrences DESC
LIMIT 10;
```

**Find actual tool failures (any tool, last 7 days):**

```sql
SELECT json_extract(p.data, '$.tool') as tool,
       substr(json_extract(p.data, '$.state.error'), 1, 200) as error_msg,
       COUNT(*) as occurrences,
       GROUP_CONCAT(DISTINCT m.session_id) as sessions
FROM part p
JOIN message m ON m.id = p.message_id AND m.session_id = p.session_id
WHERE json_extract(p.data, '$.type') = 'tool'
  AND json_extract(p.data, '$.state.status') = 'error'
  AND m.time_created > (strftime('%s', 'now') - 7*86400) * 1000
GROUP BY json_extract(p.data, '$.tool'), substr(json_extract(p.data, '$.state.error'), 1, 200)
HAVING occurrences > 1
ORDER BY occurrences DESC
LIMIT 10;
```

## Routing — which layer for which question

| the question is | layer |
|---|---|
| "how did I solve this before", no exact words known | `semindex search traj` |
| "what was already decided / settled" | `semindex search memory` |
| "where did I read this number / paper" | `semindex search lit` |
| a distinctive term, want the curated form | `memory` |
| an exact literal, or the original wording of a paraphrase | `history` |
| which tool fails most often; counts over 7 days | **Layer 2**, GROUP BY |
| every tool call of one session, in order | **Layer 2**, execution chain |
| did this command actually run, and did it fail | **Layer 2**, `$.state.status` |
| verify a claim in a memory entry | **Layer 2** — find the `[ses_…]` id, replay that session |

## Escalation chain, in one line each

1. `semindex search traj "<fuzzy question>"` → gives `session ses_…` and `part prt_…`.
2. `history get(part_id)` → the verbatim text, if the snippet was paraphrased or truncated.
3. SQL on that `session_id` → what actually executed, in order, with status and output.
4. `semindex search memory` → a file path; `Read` it, rather than querying the DB for a summary.

## Search strategies

| Goal | Strategy |
|------|----------|
| Find a user's stated rule/preference | Search user text parts for `'%always%'`, `'%never%'`, `'%remember%'`, `'%rule%'` |
| Find a design decision | Search `'%decided%'`, `'%tradeoff%'`, `'%reason%'` in user text |
| Find a specific file path or command | LIKE match on tool output/error |
| Find repeated workflows | Group tool call sequences by session, look for recurring tool×N patterns |
| Verify a memory claim | Find the session_id from the memory entry `[ses_xxx]`, then query its full execution chain |
| Count tool usage | `GROUP BY json_extract(p.data, '$.tool')` with COUNT |

## Constraints

- **Read-only**: Never modify the database. Always `sqlite3 -readonly` or SELECT only.
- **Performance**: The DB can be multi-GB. Always use LIMIT and filter by `session_id` or `time_created` range.
- **Privacy**: Raw trajectory contains everything the user typed. Treat it with care.
- **JSON access**: Part data is JSON-in-a-column. Always use `json_extract()` for structured field access.
- **Index freshness**: `semindex update` is incremental and cheap (a no-op costs under a second).
  Reads follow the MiMoCode generation pointer when one exists, so `status` may show
  `[generation:…]` while a fresh flat file sits next to it; `--flat` forces the flat view. A
  `post-commit` hook in this repo already refreshes it after every commit; run `semindex status`
  if a result looks stale rather than rebuilding.