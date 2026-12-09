# Local development

## Requirements

- Node.js `26.14.0` from `.node-version`
- pnpm `12.27.0`
- Docker Engine and Docker Compose

Install dependencies and initialize the local environment:

```sh
pnpm install
pnpm relay init
```

The initializer copies `.env.example` to `.env`, generates an independent 32-byte `WEBHOOK_SECRET_ENCRYPTION_KEY` and a 32-byte hexadecimal `RELAY_SEARCH_CURSOR_SECRET`, and creates the file with owner-only permissions. It never overwrites an existing `.env`; review and edit existing configuration manually. For non-interactive setup, use `pnpm relay init --yes`.

## Run PostgreSQL and host processes

Start PostgreSQL:

```sh
pnpm db:up
```

The database is published on `localhost:5433` with the development credentials from `.env.example`.

Generate the Prisma client and apply migrations:

```sh
pnpm db:generate
pnpm db:migrate:deploy
```

Run the API and worker in separate terminals:

```sh
pnpm dev:api
pnpm dev:worker
```

Run CLI commands from another terminal:

```sh
pnpm relay --help
pnpm relay init
```

Stop PostgreSQL with `pnpm db:down`. The named `relay_postgres_data` volume retains database state between starts.

## Run the full Compose stack

Copy `.env.example` to `.env`, set the application secrets, then run:

```sh
pnpm stack:up
```

Compose starts PostgreSQL, applies migrations through the one-shot migration service, and starts the API and worker.

- API readiness: `http://localhost:3000/health/ready`
- API liveness: `http://localhost:3000/health/live`
- Worker metrics: `worker:9464/metrics` on the internal Compose network

The API host port is bound to `127.0.0.1`. The local Compose profile disables API bearer authentication and is intended for local development. For network-facing deployments, use `API_AUTH_MODE=auto`, configure `API_AUTH_TOKEN` with at least 32 random characters, and terminate TLS at a trusted ingress.

```sh
pnpm stack:logs
pnpm stack:down
```

`pnpm stack:down` retains the named database volume. `pnpm stack:destroy` removes the Compose volumes and their database state.

## Environment and secrets

The main environment variables are documented in `.env.example`.

- `DATABASE_URL`: application database connection.
- `DIRECT_URL`: direct PostgreSQL connection for Prisma migrations.
- `WEBHOOK_SECRET_ENCRYPTION_KEY`: base64-encoded 32-byte AES-256-GCM key.
- `WEBHOOK_SECRET_ENCRYPTION_KEY_ID`: active encryption key identifier.
- `WEBHOOK_SECRET_ENCRYPTION_PREVIOUS_KEYS`: previous key ring during rotation.
- `RELAY_SEARCH_CURSOR_SECRET`: HMAC key for signed search cursors.
- `API_AUTH_MODE` / `API_AUTH_TOKEN`: API bearer authentication configuration.
- `TEAMTAILOR_API_TOKEN` / `TEAMTAILOR_REGION`: Teamtailor credentials and data region.
- `RECRUITEE_CAREERS_SITE_TOKEN`: Recruitee Careers Site API credential.

### Webhook encryption key rotation

Webhook secrets are stored in versioned AES-256-GCM envelopes. To rotate the active key:

1. Generate a new 32-byte key and assign a new key ID.
2. Configure the new active key on API, worker, and CLI processes.
3. Add the previous key as `old-id=old-base64-key` in `WEBHOOK_SECRET_ENCRYPTION_PREVIOUS_KEYS`.
4. Allow the worker's bounded maintenance process to re-encrypt stored subscriptions.
5. Remove the previous key after the worker logs `Webhook secret key rotation completed`.

Keep the active and previous keys in a managed secret store for deployed environments.

## Test workflows

```sh
pnpm test
pnpm test:adapters
pnpm test:integration
pnpm test:all
pnpm check
pnpm security:audit
```

`pnpm check` is the CI quality gate. It verifies generated API contracts, coverage, TypeScript, lint, formatting, and architecture checks. The coverage stage prepares the isolated PostgreSQL test database, then executes every `*.test.ts` file under `packages`, `apps`, and `adapters` in one Node.js test-coverage session.

The focused commands are useful when debugging:

