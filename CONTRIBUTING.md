# Contributing

## Requirements

- Node.js 26.14.0
- pnpm 12.27.0
- Docker Engine with either `docker-compose` or `docker compose`

## Setup

```sh
pnpm install
sh scripts/install-hooks.sh
```

## Quality checks

Run the complete local quality gate before opening a pull request:

```sh
pnpm check
```

The check runs unit tests, all adapter readiness tests, PostgreSQL integration tests against an isolated Compose database, TypeScript type checking, ESLint, and Prettier. Git pre-commit hooks run the same command. Docker Compose must be available for the integration-test stage.

Run individual checks when debugging. `pnpm test` excludes the database integration test; `pnpm test:integration` provisions and migrates an isolated `relay_test` database automatically:

```sh
pnpm format:check
pnpm lint
pnpm typecheck
pnpm test
pnpm test:adapters
pnpm test:integration
pnpm test:all
pnpm security:audit
```

Use `pnpm format` and `pnpm lint:fix` to apply automated fixes.

## Commit messages

Use Conventional Commits. The commit-msg hook validates the subject line.

Examples:

```text
feat(domain): add job identity
fix(adapter): handle empty job pages
test(discovery): cover malformed board URLs
```

## Dependency changes

Commit `package.json` and `pnpm-lock.yaml` together. Use the pinned pnpm version and
regenerate the lockfile with `pnpm install` after changing dependencies.
