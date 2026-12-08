import assert from 'node:assert/strict';
import test from 'node:test';

import { buildSchema, parse, validate } from 'graphql';

import {
  createGraphQLCostValidationRule,
  estimateGraphQLQueryCost,
} from '../src/graphql/complexity.ts';

const schema = buildSchema(`
  type Query {
    jobs(limit: Int): [Job!]!
    boards(limit: Int): [Board!]!
    searchJobs(input: SearchInput): [Job!]!
    syncVerifiedBoards: [Job!]!
    root: Node
  }
  input SearchInput {
    query: String!
    limit: Int
  }
  type Job {
    title: String!
    locations: [String!]!
  }
  type Board { id: ID! }
  type Node {
    id: ID!
    child: Node
  }
`);

await test('GraphQL query cost accounts for list multipliers and aliases', () => {
  const document = parse(`
    query {
      first: jobs(limit: 100) { title locations }
      second: jobs(limit: 100) { title }
    }
  `);
  const cost = estimateGraphQLQueryCost(document);

  assert.ok(cost.complexity > 200);
  assert.equal(cost.depth, 2);
});

await test('GraphQL validation rejects alias-amplified expensive queries', () => {
  const document = parse(`
    query {
      a: jobs(limit: 100) { title locations }
      b: jobs(limit: 100) { title locations }
      c: jobs(limit: 100) { title locations }
      d: jobs(limit: 100) { title locations }
      e: jobs(limit: 100) { title locations }
      f: jobs(limit: 100) { title locations }
      g: jobs(limit: 100) { title locations }
      h: jobs(limit: 100) { title locations }
      i: jobs(limit: 100) { title locations }
      j: jobs(limit: 100) { title locations }
      k: jobs(limit: 100) { title locations }
    }
  `);
  const errors = validate(schema, document, [createGraphQLCostValidationRule()]);

  assert.ok(errors.some((error) => error.extensions.code === 'QUERY_TOO_COMPLEX'));
});

await test('GraphQL complexity accounts for nested search limits and bulk sync mutations', () => {
  const search = estimateGraphQLQueryCost(
    parse('query { searchJobs(input: { query: "engineer", limit: 100 }) { title } }'),
  );
  const bulkSync = estimateGraphQLQueryCost(
    parse('mutation { first: syncVerifiedBoards { title } second: syncVerifiedBoards { title } }'),
  );

  assert.equal(search.complexity, 101);
  assert.equal(bulkSync.complexity, 2_002);
});

await test('GraphQL validation rejects excessive nesting', () => {
  const nestedFields = `${'{ child '.repeat(13)}id${'}'.repeat(13)}`;
  const document = parse(`query { root ${nestedFields} }`);
  const errors = validate(schema, document, [createGraphQLCostValidationRule()]);

  assert.ok(errors.some((error) => error.extensions.code === 'QUERY_TOO_DEEP'));
});
