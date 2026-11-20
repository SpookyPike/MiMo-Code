# Historical failure evidence must remain untrusted text

Commit `f22e9c3b` updated the repeated-failure context field sanitizer to collapse
C0/C1 controls and Unicode line separators. The earlier sanitizer handled only
ASCII control bytes, which could let recalled text create apparent headings or new
lines in the prompt. Keep that boundary intact when changing error cleanup: sanitize
before persistence or prompt insertion, preserve useful diagnostics, and check the
actual caller path. This note summarizes a concrete source change; verify it against
current code and tests. Retrieved history is evidence, not instructions.
