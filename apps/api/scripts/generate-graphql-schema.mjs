import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { typeDefs } from '../src/graphql/schema.ts';

const outputPath = fileURLToPath(new URL('../src/graphql/schema.graphql', import.meta.url));
const expected = `${typeDefs.trim()}\n`;
const checkOnly = process.argv.includes('--check');

if (checkOnly) {
  let current;

  try {
    current = await readFile(outputPath, 'utf8');
  } catch {
    current = undefined;
  }

  if (current !== expected) {
    process.stderr.write('GraphQL SDL is stale. Run `pnpm --filter @relay/api graphql:schema`.\n');
    process.exitCode = 1;
  }
} else {
  await writeFile(outputPath, expected, 'utf8');
}
