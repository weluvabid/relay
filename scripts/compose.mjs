import process from 'node:process';

import { runCompose } from './compose-utils.mjs';

try {
  const result = runCompose(process.argv.slice(2));

  if (result.error !== undefined) {
    throw result.error;
  }

  process.exitCode = result.status ?? 1;
} catch (error) {
  process.stderr.write(
    `Docker Compose command failed: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
}
