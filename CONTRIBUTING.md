# Contributing

Relay is developed as a modular monolith with explicit package contracts. Changes should preserve the canonical domain model, provider boundaries, transactional ingestion lifecycle, and shared API/application behavior.

## Development environment

- Node.js `26.14.0` from `.node-version`
- pnpm `12.27.0`
- Docker Engine with Docker Compose

```sh
pnpm install
sh scripts/install-hooks.sh
```

Copy `.env.example` to `.env` when running the API, worker, or CLI locally. The integration test runner provisions an isolated `relay_test` database through Compose.

## Quality gates

Run the same quality gate used by CI:

```sh
pnpm check
pnpm security:audit
```

`pnpm check` runs these stages in order:

1. `pnpm api:contracts:check` — verifies generated GraphQL and OpenAPI contract artifacts.
2. `pnpm test:coverage` — prepares the isolated PostgreSQL integration database, then runs every `*.test.ts` file across `packages`, `apps`, and `adapters` in one Node.js coverage session.
3. `pnpm typecheck` — checks all 27 TypeScript projects, with four projects checked concurrently.
4. `pnpm lint` — ESLint with zero warnings allowed.
5. `pnpm format:check` — Prettier verification.
6. `pnpm architecture:check` — TypeScript-AST import analysis, workspace dependency validation, and cycle detection.

CI runs `pnpm check`, the container-entrypoint and release-contract tests, and `pnpm security:audit`.

### Focused test commands

```sh
pnpm test                  # Unit tests in packages and apps
pnpm test:adapters         # Provider tests and shared readiness matrix
pnpm test:integration      # PostgreSQL integration tests
pnpm test:all                   # Unit, adapter, integration, and container-entrypoint suites
pnpm test:container-entrypoint  # Container process selection and command override
pnpm test:release-contract       # Release tag and package-version validation
pnpm test:adapters:live    # Opt-in live provider smoke checks
pnpm test:normalization-audit
pnpm test:load
```

`pnpm test:load` runs the PostgreSQL integration suite with `RELAY_LOAD_TEST=1`, enabling the 1,000-job ingestion and webhook-delivery workload. The live adapter runner requires `RELAY_LIVE=1` and configured `RELAY_LIVE_<PROVIDER>_BOARD_ID` values. Teamtailor requires its API token and region. Workday requires both a career-site URL and board ID. The normalization audit captures and replays seven configured providers; see [Normalization audit](docs/normalization-audit.md).

## Change guidelines

### Domain and normalization

- Keep provider payload interpretation inside the provider adapter.
- Normalize into the canonical `JobDraft` contract before persistence.
- Preserve unknown employment and workplace values as explicit canonical unknown/unspecified values.
- Keep country codes canonical ISO 3166-1 Alpha-2 values.
- Preserve compensation intervals and timezone-qualified timestamps.
- Add fixture coverage for every provider-field mapping change.

### Ingestion and persistence

- Preserve provider/board/external-ID job identity.
- Keep page commits ordered, idempotent, and checkpointed.
- Treat a page replay with different content or a different next cursor as a conflict.
- Keep snapshot reconciliation, sync terminal state, and publishable outbox events transactionally consistent.
- Preserve lease-generation fencing and PostgreSQL-authoritative lease timing.
- Cover concurrency changes with PostgreSQL integration tests.

### Package boundaries

- Add workspace dependencies to the importing package manifest.
- Keep API, CLI, and worker as composition roots.
- Keep Prisma access inside persistence.
- Keep adapters dependent on the adapter SDK and shared adapter infrastructure.
- Run `pnpm architecture:check` after changing package dependencies or import boundaries.

## Commit messages

Use Conventional Commits. The commit-msg hook validates the subject line.

```text
feat(domain): add canonical job identity
fix(adapter): normalize hybrid workplace values
test(ingestion): cover stale lease reclamation
docs(search): describe signed cursor contract
```

## Dependencies

Commit `package.json` and `pnpm-lock.yaml` together. Use the pinned pnpm version and regenerate the lockfile with `pnpm install` after dependency changes.
