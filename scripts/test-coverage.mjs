import { spawnSync } from 'node:child_process';
import process from 'node:process';

const result = spawnSync('pnpm', ['test:all'], {
  cwd: process.cwd(),
  env: { ...process.env, RELAY_COVERAGE: '1' },
  stdio: 'inherit',
});

if (result.error !== undefined) {
  throw result.error;
}

process.exitCode = result.status ?? 1;
