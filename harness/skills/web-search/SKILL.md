---
name: web-search
description: >
  Forces real web search instead of answering from memory. Use whenever a
  question depends on facts that can change or that you cannot verify from the
  repository: library versions, API behaviour, error messages, current best
  practice, people's opinions, prices, releases, comparisons, "how do I",
  "what is the best", "does X still work", anything after your training cutoff.
  Also use when the user asks you to research, compare, check, verify, look up,
  or find out. Covers the whole search toolkit (built-in search, the local
  SearXNG MCP server, page reading) and which one to reach for.
---

# Web search

Answering a checkable question from memory is a defect, not a shortcut. Your
training data has a cutoff, the ecosystem moves, and the user can tell when a
version number is invented.

## The rule

If the answer depends on something outside this repository and it is not in the
prompt, search before you answer. No exceptions for "I am fairly sure".

Signals you must search:
- a version, release date, deprecation, or changelog
- an API signature, flag, or config key you are about to write into code
- an error message you are diagnosing
- "best", "recommended", "standard", "current", "latest"
- how other people solve it (community practice, pitfalls)
- anything the user asks you to verify, check, compare, or research

Do not search for: pure reasoning, arithmetic, restating the user's own text,
or facts you can read from the working tree.

## The toolkit

Two independent search paths plus two readers. They are not interchangeable.

| Tool | What it is | Reach for it when |
|---|---|---|
| `websearch` | hosted search, ~0.8 s, 10 results, long snippets | fast first pass; you need prose context per result |
| `mcp__searxng__searxng_web_search` | self-hosted SearXNG, aggregates Google/Brave/DuckDuckGo, ~1-3 s, 20-40 results | you want breadth, more results, or an independent second opinion |
| `mcp__searxng__searxng_search_suggestions` | autocomplete from the instance | the query is vague or you do not know the right term yet |
| `mcp__searxng__web_url_read` | fetch a URL as clean markdown | reading a page you already picked |
| `webfetch` | fetch a URL, raw-ish | the page is not HTML or `web_url_read` failed |

**The MCP search tools are lazy-loaded.** They do not appear in your tool list
until you ask for them. That is not a reason to skip them: call
`mcp_tool_search` with `searxng`, then `mcp_tool_use`. Treating the missing tool
as unavailable and answering from memory is the exact failure this skill exists
to prevent.

## How to run a search

1. **Shape the query.** 3-8 words, no question mark, no filler. Add the year or
   the library name when the topic drifts. `rust axum middleware`, not
   `how do I write middleware in axum`.
2. **Run one search first.** Do not fan out before you have read anything.
3. **Read the results, pick one or two URLs, then read the pages.** Titles lie;
   snippets are truncated. A claim you will act on deserves the page itself.
4. **Second source for anything contested.** Two independent results, or one
   primary source (official docs, changelog, source code) plus one secondary.
   A single blog post is a lead, not a fact.
5. **Search again only if the question changed.** Re-running the same query with
   different words wastes the turn; reformulate around the new unknown.

## Getting the quality out of SearXNG

The default is `categories=general` across Google CSE, Brave and DuckDuckGo —
that is exactly the surface content farms rank on. Route the question instead:

| Question | `engines` / `categories` |
|---|---|
| paper, benchmark, citation | `categories=science` (arxiv, semantic scholar, google scholar, crossref, openalex) |
| release, outage, funding, anything under a week old | `categories=news` + `time_range=week` |
| repo, package, version | `categories=repos,packages` or `engines=github,pypi,docker hub` |
| stack trace, API usage | `engines=stackoverflow,superuser,askubuntu,mdn` |
| how practitioners react | `engines=hackernews` |
| nothing else fits | leave `categories=general` |

Then:

- `min_score: 0.4` on general or news queries demotes most content farms. Keep it
  off niche and non-English queries, where it drops the only real hit.
- `result_detail: "full"` returns `metadata` ("13 hours ago | Trending Topics"),
  `engine` and `score` per result; the value `json` is rejected. Use it when
  recency or corroboration is the point.
- `pages: 2` costs nothing extra on a broad query.
- `response_format` now defaults to `json`; pass `"text"` when you only need to
  eyeball snippets.
- News engines need broad queries: `"Qwen4 Flash Plus 27B"` returns nothing,
  `"Alibaba Qwen"` returns the wire coverage.
- Read with `web_url_read` + `readHeadings` first, then `section` or
  `paragraphRange`. A whole-page fetch on a content farm is 30 KB of navigation.
- Fan out here: SearXNG takes parallel calls, while hosted `websearch`
  rate-limits (429) at around six concurrent.

Two instance defects to work around (verified 2026-11-26):

- `brave` intermittently returns `http:///go/v1/<token>` — host-less click
  trackers that resolve to nothing. Discard any result whose URL has an empty
  host; it cannot be cited.
- `reuters`, `wikidata`, `google news`, `google scholar`, `europepmc`,
  `openairedatasets` and `openairepublications` are disabled in
  `/home/spooky/.dsh/searxng/settings.yml` — they fail or hang to the 8 s
  ceiling on this host without keys. Route around them. `pubmed` and
  `semantic scholar` stay on but rate-limit under load; a suspended engine is
  skipped, not fatal.

## Using both search paths

They disagree in useful ways. When the answer matters:

- Start with `websearch` for speed and readable snippets.
- Run `mcp__searxng__searxng_web_search` with the same query when you need more
  than ten results, when the first pass looked thin, or when the topic is niche
  and one engine may not index it.
- If the two disagree on a fact, the primary source decides. Say which one you
  trusted and why.

Do not run both for every query. One is enough when the first pass clearly
answers it.

## Reporting

- Cite the URL for every non-obvious claim, inline.
- Distinguish what you read from what you inferred.
- If a search returned nothing useful, say so and say what you tried. An
  unsourced confident answer is worse than an admitted gap.
- Do not paste raw result dumps into the reply. Distil, cite, move on.

## Anti-patterns

- Searching, then ignoring the results and writing the answer you had planned.
- Quoting a snippet as if you had read the page.
- Answering a version question without a search because "it was X last time".
- Skipping the MCP path because it needs one extra call.
- Ten searches for one question. Two well-chosen queries beat ten.