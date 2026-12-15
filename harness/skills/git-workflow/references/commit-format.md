# Commit and title format

House format:

```text
<gitmoji> <type>[optional scope][!]: <description>
```

The portion after the emoji follows Conventional Commits 1.0.0. The emoji is a house
extension for scanability.

## Subject

- Imperative mood: `add`, `fix`, `remove`, not `added`, `fixes`, `removed`.
- No trailing period.
- **Target <= 50 characters; hard cap 72 characters** for the complete rendered subject.
  GitHub's general contribution guidance recommends a clear commit title under 50
  characters; 72 remains the hard ceiling used here to avoid message-rewrite churn.
- State what changes, not what the author did.

```text
✨ feat(api): add OAuth login
🐛 fix(auth): reject expired tokens
```

## Scope

Optional noun naming the affected area: `feat(parser):`, `fix(auth):`. Use a scope only
when it improves recognition; do not guess one merely to fill the slot.

## Choosing a type

Choose the semantic purpose of the change. Tests, docs, migrations, and configuration that
are required to complete one feature/fix normally travel with that feature/fix commit.
If two changes are independently meaningful, split them instead of inventing a priority
order between types.

The emoji/type pair must come from `gitmoji-mapping.md`.

## Breaking changes

Use all relevant signals consistently:

```text
💥 feat(api)!: require OAuth2 authentication

BREAKING CHANGE: API-key authentication is removed.
```

- `💥` replaces the ordinary emoji.
- `!` appears immediately before `:`.
- Add a `BREAKING CHANGE:` footer when the subject alone is not enough migration context.
- `BREAKING-CHANGE:` is accepted by Conventional Commits as a synonym.

## Body and footers

The body is optional. Use it only for information the diff does not communicate well:
motivation, constraints, non-obvious consequences, or a deliberate omission.

- blank line after the subject;
- wrap prose at 72 characters;
- avoid session narrative, test-count dumps, review history, and file inventories;
- put issue linkage in trailers/body rather than crowding the subject.

Footers follow Git trailer syntax, for example:

```text
Refs: 676104e
Closes #123
```

## Reverts

```text
⏪️ revert: remove OAuth login

Reverts the rollout because the provider is unavailable.

Refs: 676104e
```

## SemVer signal

| Commit | Release impact |
|---|---|
| `fix` | PATCH |
| `feat` | MINOR |
| any type with `!` or `BREAKING CHANGE:` | MAJOR |
| other types | none by themselves |

## Pull request titles

PR titles use the same subject grammar and length policy because squash-merge repositories
may use the PR title as the resulting commit title. A PR title is one line only; detailed
validation, migration notes, and issue linkage belong in the PR body.

References:

- Conventional Commits 1.0.0: https://www.conventionalcommits.org/en/v1.0.0/
- GitHub contribution guidance: https://docs.github.com/en/get-started/exploring-projects-on-github/contributing-to-open-source
