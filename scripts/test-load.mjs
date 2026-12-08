import { spawnSync } from 'node:child_process';
import process from 'node:process';

const result = spawnSync(process.execPath, ['scripts/test-integration.mjs'], {
  cwd: process.cwd(),
  env: { ...process.env, RELAY_LOAD_TEST: '1' },
  stdio: 'inherit',
});

if (result.error !== undefined) {
  throw result.error;
}

if (result.status !== 0) {
  throw new Error(`PostgreSQL load tests exited with status ${result.status ?? 'unknown'}.`);
}
