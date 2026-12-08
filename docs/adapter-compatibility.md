# Adapter compatibility

Relay contains nine provider adapters. Each adapter owns the provider's request format, pagination model, source-field interpretation, and conversion into the canonical `JobDraft` contract.

## Provider matrix

- **Ashby —** Public Job Postings API; complete board response. `includeCompensation=true` includes available compensation. `isRemote` covers both Remote and Hybrid; `workplaceType` distinguishes them.
- **Greenhouse —** Job Board API `/v1/boards/{token}/jobs`; complete board response. `content=true` includes job content. Offices and departments can be absent or null.
- **Lever —** Public Postings API `/v0/postings/{site}`; offset pagination with `skip` and `limit`. EU boards use `api.eu.lever.co`; global boards use `api.lever.co`.
- **Pinpoint —** Careers JSON `/postings.json`; complete public JSON feed. Visible compensation is normalized. `workplace_type` is the primary workplace signal.
- **Recruitee —** Careers Site API `/api/offers/`; complete board response. `RECRUITEE_CAREERS_SITE_TOKEN` is accepted by the adapter and should be configured ahead of the documented 10 February 2027 authentication change.
- **SmartRecruiters —** Posting API `/v1/companies/{company}/postings`; offset pagination. Listing records are enriched with detail requests at concurrency four.
- **Teamtailor —** Public API `/v1/jobs`; cursor pagination through `links.next`. `TEAMTAILOR_REGION` selects `eu`, `na`, or `au`; one region is configured per Relay process.
- **Workable —** Public widget `/api/v1/widget/accounts/{account}`; the observed widget response contains the published jobs array with `details=true`.
- **Workday —** Career-site CXS `/wday/cxs/{tenant}/{site}/jobs`; offset pages of 20 followed by bounded posting-detail requests. Relay IDs are tenant- and site-scoped. Further Workday work is currently on hold.

## Shared adapter contract

Every adapter declares its provider identity and capabilities, verifies a board, fetches job pages, and returns canonical `JobDraft` records.

The shared readiness suite checks all nine providers for:

- Exact provider coverage and capability declarations.
- Valid board verification behavior.
- A successful fetch and canonical job normalization.
- Provider and board identity consistency.
- Cursor progression consistent with the adapter's declared pagination capability.

Provider-specific fixture tests cover response parsing, optional fields, normalization, pagination, and upstream error mapping.

Run the suite:

```sh
pnpm test:adapters
```

## Provider-specific implementation notes

### Ashby

Ashby's `isRemote` signal includes both Remote and Hybrid roles. Relay uses the explicit workplace type when available, preserving the distinction in canonical locations.

### Lever

The adapter chooses the global or EU API host from the career-site URL. The host selection remains part of the board's source configuration.

### SmartRecruiters

The postings endpoint supplies listing records. Relay fetches detail records with a concurrency limit of four, balancing field completeness with bounded upstream load.

### Teamtailor

Set `TEAMTAILOR_API_TOKEN` and `TEAMTAILOR_REGION`. The adapter constrains pagination links to the configured API host and jobs endpoint.

### Recruitee

The adapter accepts `RECRUITEE_CAREERS_SITE_TOKEN` and maps authentication responses into the shared verification result. Configure the token as part of the provider credential set ahead of the documented February 2027 change.

### Workable

The adapter uses the public widget response shape observed from careers pages. Its fixture suite captures the response structure used by normalization.

### Workday

The CXS endpoint is the career site's browser-facing jobs interface. Relay preserves tenant casing for upstream requests, keeps the provider site identifier separately, and rewrites returned jobs to the tenant-scoped Relay board ID. Posting details are fetched with bounded concurrency. The adapter includes bounded facet partitioning and a versioned cursor for boards whose observed result count reaches the endpoint's 2,000-result query boundary. Workday implementation work remains on hold in the current delivery plan.

## Live adapter checks

The live smoke runner is opt-in and supports all nine adapters:

```sh
RELAY_LIVE=1 pnpm test:adapters:live
```

Configure `RELAY_LIVE_<PROVIDER>_BOARD_ID` for each board. Workday uses both `RELAY_LIVE_WORKDAY_CAREER_SITE_URL` and `RELAY_LIVE_WORKDAY_BOARD_ID`. Teamtailor uses its token and region. Recruitee uses its Careers Site token when the board requires it.

`RELAY_LIVE_MAX_PAGES` defaults to two and is bounded to 100. The runner reports page counts, observed jobs, duplicate external IDs, pagination completion, and classified provider outcomes.

## Normalization audit

The field-level normalization audit captures and replays seven configured providers: Ashby, Greenhouse, Lever, Pinpoint, Recruitee, SmartRecruiters, and Workable. It compares recognized source fields with the real adapter's canonical output.

See [Normalization audit](normalization-audit.md) for capture, replay, and report interpretation.

## Provider references

- [Ashby Job Postings API](https://developers.ashbyhq.com/docs/public-job-posting-api)
- [Greenhouse Job Board API](https://docs.greenhouse.io/job-board.html)
- [Lever Postings API](https://hire.lever.co/developer/documentation)
- [Pinpoint jobs JSON endpoint](https://developers.pinpointhq.com/docs/jobs-json-endpoint)
- [Recruitee Careers Site API](https://docs.recruitee.com/reference/offers) and [authentication](https://docs.recruitee.com/reference/authentication-1)
- [SmartRecruiters Posting API](https://developers.smartrecruiters.com/docs/endpoints)
- [Teamtailor API](https://docs.teamtailor.com/)
- [Workable careers-page API guidance](https://help.workable.com/hc/en-us/articles/115012771647-Using-the-Workable-API-to-create-a-careers-page)
- [Workday CXS pagination measurements](https://dev.to/adderleydata/the-workday-job-board-api-measured-20-a-page-a-2000-cap-and-an-offset-that-loops-24hb)
