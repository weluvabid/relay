# Job search design (internal proposal)

## Current capability

Relay implements provider/board filtering, PostgreSQL full-text and trigram search, structured filters, and signed keyset pagination through REST, GraphQL and CLI. `listJobs` retains offset pagination; `searchJobsPage` is a separate relevance-ranked operation.

## Goals

- Search normalized jobs across all providers with deterministic ranking.
- Support title, description, department, team, and company-name queries.
- Support structured filters without turning search into an ATS-specific query language.
- Preserve existing list APIs; search is a distinct operation with its own contract.
- Keep indexing synchronous with job writes through PostgreSQL-maintained indexes.

## Proposed query contract

`JobSearchInput`:

- `query`: required non-blank text, bounded to 256 UTF-8 bytes after normalization.
- `provider`: optional provider filter.
- `boardId`: optional board filter.
- `employmentTypes`: optional set of canonical employment types.
- `countryCodes`: optional ISO Alpha-2 set.
- `workplaceTypes`: optional set of canonical workplace types.
- `publishedAfter` / `publishedBefore`: optional ISO timestamps.
- `limit`: default 20, maximum 50.
- `cursor`: opaque keyset cursor; no arbitrary offset parameter in the search API.

The first release should not promise geospatial radius search, synonym expansion, semantic/vector search, or fuzzy matching over full descriptions.

## PostgreSQL indexing

1. Add the `pg_trgm` extension through a dedicated migration.
2. Add a stored generated `tsvector` column for title, description, department, and team, using an explicit `simple` text-search configuration. Weight title highest, department/team next, and description lowest.
3. Add a GIN index on the generated search document.
4. Add trigram GIN indexes on `jobs.title` and `boards.company_name` for partial title/company matching.
5. Keep company name in the board relation rather than duplicating it into every job row. Join boards for company filtering/ranking; index the board field independently.
6. Location filtering should initially use the canonical JSON location values with bounded predicates. If query plans show this becoming a bottleneck, introduce a normalized `job_locations` relation rather than prematurely duplicating the current JSON model.
7. Use B-tree indexes for selective structured filters: `boards.company_name`, `boards.source`, `jobs.employment_type`, and `jobs.published_at`. The existing `boards(status, updated_at DESC)` index already supports board-status filtering; the existing board primary key and `jobs(provider, board_id, published_at DESC)` index cover provider/board access paths. Do not add duplicate indexes for those paths.
8. Add a GIN `jsonb_path_ops` index on `jobs.locations` for bounded JSONB containment predicates. There is no job-status column in the current model; do not invent a status filter or index until that domain field exists.
9. Add trigram GIN indexes only to `jobs.title` and non-null `boards.company_name`. Keep the ordinary company-name B-tree for exact matching and ordering; retain the existing title B-tree until query-plan evidence shows it is redundant.

The search document is updated automatically when the indexed job columns change. No application-side indexing queue is required for the first implementation. Treat indexes as workload-specific: validate representative plans with `EXPLAIN (ANALYZE, BUFFERS)` and avoid speculative composite indexes that increase ingestion write amplification.

## Implementation progress

### PostgreSQL search foundation and persistence query

The PostgreSQL index migration and persistence search operation are implemented. REST, GraphQL, and CLI now expose the same search filter and cursor-page contract.

- `searchJobs` is a separate application/store operation; `listJobs` retains its existing offset-pagination contract.
- Search input is normalized to NFC, whitespace is collapsed, and query size is bounded to 256 UTF-8 bytes.
- The persistence query uses `websearch_to_tsquery('simple', ...)`, the weighted generated search document, and trigram matching restricted to title and company name.
- Ranking boosts exact and prefix title matches, then combines weighted full-text rank with title/company similarity.
- Structured provider, board, employment type, country, workplace type, and publication-time filters are applied before the result limit.
- Country and workplace filters use JSONB containment predicates so the locations GIN index remains eligible.
- Trigram similarity threshold is set transaction-locally for each search, avoiding pooled-connection configuration leakage.
- Results use deterministic tie-breakers after relevance: publication time descending with nulls last, then provider, board, and external job identity ascending.

