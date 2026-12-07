# Local development and operations

## Requirements

- Node.js `26.14.0` (see `.node-version`)
- pnpm `12.27.0`
- Docker Engine with the Compose plugin for the containerized stack

Install dependencies and validate the workspace:

```sh
pnpm install
pnpm check
cp .env.example .env
```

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

Stop PostgreSQL with `pnpm db:down`. This stops containers but retains the named database volume. To remove the local database and its data intentionally, run `docker compose down --volumes`.

## Full Docker Compose stack

Copy `.env.example` to `.env`, then run:

```sh
pnpm stack:up
```

Compose starts PostgreSQL, runs the migrations as a one-shot service, then starts the API and worker. The API readiness check is available at `http://localhost:3000/health/ready`; API liveness is `http://localhost:3000/health/live`. The worker Prometheus endpoint is `http://localhost:9464/metrics`.

```sh
pnpm stack:logs
pnpm stack:down
```

The `relay_postgres_data` named volume is retained by `stack:down`. Use `docker compose down --volumes` only when you explicitly want to destroy local database state.

The Compose credentials are development-only. Do not expose this stack to an untrusted network or reuse these credentials outside local development. Production deployment and secret management are intentionally outside this phase.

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

# Import an array of discovery candidates matching DiscoveryCandidateSchema.
pnpm relay boards import --file ./candidates.json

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

The CLI reads `.env` using Node's `--env-file-if-exists` flag. When running the CLI on the host, use the host database URL (`localhost:5433`). Inside Compose, services use the internal `postgres:5432` address.

## Prisma Postgres

For a remote Prisma Postgres environment, replace `DATABASE_URL` with the pooled application URL and `DIRECT_URL` with the direct connection URL. Prisma migrations must use the direct URL; do not point migrations at a transaction pooler. The Compose stack deliberately overrides both variables to use its local PostgreSQL service.
