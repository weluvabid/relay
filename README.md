# Relay

**A unified job-data platform across ATS providers.**

Relay discovers career boards, ingests published jobs, normalizes provider-specific payloads into a canonical model, reconciles board snapshots, and exposes searchable job data through REST, GraphQL, webhooks, and a CLI.

## Why Relay

Applicant tracking systems expose the same business object through different identifiers, APIs, pagination models, authentication rules, and field semantics. Relay centralizes those integrations behind one adapter contract so downstream workflows operate on canonical jobs, stable identities, and explicit provenance.

The core design principle is simple: **provider complexity ends at the adapter boundary**. Ingestion, persistence, search, and delivery share the same domain and application contracts regardless of the source provider.

## What Relay delivers

- **Nine ATS adapters:** Ashby, Greenhouse, Lever, Pinpoint, Recruitee, SmartRecruiters, Teamtailor, Workable, and Workday.
- **Board discovery and verification:** provider-aware URL parsing, source provenance, verification history, and operational board state.
- **Canonical normalization:** employment and workplace types, structured locations, ISO country codes, compensation intervals, timestamps, and external references.
- **Durable ingestion:** bounded concurrency, retry policies, ordered cursor checkpoints, idempotent page commits, lease recovery, and snapshot reconciliation.
- **PostgreSQL search:** weighted full-text search, trigram matching, structured filters, relevance ranking, and signed keyset pagination.
- **Shared interfaces:** REST, GraphQL, CLI, and versioned event-driven webhooks.
- **Operational visibility:** worker metrics, Prometheus alert rules, sync history, and bounded retention.

## Architecture

Relay is a modular monolith deployed as separate API and worker processes, with PostgreSQL as its durable state and coordination layer.

