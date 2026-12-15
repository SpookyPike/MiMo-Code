---
description: Resolve a focused library/API question against current, version-specific documentation
agent: build
subtask: false
---

Answer this documentation question: $ARGUMENTS

Use the existing `find-docs` skill for this lookup. Inspect the relevant dependency/version declaration when it affects the answer. Prefer installed source or repository documentation if it already resolves the question; otherwise use Context7 CLI through `npx --yes ctx7@latest` without registering another MCP server.

Resolve the library ID with `library <name> '<focused question>'`, then use `docs <libraryId> '<focused question>'`. Reuse an explicitly supplied or already-resolved ID. Use a version-specific ID when available for the installed version; disclose a version mismatch rather than assuming compatibility. Limit Context7 calls to at most three per question. Queries must contain the public API question, not repository code, credentials or private task data.

Return the direct answer, a minimal applicable example if useful, the dependency version and supporting documentation link. Do not implement or explore unrelated topics. If the lookup is unavailable or quota-limited, say so and use applicable official documentation or installed source.
