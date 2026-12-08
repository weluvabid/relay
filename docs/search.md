# Job search

Relay provides relevance-ranked job search through PostgreSQL and exposes one shared contract through REST, GraphQL, and CLI.

## Search contract

Search is a separate operation from job listing:

- `listJobs` retains offset pagination for operational browsing.
- `searchJobsPage` applies relevance ranking and signed keyset pagination.

The search input supports:

- `query`: required non-blank text, normalized to NFC, whitespace-folded, and bounded to 256 UTF-8 bytes.
- `provider`: optional ATS provider.
- `boardId`: optional canonical board ID.
- `employmentTypes`: canonical employment type set.
- `countryCodes`: ISO 3166-1 Alpha-2 country-code set.
- `workplaceTypes`: canonical workplace type set.
- `publishedAfter` / `publishedBefore`: publication-time bounds.
- `limit`: defaults to 20; maximum 50.
- `cursor`: signed opaque continuation token.

Structured filters are applied before the page limit.

## PostgreSQL search design

The search index is maintained with the job record:

- A stored generated `tsvector` covers title, description, department, and team using the `simple` text-search configuration.
- Field weights prioritize title, then department/team, then description.
- A GIN index supports full-text candidate retrieval.
- Trigram GIN indexes support partial matching on job title and company name.
- Company name remains on the board record, keeping company identity normalized.
- A GIN `jsonb_path_ops` index supports structured location containment filters.
- B-tree indexes support selective provider, board, employment, and publication-time access paths.

PostgreSQL updates the generated search document when indexed job fields change. Search therefore follows the same persistence lifecycle as ingestion.

## Ranking

The ranking expression combines direct title evidence, weighted full-text rank, and bounded trigram similarity.

1. Exact title matches receive the strongest boost.
2. Title-prefix and title phrase matches follow.
3. Full-text title evidence is weighted above description, department, and team evidence.
4. Trigram similarity supports partial title and company-name matching.

The title and company signals remain separate so repeated terms in a long description cannot outweigh a direct title match. Structured filters are evaluated before pagination.

Results use deterministic ordering:

1. Relevance score descending.
2. Publication timestamp descending, with null values last.
3. Provider ascending.
4. Board ID ascending.
5. External job ID ascending.

## Signed keyset pagination

The cursor is a versioned HMAC-SHA256 envelope containing the last result's relevance score, publication timestamp, and canonical job identity.

The cursor fingerprint binds continuation to:

- Normalized query.
- Structured filters.
- Page size.

PostgreSQL applies a lexicographic continuation predicate over the same ordering used for the page. The query fetches one extra row to determine whether a next cursor exists.

The API requires `RELAY_SEARCH_CURSOR_SECRET` with at least 32 characters. API instances share the same secret so clients can continue a cursor across instances. Cursor validation checks its signature, version, expiry, size, and query/filter fingerprint.

Search pagination is eventually consistent while ingestion changes indexed jobs. A job updated between page requests can move in relevance order; clients can use canonical job identity for deduplication.

## Interfaces

- **REST:** `GET /v1/jobs/search`.
- **GraphQL:** `searchJobs(input)`.
- **CLI:** `relay jobs search <query>`.

All three call the same application-level `searchJobsPage` use case and use the same normalized filter and cursor semantics.

### CLI examples

```sh
pnpm relay jobs search "staff software engineer"
pnpm relay jobs search "data analyst" --country-code US
pnpm relay jobs search "product designer" --workplace-type REMOTE
pnpm relay jobs search "backend engineer" --employment-type FULL_TIME --limit 25
```

Filters can be repeated where the CLI contract accepts a set. JSON output uses the same `data` and `page` envelope as REST and GraphQL.

## Performance approach

Search keeps ranking and filtering in PostgreSQL, close to the indexed data. This avoids a second indexing pipeline and keeps job updates and search visibility within the same persistence lifecycle.

Index choices are workload-specific. The current schema uses full-text and trigram indexes for the implemented query paths, while avoiding duplicate indexes over existing board/job access paths. Representative query plans can be inspected with:

```sql
EXPLAIN (ANALYZE, BUFFERS)
SELECT ...;
```
