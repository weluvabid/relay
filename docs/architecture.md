# Relay architecture

Relay is a PostgreSQL-backed job data platform that turns provider-specific ATS feeds into a canonical, searchable job dataset. Its architecture concentrates upstream variability at the adapter boundary and keeps ingestion, persistence, search, and delivery on shared contracts.

## Design objective

Every ATS exposes a different view of the same business object: a published job. Identifiers, pagination, location structures, employment labels, compensation formats, and authentication vary by provider.

Relay gives downstream systems one stable model and one operational lifecycle:

1. Discover a career board and retain its source identity and provenance.
2. Verify the board and establish its operational eligibility.
3. Fetch provider pages through a provider adapter.
4. Normalize each posting into `JobDraft`.
5. Commit jobs, page observations, checkpoints, and events transactionally.
6. Reconcile the board's active-job snapshot when a sync succeeds.
7. Search and expose canonical jobs through REST, GraphQL, and CLI.
8. Deliver domain events through a leased webhook worker.

This separation lets provider-specific changes remain local while the rest of the platform evolves against stable contracts.

## System shape

Relay uses a modular-monolith deployment with separate API and worker processes.

- **Domain:** canonical jobs, provider identities, schemas, and business contracts.
- **Adapter SDK:** provider adapter interfaces and capability contracts.
- **Provider adapters:** HTTP integration, pagination, provider mapping, and normalization.
- **Discovery:** career URL parsing, board identity, and candidate registration.
- **Ingestion:** sync lifecycle, bounded concurrency, retry policy, cursor progression, and cancellation.
- **Application:** API-neutral use cases shared by REST, GraphQL, and CLI.
- **Persistence:** PostgreSQL transactions, Prisma mapping, search, sync state, and outbox.
- **Events:** versioned event envelopes and event contracts.
- **Delivery:** outbox dispatch, webhook validation, signing, retries, and delivery leases.
- **API:** Fastify REST routes and GraphQL composition.
- **CLI:** operational workflows over the shared application services.
- **Worker:** outbox/webhook delivery and periodic reliability maintenance.

The API, CLI, and worker are composition roots. They assemble application services and infrastructure at process startup.

### Dependency direction

```text
domain
  ▲
  ├── adapter-sdk ──► provider adapters ──► adapter-catalog
  │
  ├── discovery
  ├── ingestion ◄── adapter-sdk / discovery / async
  ├── events
  ├── application
  ├── persistence
  └── delivery ◄── events / transport

application + persistence + adapter-catalog
                  │
             API / CLI

persistence + delivery + observability
                  │
                worker
```

The domain package owns canonical contracts and has no workspace dependencies. Provider adapters depend on the adapter SDK and shared adapter utilities; the catalog composes concrete adapters. Ingestion orchestrates adapters through interfaces. Persistence implements application-facing contracts and encapsulates Prisma. Delivery consumes event contracts and transport primitives. The architecture check validates the declared workspace graph, import declarations, and cycle-free dependency direction using the TypeScript AST.

## Canonical data and identity

### Canonical job contract

Adapters produce `JobDraft` records with a consistent shape:

- Provider, canonical board ID, external job ID, and canonical URL.
- Title, description, department, and team.
- Canonical employment type.
- One or more structured locations with ISO country codes and workplace type.
- Optional compensation with currency, range, and explicit pay interval.
- Timezone-qualified publication and provider-update timestamps.
- Application URL.

Normalization is explicit and field-aware. Provider values are mapped into canonical enums; unknown employment values remain `UNKNOWN`, and workplace values use `UNSPECIFIED` when source evidence is incomplete. Country names and identifiers are resolved to ISO 3166-1 Alpha-2 codes. Compensation preserves distinct intervals such as `BIWEEK` and `SEMIMONTH`.

Location deduplication uses structured identity. Complementary metadata is merged when one unambiguous location match exists; distinct offices and workplace arrangements retain separate identities.

### Separate company, source, and board identities

Relay models three related concepts independently:

- **Company:** identified by a normalized canonical website domain.
- **ATS source:** identified by `sourceKey = <provider>:<canonical board ID>`, with provenance and observed source URLs.
- **Operational board:** identified by `(provider, boardId)` and owns verification and synchronization state.

A company can have multiple ATS sources. A source catalog record describes discovery confidence and company linkage; the operational board describes whether ingestion can run now. Verification attempts are append-only, while the board status is the current projection.

`providerBoardId` preserves the identifier required by the upstream API. For Workday, Relay's board ID is tenant- and site-scoped while the original provider site ID is retained for adapter calls. This prevents identical site IDs across tenants from colliding.

A job's persistence identity is `(provider, boardId, externalId)`.

## Ingestion consistency

Ingestion is designed around bounded work, durable progress, and explicit ownership.

### Bounded execution

- Per-provider and global board concurrency are configured independently.
- Page fetches follow each adapter's declared pagination capability.
- Retry attempts are bounded and cancellation-aware.
- Retry-After supports delta-seconds and HTTP-date forms.
- Worker-pool failure stops new scheduling, signals active work, drains active promises, and then propagates the first failure.
- Concurrent requests for the same board and cancellation scope coalesce into one in-flight operation.

