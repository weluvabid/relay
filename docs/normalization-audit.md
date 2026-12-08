# Provider normalization audit

The normalization audit compares provider source fields with the canonical `JobDraft` produced by Relay's real adapter implementation.

The live capture set in the frozen baseline contains seven providers: Ashby, Greenhouse, Lever, Pinpoint, Recruitee, SmartRecruiters, and Workable. Teamtailor uses customer credentials and a region configuration; Workday remains on hold for further work.

## Frozen audit result

The frozen seven-provider comparison covered **1,780 jobs** and **19,070 field checks**, with **zero normalization mismatches**. The reports recorded 1,306 missing-source-data findings and 12 provider-redacted Workable fields as separate source conditions.

This distinction makes the result actionable: adapter correctness is measured against values present in the captured payload, while upstream omissions and redactions remain visible as data-quality evidence.

## Capture live provider responses

Configure board IDs in `.env`:

```dotenv
RELAY_LIVE_ASHBY_BOARD_ID=
RELAY_LIVE_GREENHOUSE_BOARD_ID=
RELAY_LIVE_LEVER_BOARD_ID=
RELAY_LIVE_PINPOINT_BOARD_ID=
RELAY_LIVE_RECRUITEE_BOARD_ID=
RELAY_LIVE_SMARTRECRUITERS_BOARD_ID=
RELAY_LIVE_WORKABLE_BOARD_ID=
```

Recruitee may also require `RECRUITEE_CAREERS_SITE_TOKEN`.

Run all configured providers:

```sh
pnpm relay:audit-normalization
```

Run one provider:

```sh
pnpm relay:audit-normalization --provider greenhouse
```

The command writes reports under `artifacts/normalization-audit/`:

- `<provider>.raw.json`: captured JSON response bodies, request URLs, status codes, and relevant response headers.
- `<provider>.report.json`: per-job, per-field comparison results.
- `summary.json`: aggregate provider status and comparison counts.

Captures are git-ignored. Authorization headers are excluded from capture, and each response is bounded to 32 MiB.

## Deterministic replay

Replay a capture through the current adapter implementation:

```sh
pnpm relay:audit-normalization --replay-dir artifacts/normalization-audit
```

Replay processes saved responses in request order and uses the real adapter normalization path. It provides a repeatable input set for comparing normalization changes over time.

## Finding statuses

- `MISMATCH`: a recognized source value differs from the canonical adapter output.
- `MISSING_SOURCE_DATA`: the captured source record omits the mapped field.
- `SOURCE_RECORD_NOT_FOUND`: the normalized external ID has no matching raw source record.
- `SOURCE_REDACTED`: the provider marks the field as hidden.
- `NOT_CONFIGURED`: the provider has no configured board ID or replay capture.

`checkedFields` counts comparisons attempted, including successful comparisons. `sourceDataGaps` aggregates missing upstream fields separately from normalization mismatches.

The audit fails on normalization mismatches, unmatched source records, and execution errors. Missing source fields and provider-redacted values remain explicit report findings.

## Comparison rules

The audit uses field-specific comparisons:

- Text and identifiers use exact or presence comparisons.
- URLs are normalized before comparison.
- Dates compare instants, including Unix-millisecond source values and canonical ISO-8601 timestamps.
- Employment and workplace values use the same canonical mapping as the adapters.
- Country values resolve through the ISO country dataset.
- Compensation compares currency, range, and pay interval.
- Location display values account for adapter trimming and case normalization.

Canonical values come from recognized provider fields. Unknown source values remain represented as unknown or unspecified according to the domain contract.

## Test the audit implementation

```sh
pnpm test:normalization-audit
```

This runs deterministic tests for the audit parser, comparison rules, capture handling, and report generation.