- `pnpm test`: unit tests under packages and apps.
- `pnpm test:adapters`: provider adapter tests and shared nine-provider readiness suite.
- `pnpm test:integration`: PostgreSQL integration tests, including query-plan regression checks for search and queue/retention queries.
- `pnpm test:all`: unit, adapter, and integration suites.
- `pnpm test:adapters:live`: opt-in live provider smoke checks.
- `pnpm test:normalization-audit`: deterministic tests for normalization audit logic.
- `pnpm test:load`: runs the PostgreSQL integration suite with `RELAY_LOAD_TEST=1`, enabling the 1,000-job ingestion and webhook-delivery workload with delivery concurrency assertions.

### PostgreSQL integration database

The integration runner starts only the Compose PostgreSQL service, waits for readiness, creates `relay_test` when needed, generates Prisma Client, and applies migrations to the test database.

By default, the runner uses `relay_test` on the configured `POSTGRES_PORT`. Set `RELAY_TEST_DATABASE_URL` to use a separately provisioned PostgreSQL test database. The runner compares host, port, and database identity against `DATABASE_URL` and `DIRECT_URL` before running tests.

The integration database is retained between runs, allowing migrations and test setup to be reused.

## CLI workflows

The CLI calls the same `RelayApplication` services as the API and connects directly to PostgreSQL.

```sh
# Discover and persist a career board.
pnpm relay boards discover https://jobs.ashbyhq.com/acme

# Discover several boards.
pnpm relay boards discover-many \
  https://jobs.ashbyhq.com/acme \
  https://boards.greenhouse.io/example

# Import candidates from JSON or JSONL.
pnpm relay boards import --file ./candidates.json
pnpm relay boards import --file ./candidates.jsonl

# Browse sources and export a reproducible registry snapshot.
pnpm relay sources list --provider greenhouse --limit 100
pnpm relay sources export --file ./registry.jsonl

# Link verified sources to a canonical company.
pnpm relay companies import-enrichment --file ./company-enrichment.jsonl

# Verify boards, browse jobs, and synchronize.
pnpm relay boards verify greenhouse example
pnpm relay jobs list --provider greenhouse --board-id example
pnpm relay sync board greenhouse example
pnpm relay sync verified

# Search across normalized jobs.
pnpm relay jobs search "staff software engineer" --country-code US

# Inspect sync history.
pnpm relay sync-runs list --provider greenhouse --status failed
```

Add `--json` or `-j` for machine-readable output. Errors go to stderr. Exit codes are `0` for success, `1` for operational failure, `2` for invalid command/input, `3` for missing resource, and `130` for interruption.

The CLI reads `.env` through Node's `--env-file-if-exists` support. Host-run processes use the host database address (`localhost:5433`); Compose services use `postgres:5432`.

## Provider credentials

- Teamtailor uses `TEAMTAILOR_API_TOKEN` and `TEAMTAILOR_REGION` (`eu`, `na`, or `au`).
- Recruitee accepts `RECRUITEE_CAREERS_SITE_TOKEN`; configure it for boards that require Careers Site API authentication.

Keep credentials in `.env` or a deployment secret manager.

## Prisma Postgres

For Prisma Postgres, use the pooled application URL for `DATABASE_URL` and the direct connection URL for `DIRECT_URL`. Migrations run through the direct connection. The local Compose stack supplies its own PostgreSQL URLs.

## Worker maintenance and shutdown

The worker runs bounded maintenance every minute by default:

- Reclaims stale sync runs from their persisted page checkpoint.
- Prunes terminal sync runs after 30 days.
- Prunes delivered/dead webhook deliveries after 30 days.
- Prunes dispatched/dead-lettered outbox events after 30 days.
- Rotates stored webhook secrets in bounded batches.

Pending, retrying, and leased webhook deliveries remain part of the active delivery lifecycle. Configure retention with `SYNC_RUN_RETENTION_DAYS`, `WEBHOOK_DELIVERY_RETENTION_DAYS`, and `OUTBOX_EVENT_RETENTION_DAYS`; configure the maintenance cadence with `WORKER_MAINTENANCE_INTERVAL_MS`.

API shutdown is bounded by `API_SHUTDOWN_TIMEOUT_MS` (30 seconds by default). The Compose API container allows 40 seconds for graceful process shutdown.
