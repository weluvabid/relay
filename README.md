# Relay

**A unified job data platform across ATS providers.**

Relay discovers career boards, ingests job postings, normalizes provider-specific data into one canonical model, reconciles board snapshots, and makes the resulting jobs searchable through REST, GraphQL, webhooks, and a CLI.

## Why Relay exists

Job data is distributed across applicant tracking systems, each with its own identifiers, endpoints, pagination model, authentication rules, and field semantics. Every downstream consumer ends up rebuilding the same integration layer: fetching postings, interpreting inconsistent fields, handling retries, deduplicating records, and keeping search indexes current.

Relay centralizes that work.

The project is built around one goal: **make job data predictable across sources**. Provider-specific complexity stays at the adapter boundary. The rest of the system works with canonical jobs, stable identities, explicit provenance, and consistent application contracts.

## Frozen baseline

This documentation describes the Relay baseline frozen on 8 December 2026. Provider coverage, API and CLI contracts, ingestion guarantees, search behavior, and verification workflows are aligned to this implementation snapshot.

## What Relay delivers

- **Nine ATS adapters:** Ashby, Greenhouse, Lever, Pinpoint, Recruitee, SmartRecruiters, Teamtailor, Workable, and Workday.
- **Board discovery and verification:** identify career boards, retain source URLs and provenance, and track verification history.
- **Canonical job normalization:** consistent employment types, workplace types, locations, compensation intervals, timestamps, and external references.
- **Reliable ingestion:** bounded concurrency, retry policy, ordered cursor checkpoints, idempotent page commits, snapshot reconciliation, and recoverable sync leases.
- **Unified search:** PostgreSQL full-text search and trigram matching, structured filters, relevance ranking, and signed keyset cursors.
- **Multiple interfaces:** REST, GraphQL, CLI, and event-driven webhooks.
- **Operational visibility:** worker metrics, Prometheus alert rules, sync history, and bounded retention.

Workday's adapter and tests remain in the repository; further Workday work is currently on hold.

## Architecture at a glance

Relay is a modular monolith with explicit package boundaries and PostgreSQL as its persistence backbone.

```text
ATS providers
    │
    ▼
Provider adapters ──► Canonical JobDraft
                           │
                           ▼
                    Ingestion service
                           │
                 bounded, checkpointed sync
                           │
                           ▼
                       PostgreSQL
                    jobs · boards · sources
                    sync runs · outbox
                           │
             ┌─────────────┼──────────────┐
             ▼             ▼              ▼
          REST API      GraphQL API      CLI
             │             │              │
             └─────────────┼──────────────┘
                           ▼
                    Search and queries

PostgreSQL outbox ──► Worker ──► Signed webhooks
```

The API, GraphQL resolvers, and CLI share the same application services. The worker owns outbox dispatch, webhook delivery, and reliability maintenance. PostgreSQL transactions keep job writes, sync checkpoints, observations, and publishable events consistent.

See [Architecture](docs/architecture.md) for the system boundaries and the decisions behind them.

## Provider integrations

- **Ashby:** public Job Postings API.
- **Greenhouse:** public Job Board API.
- **Lever:** public Postings API.
- **Pinpoint:** public careers JSON.
- **Recruitee:** Careers Site API; token transition scheduled for February 2027.
- **SmartRecruiters:** public Posting API with bounded detail enrichment.
- **Teamtailor:** public API with customer-issued token.
- **Workable:** public careers widget endpoint.
- **Workday:** career-site CXS adapter included; further work is on hold.

Provider endpoint behavior, pagination, authentication, and normalization details are documented in [Adapter compatibility](docs/adapter-compatibility.md).

## Quick start

Requirements: Node.js `26.14.0`, pnpm `12.27.0`, and Docker Compose.

```sh
pnpm install
pnpm relay init
pnpm check
pnpm stack:up
```

`pnpm relay init` creates `.env` from `.env.example`, generates independent webhook-encryption and search-cursor secrets, and refuses to overwrite an existing `.env`. Review the generated local defaults before starting the stack. The full Compose stack starts PostgreSQL, applies migrations, then starts the API and worker. Use `pnpm relay init --yes` for non-interactive setup.

- API readiness: `http://localhost:3000/health/ready`
- API liveness: `http://localhost:3000/health/live`
- Worker metrics: `worker:9464/metrics` on the Compose network

For host-run development, database setup, environment configuration, and CLI workflows, see [Local development](docs/local-development.md) and [CLI onboarding](docs/cli-onboarding.md).

## CLI

Start the interactive workspace after initialization and starting the stack:

```sh
pnpm relay init
pnpm stack:up
pnpm relay
```

The Clack-powered workspace checks the local database, then lets you connect companies, sync verified boards, search collected jobs, or inspect connected boards. Connecting companies refreshes the internal ATS catalogs, searches company names and board aliases, previews the provider-scoped board candidates, imports them through the existing registry, and verifies each board. Catalog source repositories and raw catalog files remain internal implementation details.

