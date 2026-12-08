# Relay

A unified ATS integration and job intelligence engine.

Relay discovers public career boards, ingests job postings from ATS providers, normalizes them into a canonical model, and exposes the resulting data through REST, GraphQL, webhooks and an operational CLI.

## Initial providers

Ashby, Greenhouse, Lever, Workday, SmartRecruiters, Workable, Recruitee, Teamtailor and Pinpoint.

## Repository layout

```text
apps/api/             REST and GraphQL API
apps/cli/             Operational command-line interface
apps/worker/          Outbox and webhook delivery worker
packages/domain/      Canonical domain model
packages/application/ API-neutral application services
packages/persistence/ PostgreSQL and Prisma persistence
packages/             Shared application and infrastructure packages
adapters/             Provider integrations
observability/        Prometheus alert rules
```

## Development

Requirements: Node.js `26.14.0`, pnpm `12.27.0`, and Docker Compose (either `docker-compose` or `docker compose`).

```sh
pnpm install
cp .env.example .env
pnpm check
pnpm db:migrate:deploy
pnpm dev:api
pnpm dev:worker
```

## Full local stack

```sh
pnpm stack:up
```

This starts PostgreSQL, applies migrations, and starts the API and worker. API readiness: `http://localhost:3000/health/ready`. Worker metrics are available on the internal Compose network at `worker:9464/metrics` and are not published to the host.

## CLI

```sh
pnpm relay --help
pnpm relay boards discover https://jobs.ashbyhq.com/acme
pnpm relay boards list --provider greenhouse --status verified
pnpm relay sources list --provider workday --limit 100
pnpm relay sources export --file registry.jsonl
pnpm relay boards import --file candidates.jsonl
pnpm relay sync verified --json
```

The CLI delegates to the shared application layer. Use `--json` for machine-readable output and stable process exit codes for automation. See [Local development and operations](docs/local-development.md) for the full command reference, database setup, Compose lifecycle and environment configuration.
See [Adapter compatibility and provider constraints](docs/adapter-compatibility.md) for endpoint contracts, authentication transitions and known completeness boundaries.
See [Source registry](docs/source-registry.md) for canonical company/source identities, provenance, verification history and replay-safe bulk imports.

## Quality checks

```sh
pnpm test                 # Unit tests
pnpm test:adapters        # All provider tests plus the shared readiness contract
pnpm test:integration     # Provision isolated relay_test DB, migrate, run PostgreSQL tests
pnpm test:all             # Unit, all adapter tests/readiness and PostgreSQL integration tests
pnpm check                # test:all, typecheck, lint and format checks
pnpm security:audit
```

`pnpm test:integration` starts only the Compose PostgreSQL service, creates the isolated `relay_test` database if needed, applies migrations to it, and runs the persistence integration tests. It never uses the development database as the test target and leaves the test database in place for subsequent runs.
