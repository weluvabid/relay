# Local development and operations

## Requirements

- Node.js `26.14.0` (see `.node-version`)
- pnpm `12.27.0`
- Docker Engine and either the standalone `docker-compose` command or the `docker compose` plugin

Install dependencies and configure local environment:

```sh
pnpm install
cp .env.example .env
# Generate and set WEBHOOK_SECRET_ENCRYPTION_KEY in .env:
openssl rand -base64 32
pnpm check
```

The API, worker, and CLI use the same active webhook encryption key (`WEBHOOK_SECRET_ENCRYPTION_KEY`) and key ID (`WEBHOOK_SECRET_ENCRYPTION_KEY_ID`). Webhook secrets are stored in authenticated, versioned AES-256-GCM envelopes. To rotate keys, generate a new 32-byte key and new key ID, set them as the active key on the API, worker, and CLI, and place the old key in `WEBHOOK_SECRET_ENCRYPTION_PREVIOUS_KEYS` as `old-id=old-base64-key`. The worker re-encrypts stored secrets in bounded batches during maintenance. Always change the key ID when changing key material. Keep previous keys configured until the worker logs `Webhook secret key rotation completed`; then remove the previous key. Legacy v1 envelopes without key IDs are decrypted by trying the configured key ring and are rewritten as v2. Host-run API defaults to loopback and does not require an API token. The local Compose stack also disables API bearer authentication and publishes the API only on `127.0.0.1`; it is intended for local development, not network-facing deployment. For any non-loopback deployment, keep `API_AUTH_MODE=auto` and configure `API_AUTH_TOKEN` with at least 32 random characters (for example, `openssl rand -hex 32`). Send it as `Authorization: Bearer $API_AUTH_TOKEN` for REST, GraphQL and API metrics requests.

`pnpm check` runs unit tests, the adapter readiness suite, and PostgreSQL integration tests. The integration runner starts only the Compose PostgreSQL service, creates `relay_test` if it does not exist, applies migrations to that database, and runs the integration test. It does not use the development database or start the API/worker.

## Local PostgreSQL

Start only PostgreSQL when running the API, worker and CLI directly on the host:

```sh
pnpm db:up
```

The database is published on `localhost:5433`, with the development credentials in `.env.example`. Apply migrations and generate the Prisma client:

```sh
pnpm db:migrate:deploy
pnpm db:generate
```

Run the processes in separate terminals:

```sh
pnpm dev:api
pnpm dev:worker
```

Stop the Compose stack with `pnpm db:down`. This stops containers but retains the named database volume. To remove the local database and its data intentionally, run `pnpm stack:destroy`.

## Full Docker Compose stack

Copy `.env.example` to `.env`, then run:

```sh
pnpm stack:up
```

Compose starts PostgreSQL, runs the migrations as a one-shot service, then starts the API and worker. The API readiness check is available at `http://localhost:3000/health/ready`; API liveness is `http://localhost:3000/health/live`. API routes and `/metrics` do not require a bearer token in this local stack. The published API port is bound to host loopback (`127.0.0.1`) and is not exposed to your LAN. The worker metrics endpoint is bound to the Compose network at `worker:9464/metrics` and is not published to the host.

```sh
pnpm stack:logs
pnpm stack:down
```

The `relay_postgres_data` named volume is retained by `stack:down`. Use `pnpm stack:destroy` only when you explicitly want to destroy local database state.

The Compose database credentials are development-only. PostgreSQL still requires its configured database password; disabling API bearer authentication does not disable database authentication. Production deployments should use `API_AUTH_MODE=auto`, keep the API bearer token in a managed secret store, and terminate TLS at a trusted ingress. Worker metrics are not host-published. Webhook destinations must use HTTPS and are resolved and pinned to a validated public IP for each delivery; redirects and private/reserved destinations are rejected. Webhook signing secrets are stored using AES-256-GCM with the externally supplied encryption key. Existing plaintext webhook secrets are upgraded when their next delivery is claimed. Back up this key securely; losing it makes encrypted webhook signing secrets unrecoverable.

## Test workflows

```sh
pnpm test
pnpm test:adapters
pnpm test:integration
pnpm test:all
```

- `test` runs deterministic unit tests only; adapter-specific tests are kept in the dedicated adapter suite.
- `test:adapters` runs each provider's adapter tests plus the shared readiness contract for all nine adapters.
- `test:integration` starts the Compose PostgreSQL service, creates `relay_test` if necessary, applies migrations, and runs all `*.integration.test.ts` files sequentially. The database is retained between runs.
- `test:all` runs unit tests, all adapter tests (including the shared readiness matrix), and PostgreSQL integration tests.