You can use the same resolver without opening the home menu:

```sh
pnpm relay add stripe linear anthropic
pnpm relay add https://boards.greenhouse.io/acme
pnpm relay add --file companies.txt
```

`companies.txt` accepts one company name, board alias, or supported ATS career-board URL per line; blank lines and lines beginning with `#` are ignored. Board aliases include the catalog company name, native board ID, and the explicit `provider:board-id` form. Ambiguous aliases are not guessed. Use `--yes` to approve catalog downloads and candidate imports in non-interactive runs; it does not start job synchronization automatically.

Advanced commands remain available:

```sh
pnpm relay --help
pnpm relay init

pnpm relay boards discover https://jobs.ashbyhq.com/acme
pnpm relay boards list --provider greenhouse --status verified
pnpm relay sources list --provider greenhouse --limit 100
pnpm relay sources export --file registry.jsonl
pnpm relay boards import --file candidates.jsonl

# Inspect upstream source size before downloading anything.
pnpm relay sourcing greenhouse --slug stripe --dry-run

# Approve processing; download bytes only when the retained revision is missing.
pnpm relay sourcing greenhouse --slug stripe --yes

# Seed every accepted company from a provider catalog in bounded import batches.
pnpm relay sourcing greenhouse --all --dry-run
pnpm relay sourcing greenhouse --all --yes

# Other supported sourcing providers (Workday remains paused)
pnpm relay sourcing ashby --slug 0g --dry-run
pnpm relay sourcing lever --slug stripe --dry-run
pnpm relay sourcing smartrecruiters --slug 01Systems --dry-run
pnpm relay sourcing workable --slug 0x --dry-run
pnpm relay sourcing recruitee --slug 11bitstudios --dry-run
pnpm relay sourcing teamtailor --slug 123pousse --dry-run
pnpm relay sourcing pinpoint --slug 10kai --dry-run
pnpm relay sync verified --json
pnpm relay jobs search "staff software engineer" --country-code US
```

The CLI uses the same application services as the API. The Sourcing Engine supports Ashby, Greenhouse, Lever, SmartRecruiters, Workable, Recruitee, Teamtailor, and Pinpoint; Workday remains paused. Metadata checks are lightweight, source bytes are downloaded only after explicit approval (`--yes` for non-interactive commands or the interactive confirmation) and only when the retained revision is missing, and retained CSV revisions are streamed through `csv-parse` into the existing board-discovery import path. Use `--slug` to import one candidate or `--all` to import every unique accepted candidate from that provider catalog; full-catalog imports are spooled to a temporary JSONL file and persisted in batches of 500, keeping candidate memory bounded. `--dry-run` reports the upstream file size without downloading it. `--json` emits machine-readable output for automation. Recruitee and Teamtailor catalog rows may use customer-owned career domains; the provider-native board ID is taken from that provider's catalog slug, and imported records remain candidates until normal board verification succeeds. Generic URL discovery still requires a recognized ATS host. `companies candidates` reports exact normalized company-name matches found across at least two ATS providers; these are review suggestions only and never merge or relink sources. See [Source registry](docs/source-registry.md) and [Local development](docs/local-development.md) for the complete command reference.

## Engineering and verification

The frozen baseline is supported by layered automated verification:

- Unit and application tests across packages and apps.
- Provider-specific adapter tests and a shared readiness contract for all nine adapters.
- PostgreSQL integration tests for persistence, transactions, concurrency, recovery, and delivery.
- A seven-provider live normalization audit: 1,780 jobs and 19,070 field comparisons, with zero normalization mismatches; upstream gaps and redacted fields are reported separately.
- TypeScript checks across 26 projects.
- ESLint, Prettier, and TypeScript-AST architecture checks.
- CI runs `pnpm check` and `pnpm security:audit`.

Run the full quality gate:

```sh
pnpm check
pnpm security:audit
```

The exact test stages and CI workflow are described in [Contributing](CONTRIBUTING.md) and [Local development](docs/local-development.md).

## Documentation

- [Architecture](docs/architecture.md) — package boundaries, data model, ingestion consistency, security, and design rationale.
- [Search](docs/search.md) — PostgreSQL ranking, filters, and signed cursor pagination.
- [Adapter compatibility](docs/adapter-compatibility.md) — provider endpoints, auth, pagination, and source-specific behavior.
- [Source registry](docs/source-registry.md) — company/source identity, provenance, verification, and imports.
- [Normalization audit](docs/normalization-audit.md) — live capture, deterministic replay, and field-level comparison.
- [Local development](docs/local-development.md) — environment, database, Compose, CLI, and test workflows.
- [Observability](observability/README.md) — worker metrics and Prometheus alert rules.
