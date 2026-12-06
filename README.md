# Relay

A unified ATS integration and job intelligence engine.

Relay discovers public career boards, ingests job postings from ATS providers, normalizes
them into a canonical model, and exposes the resulting data through APIs and a CLI.

## Initial providers

Ashby, Greenhouse, Lever, Workday, SmartRecruiters, Workable, Recruitee, Teamtailor,
and Pinpoint.

## Repository layout

```text
apps/                 Runtime applications
packages/domain/      Canonical domain model
packages/             Shared application and infrastructure packages
adapters/             Provider integrations
docs/                 Architecture decisions and technical documentation
```

## Development

Requirements:

- Node.js 26.14.0
- pnpm 12.27.0

```sh
pnpm install
pnpm check
```

Install the repository Git hooks:

```sh
sh scripts/install-hooks.sh
```