The integration runner uses `RELAY_TEST_DATABASE_URL` when explicitly supplied. For local Compose PostgreSQL, it defaults to the `relay_test` database on the configured `POSTGRES_PORT`. It refuses to target the same host, port and database as `DATABASE_URL` or `DIRECT_URL`. For a remote PostgreSQL server, provision a dedicated test database first and set `RELAY_TEST_DATABASE_URL`; remote database creation is intentionally not attempted.

The adapter readiness suite uses deterministic provider-shaped fixtures. It verifies each adapter's declared capabilities, fetches and normalizes one job into the canonical `JobDraft` contract, and verifies the board. These fixtures exercise the current adapter contracts; they are not captured live provider responses. The suite does not make live requests or claim current upstream compatibility. A live provider smoke runner is not included yet; live checks require a separately configured board and credential matrix.

## CLI

The CLI calls the same `RelayApplication` services used by the API. It does not implement a second copy of discovery, verification or ingestion logic. It connects directly to PostgreSQL using `DATABASE_URL` and disconnects when the command completes.

Run it through the root script:

```sh
pnpm relay --help
```

Examples:

```sh
# Discover and persist a supported ATS career board URL.
pnpm relay boards discover https://jobs.ashbyhq.com/acme

# Discover multiple URLs in one invocation.
pnpm relay boards discover-many \
  https://jobs.ashbyhq.com/acme \
  https://boards.greenhouse.io/example

# Import discovery candidates from a JSON array or replay-safe JSONL stream.
pnpm relay boards import --file ./candidates.json
pnpm relay boards import --file ./candidates.jsonl

# Browse the normalized ATS source catalog (separate from operational board state).
pnpm relay sources list --provider greenhouse --limit 100
pnpm relay sources export --file ./registry.jsonl

# Link verified ATS sources to companies using operator-supplied domain evidence.
pnpm relay companies import-enrichment --file ./company-enrichment.jsonl

# Browse boards and inspect a board.
pnpm relay boards list --provider greenhouse --status verified --limit 50
pnpm relay boards get greenhouse example
pnpm relay boards verify greenhouse example

# List jobs and trigger ingestion.
pnpm relay jobs list --provider greenhouse --board-id example
pnpm relay sync board greenhouse example
pnpm relay sync verified

# Inspect sync history.
pnpm relay sync-runs list --provider greenhouse --status failed
pnpm relay sync-runs get <run-id>
```

Add `--json` (or `-j`) to emit machine-readable output on stdout. Errors are written to stderr. Exit codes are stable: `0` success, `1` operational failure, `2` invalid command or input, `3` missing resource, and `130` interrupted operation. `--limit` defaults to 50 and is capped at 500; `--offset` defaults to 0.

The CLI reads `.env` using Node's `--env-file-if-exists` flag. It requires `WEBHOOK_SECRET_ENCRYPTION_KEY` because it shares webhook persistence with the API and worker. When running the CLI on the host, use the host database URL (`localhost:5433`). Inside Compose, services use the internal `postgres:5432` address.

### Provider credentials

The API and CLI use the same provider environment configuration:

- `TEAMTAILOR_API_TOKEN` is the customer-issued Public Read token. Set `TEAMTAILOR_REGION` to `eu`, `na` or `au` for that Teamtailor account. A Relay process currently uses one Teamtailor region.
- `RECRUITEE_CAREERS_SITE_TOKEN` is the customer-issued Careers Site API token. Recruitee's documented enforcement date is 10 February 2027; configure the token before then.

Keep these values in `.env` or your deployment secret manager. Do not commit populated credentials.

## Prisma Postgres

For a remote Prisma Postgres environment, replace `DATABASE_URL` with the pooled application URL and `DIRECT_URL` with the direct connection URL. Prisma migrations must use the direct URL; do not point migrations at a transaction pooler. The Compose stack deliberately overrides both variables to use its local PostgreSQL service.

## Reliability maintenance

The worker runs bounded maintenance every minute by default. It resumes a sync run after five minutes without progress from its persisted `nextCursor` when that board is synced again, prunes completed and abandoned running sync runs after 30 days, prunes delivered/dead webhook deliveries after 30 days, and prunes dispatched/dead-lettered outbox events after 30 days. Pending, retrying, leased, or otherwise non-terminal webhook work is never removed by retention. Retention windows and the maintenance interval can be changed with `SYNC_RUN_RETENTION_DAYS`, `WEBHOOK_DELIVERY_RETENTION_DAYS`, `OUTBOX_EVENT_RETENTION_DAYS`, and `WORKER_MAINTENANCE_INTERVAL_MS`.

API shutdown is bounded by `API_SHUTDOWN_TIMEOUT_MS` (30 seconds by default). Compose allows 40 seconds for the API container to stop so the process deadline can fire before Docker's stop deadline.

PostgreSQL reliability/load checks run through the isolated integration database. Run `pnpm test:load` to include the 1,000-job ingestion and webhook outbox/delivery workload in addition to the normal integration suite.