These controls keep upstream load predictable and ensure that a failure has a defined completion boundary.

### Ordered, idempotent page commits

Each sync run is a durable cursor chain. A page commit validates the current checkpoint and records:

- Canonical job upserts.
- The run's observed job identities.
- The page cursor, next cursor, and content fingerprint.
- Page and job counters.
- Publishable outbox events.

The page write and checkpoint update share one database transaction. A SHA-256 fingerprint covers normalized jobs and the next cursor. Replaying the same page is idempotent; replaying the cursor with different content or a different next cursor is rejected.

### Lease ownership and recovery

A sync run carries a monotonically increasing `leaseGeneration`.

- New runs start at generation `1`.
- Reclaiming an expired run increments the generation.
- Page commits and terminal transitions verify the generation while holding the run row lock.
- A worker holding an older generation loses write authority immediately after reclamation.
- PostgreSQL `clock_timestamp()` is the lease-time authority for creation, progress renewal, and stale-run selection.
- `FOR UPDATE SKIP LOCKED` coordinates competing reclaimers.
- A partial unique index allows one running sync per board.

This fencing model separates durable run identity from worker ownership and makes late responses safe to reject.

### Verification and snapshot reconciliation

Page commits and successful run completion take a shared lock on the board row. Verification transitions take a conflicting row lock, serializing ingestion against board status changes.

Every page records observed job identities in `sync_run_jobs`. On successful completion, one transaction:

1. Marks the run terminal.
2. Reconciles the board's active jobs against the run's complete observation set.
3. Updates successful-sync metadata.
4. Writes the terminal outbox event.

The observation table makes the snapshot boundary explicit. Jobs seen in earlier runs remain active when present in the successful snapshot; jobs absent from the completed snapshot become inactive. Failed and cancelled runs retain their committed page data; snapshot deactivation occurs only when a run completes successfully.

An empty successful result is guarded when the board previously had active jobs. This protects board state from a provider response that contains no usable observations.

## Search architecture

PostgreSQL provides the first-class search engine:

- A weighted generated `tsvector` indexes title, description, department, and team.
- GIN supports full-text search.
- `pg_trgm` indexes title and company name for partial matching.
- Structured filters apply before pagination.
- Exact and prefix title evidence receives the strongest ranking weight.
- Deterministic tie-breakers stabilize page ordering.

Search is a separate relevance-ranked operation from offset-paginated job listing. The REST, GraphQL, and CLI interfaces share the same application and persistence contract. Signed HMAC-SHA256 keyset cursors bind continuation state to the normalized query, filters, and page size.

See [Search](search.md) for ranking and cursor details.

## Events and webhook delivery

Job and sync state changes create versioned event envelopes through the transactional outbox. The outbox event is committed alongside the state transition that makes it publishable.

The worker claims dispatch and delivery work using leases. Retries are bounded and use stable delivery IDs, giving receivers an idempotency key under at-least-once delivery semantics.

Webhook destinations use HTTPS. DNS answers are classified with `ipaddr.js`; every resolved address must satisfy the public-address policy. The connection uses a validated resolved address while preserving the original hostname for TLS and HTTP host semantics. Webhook payloads are signed with subscription secrets encrypted at rest using versioned AES-256-GCM envelopes and externally managed keys.

## Operational model

- PostgreSQL is the durable source of truth for boards, sources, jobs, sync runs, observations, outbox events, subscriptions, and delivery history.
- The API exposes liveness and readiness separately.
- The worker exposes Prometheus metrics and bounded lifecycle/shutdown behavior.
- Maintenance reclaims stale sync and delivery leases and prunes terminal history according to configured retention windows.
- Search indexes are maintained by PostgreSQL as job rows change, keeping indexing in the persistence write path.

## Verification model

The implementation is verified through complementary layers:

- **Unit tests:** domain schemas, normalization utilities, async primitives, application behavior, API/CLI contracts, and worker logic.
- **Adapter tests:** provider parsing, pagination, normalization, error mapping, and the shared readiness contract across nine adapters.
- **PostgreSQL integration:** transaction boundaries, uniqueness, concurrent writes, sync fencing, snapshot reconciliation, recovery, search, outbox, delivery leases, and query-plan regression checks.
- **Normalization audit:** live provider captures replayed through the real adapters and compared field by field.
- **TypeScript:** 27 project configurations.
- **Architecture check:** TypeScript-AST import analysis, package dependency rules, and cycle detection.
- **Load and concurrency:** a 1,000-job ingestion/webhook workload verifies event counts, delivery completion, and the configured concurrency ceiling; independent-process tests exercise sync and delivery lease exclusivity.
- **CI:** `pnpm check` followed by `pnpm security:audit`.

This layered approach verifies provider contracts, application semantics, and database behavior independently, then exercises them together through the CI quality gate.
