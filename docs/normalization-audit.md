# Provider normalization audit

The normalization audit captures one live page from each configured provider, preserves the raw JSON responses, runs those responses through the real Relay adapter, and compares source fields with the resulting canonical `JobDraft` values.

It covers Ashby, Greenhouse, Lever, Pinpoint, Recruitee, SmartRecruiters, and Workable. Teamtailor is excluded because it is credential-gated in the current validation workflow. Workday is excluded because it is on hold.

## Run a live capture and comparison

Configure the existing board ID variables in `.env`:

```dotenv
RELAY_LIVE_ASHBY_BOARD_ID=
RELAY_LIVE_GREENHOUSE_BOARD_ID=
RELAY_LIVE_LEVER_BOARD_ID=
RELAY_LIVE_PINPOINT_BOARD_ID=
RELAY_LIVE_RECRUITEE_BOARD_ID=
RELAY_LIVE_SMARTRECRUITERS_BOARD_ID=
RELAY_LIVE_WORKABLE_BOARD_ID=
```

Recruitee may additionally use `RECRUITEE_CAREERS_SITE_TOKEN` when the board requires it.

Run all configured providers:

```bash
pnpm relay:audit-normalization
```

Run one provider:

```bash
pnpm relay:audit-normalization --provider greenhouse
```

The command writes the following files under `artifacts/normalization-audit/`:

- `<provider>.raw.json` — exact JSON response bodies, request URLs, status codes, and relevant response headers. Authorization headers are never captured.
- `<provider>.report.json` — per-job, per-field comparison findings.
- `summary.json` — aggregate provider status and counts.

The raw captures are git-ignored because they are generated upstream payloads.

## Replay without network access

After a live capture, replay it through the current adapter implementation:

```bash
pnpm relay:audit-normalization --replay-dir artifacts/normalization-audit
```

Replay uses the saved responses in request order. It does not call provider endpoints. This makes normalization changes reproducible against the same provider data.

## Finding statuses

- `MISMATCH` — the raw response contains a recognized source value, but the canonical job differs or drops it.
- `MISSING_SOURCE_DATA` — the captured source record does not contain the mapped field; the audit does not invent a value.
- `SOURCE_RECORD_NOT_FOUND` — the normalized external ID could not be matched to a raw source record.
- Provider `NOT_CONFIGURED` — no board ID or replay capture was supplied.

The audit deliberately does not infer employment type or geography from vague free text. Any such extraction must be separately specified and regression-tested before it becomes canonical data. Location-name comparisons ignore surrounding whitespace and case differences because the adapter trims the provider's display value before storing it; substantive name differences remain mismatches. Date comparisons compare instants rather than serialized representations, including Unix-millisecond numbers against canonical ISO-8601 strings.

## Tests

```bash
pnpm test:normalization-audit
```

## Interpreting findings

- `MISMATCH` means the provider supplied a value and the adapter's canonical output differs.
- `MISSING_SOURCE_DATA` means the captured provider response did not supply the field. It is not evidence that the adapter dropped a value.
- `SOURCE_REDACTED` means the provider marked a field as hidden; the audit does not expect the adapter to expose it.
- `checkedFields` counts all comparisons attempted, including comparisons that passed. It is not the number of findings.

Greenhouse's public board response supplies a job-level `location.name`, but not structured country, city, region, or employment metadata. Its `offices` entries are hierarchical office associations and may include free-text office locations; the adapter preserves the job-level display value and uses office values only when that value is absent, rather than treating every associated office as a separate candidate location. Workable location records may omit a display name; the adapter preserves structured geography and respects the provider's `hidden` flag by omitting hidden city and region values.

### Interpreting missing source data

`MISSING_SOURCE_DATA` findings identify optional values absent from the upstream payload. They remain visible in each provider report and in the aggregate `sourceDataGaps` count, but they do not fail the normalization audit. The audit exits unsuccessfully for actual normalization mismatches, source records that cannot be matched, or execution errors. This keeps upstream omissions distinct from data that Relay received but failed to preserve.
