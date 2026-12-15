---
name: semantic-navigation
description: Use when a question is about code structure rather than text — where a symbol is defined, what calls it, what a change reaches, which files carry the risk, why the code is shaped this way, a syntactic shape to find or rewrite, or a cheap map of a file before reading it. Routes one question to one authoritative tool: native LSP for known symbols, Ix for the call graph and blast radius, repowise for conceptual, historical and risk questions, ast-grep for AST shape and structural rewrites, ast-grep outline for a pre-read table of contents. Not for literal strings or filenames (grep, glob).
aliases: ["lsp", "ast-grep", "outline"]
---

# Semantic navigation — one question, one tool

Five tools answer structural questions, and they disagree by design. Pick by the shape of the
question, take the first that is authoritative, and do not run several for the same fact.

| the question is about | tool | why it wins |
|---|---|---|
| a known symbol: definition, references, type, diagnostics, call hierarchy | **`lsp`** | compiler-accurate, and the symbol is already located or nameable |
| the call graph: exact call sites with `file:line`, what a change reaches, which layer a caller sits in | **`ix`** | persistent tree-sitter graph, survives between sessions |
| a concept, a risk, or history: "where do we handle X", churn and owners before touching a file, why the code is shaped this way | **repowise** | hybrid retrieval plus git history, and it cites what it used |
| a syntactic shape: every call of X, async functions without try/catch, duplicated blocks, a structural rewrite | **`ast-grep`** | matches the AST, so formatting and naming are irrelevant |
| the structure of a file or directory, before reading it | **`ast-grep outline`** | local, syntax-only, cheap |
| a literal string or a filename | **`grep`** / **`glob`** | cheapest, and exact |

## Escalation order

1. **Is the symbol nameable?** Use `lsp`. It is authoritative for definitions, references,
   implementations, types and call structure, and it needs no index.
2. **Is the question about the graph rather than one symbol?** Use `ix`. For the command set,
   the call-budget rules and every flag, load the **`ix`** skill; do not re-derive them here.
3. **Is the question conceptual, historical, or about risk?** Use repowise. `repowise report --format md`
   once per session on an unfamiliar repo and `repowise risk --target <file>` before editing a file
   (`get_overview` and `get_risk` are CLI-only: the MCP server runs `--tools core`), `get_why` before
   a refactor, `get_answer` when one cited answer is wanted.
4. **Is the question about shape?** Use `ast-grep` to find or rewrite, `ast-grep outline` to map
   before reading.
5. **Only then** fall back to `grep` or `glob`.

## repowise — what it will and will not answer

- It is **per repository and opt-in**. A repo that has not been through `repowise init` returns
  empty, so treat an empty answer as "not indexed" and fall back, never as "the code is absent".
- Every `search_codebase` hit carries `sources` (`fts` / `vector` / `symbol`), so you can see
  which leg found it. A `symbol`-only hit is a name match, not a semantic one.
- **The index follows commits.** Untracked and uncommitted files are invisible to it, and a
  document you just wrote is not in it until it is committed.
- **Prose is not semantically searchable.** A `.md` file is listed as a file entry with its
  headings and a preview; use `semindex` for prose.
- `get_answer` without an LLM provider returns ranked evidence with citations rather than prose.
  That is still usable, just not synthesised.

## `lsp` scope

`lsp` serves only files inside the session directory or worktree, and its results are the union
over every server claiming that extension. An empty or partial result is therefore a scope or
capability miss, not an error: fall back to `grep` or `ast-grep` instead of retrying it.

## `ast-grep` — structural search and rewrite

CLI: `ast-grep` (the `sg` shim is deprecated; `sg` from shadow-utils is a different program and
blocks waiting for a group).

### Pick the mode

| Need | Command |
|---|---|
| Quick structural search | `ast-grep run --pattern '<code with $META>' --lang <lang> <path...>` |
| Relational/composite search | `ast-grep scan --rule rule.yml <path...>` (or `--inline-rules "<yaml>"`) |
| Structural map of a file/dir | `ast-grep outline ...` (see below) |
| Rewrite matched code | add `rewrite:` to the rule, then `ast-grep scan --update-all <path...>` |
| Find exact node kinds | `ast-grep run --pattern '<sample>' --lang <lang> --debug-query=cst` |

Pattern metavariables: `$ARG` matches one node, `$$$` matches many.

### Decision rule

- Target is structure or composition → ast-grep, not grep: async functions without try/catch,
  calls to X passing null, duplicated blocks, "every place that does Y".
- Import/API migration: write the before-shape rule, confirm matches (`--json` or
  `--files-with-matches`), then apply the `rewrite:` rule with `--update-all` on the scoped path.
- Literal string or filename → `grep`/`glob`. Known-symbol facts → LSP. Repo-wide impact → Ix.

### Verified patterns