```text
ATS providers
    │
    ▼
Provider adapters ──► Canonical JobDraft
                           │
                           ▼
                    Ingestion service
                  bounded, checkpointed sync
                           │
                           ▼
                       PostgreSQL
              jobs · boards · sources · sync runs
                     observations · outbox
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

The API, GraphQL resolvers, and CLI share application services. The worker dispatches outbox events, delivers webhooks, and runs reliability maintenance. State transitions and publishable events are committed transactionally.

### Engineering decisions

- **One canonical boundary.** Provider adapters own request formats, pagination, source-field interpretation, and normalization. The rest of the system consumes `JobDraft` and shared provider contracts.
- **Independent identities.** Company, ATS source, and operational board have separate identities and lifecycles. A company can connect to multiple provider sources without merging their board identities.
- **Durable page progression.** Each page commit stores job changes, observations, content fingerprints, and the next cursor in one transaction. Replays are idempotent; conflicting replays are rejected.
- **Fenced ownership.** Sync lease generations prevent a worker with stale ownership from committing after another worker reclaims the run. PostgreSQL supplies lease-time authority, and `SKIP LOCKED` coordinates competing workers.
- **Transactional snapshots and events.** Successful sync completion reconciles the complete observed job set and writes its terminal event in one transaction. Failed or cancelled runs do not deactivate jobs from the previous successful snapshot.
- **PostgreSQL-native search.** Generated search documents, full-text and trigram indexes, ranking, filters, and cursor pagination live alongside the job records. There is no separate search-index synchronization pipeline.
- **Bounded work throughout.** Ingestion, provider detail enrichment, catalog imports, webhook delivery, retries, and maintenance all use explicit limits and recovery boundaries.
- **Contracts generated from runtime definitions.** Zod schemas drive REST/OpenAPI contracts; GraphQL SDL drives generated resolver types. Architecture checks analyze TypeScript imports and workspace dependencies.

See [Architecture](docs/architecture.md) for the complete system design and implementation details.

## Provider integrations

Relay includes adapters for:

- **Ashby:** public Job Postings API.
- **Greenhouse:** public Job Board API.
- **Lever:** public Postings API.
- **Pinpoint:** public careers JSON.
- **Recruitee:** Careers Site API.
- **SmartRecruiters:** public Posting API with bounded detail enrichment.
- **Teamtailor:** public API with customer-issued token and region selection.
- **Workable:** public careers widget endpoint.
- **Workday:** career-site CXS API with tenant-scoped board identity and bounded detail enrichment.

Provider endpoints, pagination, authentication, and normalization behavior are covered in [Adapter compatibility](docs/adapter-compatibility.md).

## Pending

- **Teamtailor:** adapter implementation, token and region handling, cursor pagination, and automated coverage are in place; provider integration is not yet complete.
- **Workday:** adapter implementation, tenant-scoped identity, detail enrichment, facet partitioning, and automated coverage are in place; provider integration is not yet complete.

## Quick start

Requirements: Node.js `26.14.0`, pnpm `12.27.0`, and Docker Compose.

Install Relay from its source repository:

```sh
git clone https://github.com/weluvabid/relay.git
cd relay
pnpm install --frozen-lockfile
pnpm relay init
pnpm stack:up
```

Run `pnpm check` when you want to execute the full development quality gate. Relay currently ships its self-hosted runtime as container images; the CLI is run from the source checkout rather than through `pnpm dlx`.

`pnpm relay init` creates `.env` from `.env.example`, generates independent webhook-encryption and search-cursor secrets, and refuses to overwrite an existing `.env`. Review the generated local defaults before starting the stack. The Compose stack starts PostgreSQL, applies migrations, then starts the API and worker. Use `pnpm relay init --yes` for non-interactive setup.

- API readiness: `http://localhost:3000/health/ready`
- API liveness: `http://localhost:3000/health/live`
- Worker metrics: `worker:9464/metrics` on the Compose network
- OpenAPI specification: [http://localhost:3000/openapi.json](http://localhost:3000/openapi.json), generated from the runtime REST schemas

For host-run development, database setup, environment configuration, and test workflows, see [Local development](docs/local-development.md).

## CLI

Start the interactive workspace after initialization and starting the stack:

```sh
pnpm relay init
pnpm stack:up
pnpm relay
pnpm relay settings
```

The Clack-powered workspace connects companies, synchronizes verified boards, searches collected jobs, and inspects connected boards. Company resolution uses provider catalogs, normalized company names, native board IDs, and explicit `provider:board-id` aliases. Ambiguous aliases are surfaced for selection rather than guessed.

The same workflows are available non-interactively:

```sh
pnpm relay add stripe linear anthropic
pnpm relay add https://boards.greenhouse.io/acme
pnpm relay add --file companies.txt
pnpm relay boards discover https://jobs.ashbyhq.com/acme
pnpm relay sync verified --json
pnpm relay jobs search "staff software engineer" --country-code US
```

Use `pnpm relay --help` for the complete command reference. The interactive workspace includes persistent settings for sync concurrency, catalog refresh behaviour, progress display, and diagnostics. Settings are stored at `${XDG_CONFIG_HOME:-~/.config}/relay/settings.json`; `pnpm relay settings` opens the settings menu without requiring a database connection. Sourcing, registry import/export, and company enrichment workflows are described in [Source registry](docs/source-registry.md) and [Local development](docs/local-development.md).

## Engineering and verification

The quality gates exercise the architecture at several levels:

- Unit and application tests across packages and apps.
- Provider-specific adapter tests and a shared readiness contract across all nine adapters.
- PostgreSQL integration tests for transactions, page idempotency, search plans, recovery, retention, and multi-process concurrency.
- A 1,000-job ingestion and webhook-delivery workload that verifies exact event/delivery counts and the configured delivery concurrency bound.
- A recorded seven-provider live normalization audit covering **1,780 jobs** and **19,070 field comparisons**, with zero normalization mismatches.
- TypeScript checks across workspace projects, ESLint, Prettier, and TypeScript-AST architecture checks.
- CI runs `pnpm check`, the container-entrypoint and release-contract tests, and `pnpm security:audit`.
- Version-tagged releases rerun the full test suites, publish multi-platform API and worker images to GHCR, and attach signed build provenance and image digests.

Run the quality gates:

```sh
pnpm check
pnpm security:audit
```

The exact stages and contribution workflow are described in [Contributing](CONTRIBUTING.md).

## Documentation

- [Architecture](docs/architecture.md) — package boundaries, identity, ingestion consistency, search, and delivery design.
- [Adapter compatibility](docs/adapter-compatibility.md) — provider endpoints, authentication, pagination, and normalization.
- [Source registry](docs/source-registry.md) — company/source identity, provenance, catalog freshness, and imports.
- [Search](docs/search.md) — PostgreSQL ranking, filters, and signed cursor pagination.
- [API contracts](docs/api-contracts.md) — OpenAPI generation and GraphQL Codegen.
- [Normalization audit](docs/normalization-audit.md) — live capture, deterministic replay, and field-level comparison.
- [Local development](docs/local-development.md) — environment, database, Compose, CLI, and test workflows.
- [Observability](observability/README.md) — worker metrics and Prometheus alert rules.
- [Releasing](docs/releasing.md) — version tags, container images, provenance, and release verification.

## License

Relay is licensed under the [Apache License 2.0](LICENSE).
