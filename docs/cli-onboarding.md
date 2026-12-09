# CLI onboarding

Relay's interactive CLI is a guided layer over the existing application services. It does not introduce a second board registry, verification engine, or ingestion pipeline.

## First run

```sh
pnpm relay init
pnpm stack:up
pnpm relay
```

`relay init` creates `.env` and generated secrets. `stack:up` starts PostgreSQL, applies migrations, and starts the API and worker. The interactive CLI checks database connectivity before showing the workspace. If PostgreSQL is unavailable, it points to `pnpm stack:up`.

## Workspace menu

- **Connect job boards**: prepare the internal company directory, choose companies or paste supported ATS board URLs, preview candidates, import, verify, and optionally synchronize the verified boards selected in that session.
- **Sync verified boards**: invoke the existing verified-board synchronization workflow.
- **Search jobs**: invoke the existing PostgreSQL-backed job search.
- **Inspect connected boards**: show the current board registry.

The menu is shown by `pnpm relay` only in an interactive terminal. Non-interactive invocations retain the normal command-line help and command behavior.

## Company aliases

The company directory is derived from the retained provider catalog artifacts. Company names are normalized with Unicode NFKC, case folding, punctuation normalization, and whitespace collapse. The resolver recognizes three alias forms per catalog candidate:

- The catalog company name.
- The provider-native board ID.
- The explicit `provider:board-id` identifier.

The directory groups named candidates only by exact normalized company name. Candidates without a company name remain provider-scoped by `(provider, boardId)`. It does not infer corporate identity from domains, perform fuzzy matching, merge company records, or rewrite provider board identifiers. If a board alias maps to more than one company group, Relay treats it as ambiguous and does not guess.

## Catalog refresh and offline behavior

Relay reuses the existing sourcing engine and its metadata revalidation policy. It checks all active sourcing providers sequentially because each provider update writes the same local catalog manifest. It asks once before downloading changed or missing source artifacts. If the user declines, Relay uses only artifacts already retained for the selected upstream revision; providers that require a new download are skipped for that run. If upstream metadata cannot be reached, it may use a retained artifact whose manifest includes a valid revision, artifact path, and SHA-256; the CLI marks that provider as stale. It never labels that fallback as freshly checked.

The raw ATS scraper repository, CSV files, and source manifests are not presented as user-facing product concepts.

## Add companies directly

```sh
pnpm relay add stripe linear
pnpm relay add https://boards.greenhouse.io/acme
pnpm relay add --file companies.txt
```

The text file accepts one company name, board alias, or supported ATS career-board URL per line. Empty lines and `#` comments are ignored. The file is limited to 1 MiB. URL inputs must be recognized HTTPS ATS career-board URLs; general company homepages and arbitrary careers pages are not treated as supported board URLs.

Use `--yes` for non-interactive use. It approves required catalog downloads and candidate imports, but it does not automatically synchronize jobs.

## Import and verification semantics

- Candidates are deduplicated by `(provider, boardId)` and imported in batches of 500 through `BoardApplicationService.importCandidates()`.
- Verification runs through the existing board verification service with bounded concurrency.
- Only unchecked candidate records are automatically verified; existing verified, previously checked, inactive, and quarantined records are preserved.
- A failed verification does not make the board eligible for synchronization.
- Only boards verified in the resulting records are offered for immediate synchronization.
- Each successful import/verification remains persisted if a later board fails or the user cancels.
- Repeating the same operation is idempotent through the existing board registry upsert path.

## Advanced commands

All existing commands remain available for scripting and operator workflows, including `boards discover`, `boards import`, `boards verify-candidates`, `sourcing`, `sync board`, `sync verified`, and `jobs search`. Run `pnpm relay --help` for the complete command reference.
