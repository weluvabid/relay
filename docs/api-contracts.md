# API contracts

Relay keeps REST and GraphQL contracts close to their runtime implementations.

## REST / OpenAPI

REST request and response contracts are defined with Zod in `apps/api/src/schemas.ts` and the route-local parameter schemas in `apps/api/src/webhook-routes.ts`. Fastify registers `@fastify/swagger` with the Zod type-provider transforms, so the OpenAPI document is derived from the same schemas used for runtime validation and response serialization.

The generated document is served at `GET /openapi.json`. It is intentionally public and contains API metadata and route contracts only; it does not expose application data or credentials.

When adding or changing a REST route, keep its request and response schemas attached to the Fastify route. Do not maintain a separate hand-written OpenAPI schema.

## GraphQL / TypeScript Codegen

The executable GraphQL SDL remains authored in `apps/api/src/graphql/schema.ts`. It is materialized as `apps/api/src/graphql/schema.graphql` for tooling, including GraphQL Code Generator. Resolver types are generated into `apps/api/src/graphql/generated.ts` and used to type the resolver map in `apps/api/src/graphql.ts`.

After changing the SDL, run:

```sh
pnpm api:contracts
```

CI checks that both generated artifacts are current with:

```sh
pnpm api:contracts:check
```

Do not edit `schema.graphql` or `generated.ts` directly. Update `schema.ts`, regenerate, and commit the generated artifacts with the source change.
