# Pull request format

Open a new task PR as **draft** after the first meaningful bounded commit is pushed. Keep
using the same PR branch as additional bounded commits land.

If the repository provides a PR template, use it instead of replacing it with this one.
Otherwise prefer this compact body:

```markdown
## Summary
- Explain the problem or intent.
- State the resulting behavior/change.

## Validation
- `command or check` — result

## Notes
- Only if needed: migration, risk, limitation, rollout, or follow-up.
```

Delete `Notes` when there is nothing material to say.

## What belongs in the PR body

- why the change exists;
- what behavior or contract changed;
- validation relevant to reviewers;
- migration/rollout/risk information;
- `Closes #123` / `Fixes #123` when merge should close an issue;
- focused reviewer guidance when a diff has a non-obvious review order.

## What does not

- a copied implementation plan;
- a transcript of commands or agent steps;
- one bullet per commit when the Commits tab already says it;
- raw logs or giant test output unless a failure/evidence artifact is itself relevant;
- claims that checks passed when they have not run.

## Lifecycle

**Draft:** scope is still moving, implementation incomplete, or validation incomplete.

**Ready for review:** author self-reviewed the diff, relevant checks ran, accidental changes
were removed, the title/body match the actual change, and known risks are stated.

After material pushes, refresh the body if its summary or validation became stale and
re-read GitHub checks/review state.

References:

- GitHub: creating a pull request and draft PRs: https://docs.github.com/en/pull-requests/how-tos/create-pull-requests/creating-a-pull-request
- GitHub: helping others review your changes: https://docs.github.com/en/pull-requests/concepts/helping-others-review-your-changes
- GitHub: issue-closing keywords: https://docs.github.com/en/get-started/writing-on-github/working-with-advanced-formatting/using-keywords-in-issues-and-pull-requests