Checked against real code on 2026-10-13 with ast-grep 0.50.0. A pattern must be a **complete**
AST node — the body matters.

| Language | Pattern | Note |
|---|---|---|
| Python | `def $F($$$ARGS): $$$B` | matches function definitions |
| Python | `class $C: $$$B` | matches classes |
| Python | `import $M` | matches imports |
| Python | `$F($$$A)` | matches calls |
| TS/JS | `function $F($$$A) { $$$B }` | also matches `export function` |
| TS/JS | `import { $$$N } from "$M"` | named imports |
| TS/JS | `import $N from "$M"` | loose: `$N` swallows the whole clause, so it also matches named imports |

### Silent false negatives — read the exit code, not just the output

The dominant failure is a pattern that parses but can never match, reported as **success**.
Measured exit codes:

| Exit | Meaning |
|---|---|
| `0` | matches found — **or** the pattern contains an ERROR node and silently matched nothing |
| `1` | the pattern is valid; there are genuinely no matches |
| `8` | the pattern does not parse (`Error: Cannot parse query as a valid pattern.`) |

`def $F($$$ARGS):` (no body) is the classic trap: it parses to a `function_definition` whose
`block` is a *required node* rather than a metavariable, so it only matches a function with a
literally empty body. It returns **nothing, with exit 0 and no error**. Always terminate a block
pattern with `$$$B`.

`--debug-query=pattern` prints the parsed pattern tree. Read it for required nodes that are not
metavariables — that is the tell, and it is the only one.

**Before concluding a pattern is wrong, confirm the target file contains the construct.** A
correct import pattern returns nothing on a file with no imports.

### Other gotchas

- Relational rules (`inside` / `has`) need `stopBy: end`, or they stop at the first
  non-matching child.
- In `--inline-rules` from the shell, escape metavariables (`\$VAR`) or single-quote the YAML.
- Patterns are language-specific: always pass `--lang` or real file paths.
- `scan` can rewrite; `run` is read-only pattern search.

## `ast-grep outline` — the pre-read step

`ast-grep outline` prints a compact structural map with line numbers: top-level **items** (imports,
functions, classes, structs, interfaces, modules, enums) and their direct **members** (fields,
methods, constructors, enum variants). It is local and syntax-only, cheap enough to run before any
full file read.

Read code in stages: find candidate files with search or file names, outline them, then open only
the source range the outline points to. Defaults adapt to input: a file shows its local structure
with member digests; a directory shows only its exported surface as grouped names.

```shell
ast-grep outline <file>                              # local structure
ast-grep outline <file> --items imports              # dependencies
ast-grep outline <dir> --items exports               # public surface of a subtree
ast-grep outline <file> --match <symbol> --type class --view expanded
ast-grep outline $(git diff --name-only HEAD) --items exports
```

### Argument guide

- `--items <KIND>` selects top-level items: `structure` for local declarations (file default),
  `exports` for public API (directory default), `imports` for dependencies, `all` when
  import/export edges matter together.
- `--view <VIEW>` controls detail, least to most: `names` for directory scans, `signatures` for
  one line per item, `digest` for signatures plus member names, `expanded` for one line per
  member with its line number.
- `--match <REGEX>` filters top-level items by name or signature. Rust regex, case-sensitive; it
  never matches members.
- `--type <TYPE[,TYPE...]>` keeps only some top-level symbol types, such as `--type
  class,function`. Member types like `method,field` never match top-level items.
- `--pub-members` hides private members when the view prints members.
- `--json=stream` emits one JSON object per file with precise ranges. Use it only to pipe or
  post-process entries; prefer text for navigation.

### Limits

`outline` shows local syntax structure. It does not resolve references, infer types, follow
re-export chains, or build a call graph. Use `ast-grep run`, `rg`, or compiler-backed tools for
those questions, then outline the candidate files they surface.

Outline is a pre-read step: once it points to the target, read only that range. Do not outline a
file you already understand.

## Granularity differs, and a smaller count is not a bug

Measured on `observe()`: 9 real call sites per Python `ast`, `ast-grep` returned 9, `ix callers`
returned 3 *caller functions* and correctly collapsed the 7 inside `_self_test`. Enumerate with
`ast-grep`, attribute impact with `ix`, cross-check when the count is decision-critical.

## Rules

- One authoritative answer is enough. LSP plus Ix plus repowise for the same fact is three
  chances to disagree and no extra certainty.
- Answer from the tool, not from training data. Never guess a codebase fact that a tool holds.
- A snippet locates a source. Read the source before quoting a number from it.
- If graph answers look stale, refresh the map (`ix map --silent`) before concluding anything
  from them.

## References — load on demand

- **references/rule_reference.md** — full ast-grep rule syntax: atomic, relational and composite
  rules, metavariables, utility rules. Before writing anything beyond a simple `--pattern`.