The persistence layer now exposes a separate `searchJobsPage` operation with signed keyset continuation. The legacy `searchJobs` first-page method remains available, and `listJobs` retains its offset-pagination contract. REST `GET /v1/jobs/search` is now exposed with the dedicated cursor response contract. GraphQL `searchJobs(input)` exposes the same normalized filter and signed cursor-page contract; do not expose offset pagination as a substitute for that contract.

### Signed keyset pagination

- Added a versioned HMAC-SHA256 cursor carrying the relevance score, publication timestamp, and canonical job identity.
- Cursor fingerprints bind the normalized query, structured filters, and page size.
- PostgreSQL applies a lexicographic continuation predicate over the exact relevance ordering; it fetches one extra row to determine whether a next cursor exists.
- The API requires an independently generated `RELAY_SEARCH_CURSOR_SECRET` (at least 32 characters). Configure the same secret across API instances to keep cursors portable.
- Cursor pagination is eventually consistent across concurrent ingestion, as described below.

### CLI search

- Added `jobs search <query>` with repeatable `--employment-type`, `--country-code`, and `--workplace-type` filters, plus provider, board, publication-time, limit, and cursor options.
- The CLI calls the application `searchJobsPage` use case directly; it does not duplicate search SQL or implement a second pagination format.
- JSON output mirrors the REST/GraphQL page envelope (`data` and `page`); human output prints the result table and next cursor for continuation.
- The CLI uses `RELAY_SEARCH_CURSOR_SECRET` through the PostgreSQL store. Configure the same secret used by API instances when continuing a cursor across CLI/API clients.

## Query and ranking

- Parse user input with `websearch_to_tsquery('simple', query)` so quoted phrases and OR syntax work without exposing raw `tsquery` syntax.
- Compute full-text rank over the weighted document.
- Compute title trigram similarity and company-name trigram similarity separately.
- Combine scores with explicit weights; exact title and title-prefix matches must outrank description-only matches.
- Apply structured filters before pagination.
- Use deterministic tie-breakers: score descending, `published_at` descending with nulls last, then `(provider, board_id, external_id)` ascending.
- Keep fuzzy matching bounded to title and company fields; do not use a global trigram scan over descriptions.

Weights must be calibrated against a fixture corpus before release. Do not hard-code claims of relevance quality without ranking tests.

## Pagination and consistency

Use keyset pagination over the deterministic sort tuple. The cursor must include the query fingerprint, normalized filters, last rank, publication timestamp, and canonical job identity, and must be signed or authenticated so clients cannot alter its contents.

A search cursor is valid only for the exact normalized query/filter fingerprint. Reject mismatched cursors. Cap cursor size and query size. Search results are eventually consistent across concurrent ingestion; a row updated between pages can move in ranking. The initial contract should document this and rely on stable tie-breakers plus client-side ID deduplication rather than holding long-lived database snapshots.

## API placement

- Add a dedicated `searchJobs` application use case and persistence query contract.
- Expose `GET /v1/jobs/search` with the same authentication and response conventions as existing REST routes.
- Expose a GraphQL `searchJobs(input: JobSearchInput!)` field returning a page and opaque cursor.
- Add `relay jobs search` to the CLI after REST/GraphQL semantics are stable. **Implemented:** the CLI now uses the same application-level `searchJobsPage` contract and signed cursor semantics.
- Do not overload `listJobs`; its existing provider/board filters and offset pagination remain backward compatible.

## Acceptance tests

- Exact title, title prefix, phrase, OR query, description-only, department/team, and company-name matches.
- Ranking order and deterministic tie-breaking.
- Filter combinations, empty result sets, and malformed/oversized query rejection.
- Cursor tampering, query mismatch, expired/oversized cursor, and repeated cursor handling.
- Concurrent updates between pages and duplicate-result behaviour.
- `EXPLAIN (ANALYZE, BUFFERS)` on representative data volumes; verify GIN/trigram index use and bounded query latency.
- Ingestion updates correctly refresh the generated search document without a separate indexing worker.

## Explicitly deferred

Semantic/vector search, geospatial distance search, synonyms, typo correction outside title/company, saved searches, alerts, and external search services. Revisit only with evidence that PostgreSQL FTS plus trigram matching is insufficient.
