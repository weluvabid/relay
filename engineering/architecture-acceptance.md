# Relay architecture acceptance (internal)

This is an internal engineering acceptance artifact. It is not product documentation and is not part of the public user-facing documentation set.

## Purpose

Record the architectural invariants that must remain true as Relay evolves. The executable architecture check is `pnpm architecture:check`; this document explains the intent behind those checks and captures runtime guarantees that static dependency checks cannot establish.

## Dependency boundaries

- `@relay/domain` contains canonical domain contracts and has no workspace dependencies.
- `@relay/adapter-sdk` depends on domain contracts, not concrete adapters or applications.
- Provider adapters depend on the adapter SDK, shared adapter utilities, transport, and only the shared infrastructure they actually use.
- `@relay/adapter-catalog` composes provider adapters; provider adapters do not depend on the catalog.
- `@relay/ingestion` orchestrates adapters through interfaces and owns sync lifecycle, concurrency limits, and retry policy.
- `@relay/application` coordinates application use cases without becoming a lower-level dependency of ingestion or adapters.
- `@relay/persistence` implements application-facing storage contracts; domain and ingestion do not import Prisma.
- `@relay/delivery` owns webhook dispatch and depends on event contracts, not API or worker application code.
- API, CLI, and worker applications are composition roots. Lower-level packages must not import them.
- Workspace imports must be declared in the importing package manifest. The architecture check parses import/export declarations, dynamic imports, import types and CommonJS `require` calls with the TypeScript AST; it does not scan arbitrary string literals or comments. Workspace dependency cycles are prohibited.
- Company catalog identity, ATS source identity and operational board state are separate persistence concepts. Workday Relay IDs include tenant and site; provider-native site IDs remain adapter inputs.

## Runtime invariants

### Security

- Webhook destinations are HTTPS-only and cannot contain URL credentials.
- IP parsing and range classification use `ipaddr.js`; IPv4 must be canonical four-part decimal and IPv6 must be unscoped global unicast. Mapped IPv6 is rejected rather than reinterpreted.
- Every resolved address for a webhook destination must satisfy the public-address policy; mixed public/private answers are rejected.
- The request connects to a validated resolved address while preserving the original host for TLS and HTTP host semantics.
- Webhook redirects are not followed.
- Secrets are encrypted at rest and encryption keys are managed outside source control.

### Ingestion and concurrency

- Provider and global concurrency limits are bounded and validated as positive safe integers.
- Duplicate concurrent syncs for the same board and cancellation scope share one in-flight operation; a different cancellation scope is rejected deterministically.
- A worker-pool failure stops new scheduling, signals active mappers, drains active promises, and then propagates the first failure.
- The custom worker pool remains intentional: `p-limit` is only a limiter, and a replacement must match Relay's abort-active-and-drain semantics before adoption.
- `Retry-After` parsing is shared by HTTP transport and webhook delivery; numeric delta-seconds and HTTP-date forms are bounded by the owning retry policy.
- Pagination must advance and cursors must be validated before being trusted.
- Retry loops are bounded, cancellation-aware, and distinguish retryable provider failures from permanent contract failures.

### Canonical data

- Provider payloads are normalized into the domain contract before persistence.
- Unknown employment/workplace values remain explicit unknown/unspecified values rather than being guessed.
- Adapter normalization validates country codes against the `countries-list` ISO 3166-1 Alpha-2 dataset and omits unknown values; the domain schema canonicalizes Alpha-2 casing while remaining compatible with legacy lowercase records.
- Compensation intervals preserve materially different pay periods, including `BIWEEK` and `SEMIMONTH`.
- Date normalization accepts explicit-offset ISO timestamps and date-only values; timezone-naive datetimes are rejected.
- Location deduplication uses normalized structured identity, merges complementary metadata only when there is one unambiguous match, and never merges different workplace arrangements or differently named offices.
- Invalid optional metadata must not invalidate an otherwise usable job unless the field is required by the domain contract.

### Persistence and delivery

- Job identity is scoped by provider, board, and external identifier.
- Upserts preserve previously known optional scalar fields when a provider omits them; an empty locations array remains authoritative because it can represent a remote/no-location job.
- A replayed sync-page cursor must match its stored next cursor and content hash; conflicting payloads are rejected rather than silently treated as idempotent.
- Outbox creation and the state transition that makes an event publishable must be transactionally consistent.
- Outbox metadata must agree with the event payload; invalid or inconsistent events are dead-lettered individually so one poison event cannot block valid events in the same batch.
- Outbox dead-letter counts are exposed through worker queue-depth metrics.
- Delivery claims are leased, bounded, and recoverable after worker failure.
- Delivery retries are bounded and carry stable delivery IDs for receiver-side idempotency; delivery semantics remain at-least-once.
- Persistence failures must not be misreported as ordinary network delivery failures.

## Acceptance procedure

A release candidate is accepted only when all of the following hold:

1. `pnpm test:all` passes, including adapter and integration suites.
2. `pnpm typecheck`, `pnpm lint`, and `pnpm format:check` pass.
3. `pnpm architecture:check` passes.
4. Security regression tests cover malformed IPs, special-use ranges, mixed DNS answers, DNS failure, cancellation, and redirect handling.
5. Concurrency tests cover ordering, bounded parallelism, mapper failure, cancellation, draining, FIFO permit acquisition, and permit release.
6. All provider contract tests pass against deterministic fixtures.
7. Database integration tests cover idempotent ingestion, concurrent upserts, outbox atomicity, and delivery lease recovery.
8. Public documentation describes supported behaviour and known provider limitations accurately; internal architecture criteria remain in this file.

## Data provenance decision still open

The current job table stores normalized fields only. It does not retain raw provider payloads or a normalizer version. Historical jobs therefore cannot be re-normalized from an original source snapshot; they must be refreshed from the provider. Do not add indefinite raw-payload retention by default. Any future source-snapshot design must define retention, access controls, encryption, deletion behaviour, and storage limits first.

## Known capability boundary

Relay discovers boards, synchronizes jobs, and exposes PostgreSQL full-text/trigram search through REST, GraphQL and CLI. Search remains a separate application/store operation from offset-paginated job listing; see `engineering/search-design.md` for its query, ranking and cursor invariants.

### Source registry

- Canonical company domains are independent from ATS source keys. One company can have multiple ATS sources.
- Source URLs are normalized into a unique `(source_key, url)` relation so concurrent/replayed imports cannot lose observations.
- Discovery provenance is retained on the source catalog record. Verification observations are append-only; current board status remains a projection.
- Catalog verification confidence is independent of temporary operational availability.
- Bulk JSONL imports use bounded batches and bounded concurrency. Replaying a file is safe because source and URL upserts are idempotent.
