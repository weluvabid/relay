import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const entrypointPath = fileURLToPath(new URL('./container-entrypoint.sh', import.meta.url));

function invokeEntrypoint({ processName, args = [] } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'relay-container-entrypoint-'));
  const outputPath = join(directory, 'invocation');
  const pnpmPath = join(directory, 'pnpm');

  try {
    writeFileSync(pnpmPath, '#!/bin/sh\nprintf \'%s\n\' "$@" > "$RELAY_TEST_OUTPUT"\n');
    chmodSync(pnpmPath, 0o755);

    const env = {
      ...process.env,
      PATH: `${directory}:${process.env.PATH ?? ''}`,
      RELAY_TEST_OUTPUT: outputPath,
    };

    delete env.RELAY_PROCESS;

    if (processName !== undefined) {
      env.RELAY_PROCESS = processName;
    }

    const result = spawnSync('sh', [entrypointPath, ...args], {
      encoding: 'utf8',
      env,
    });

    return {
      status: result.status,
      stderr: result.stderr,
      invocation: existsSync(outputPath)
        ? readFileSync(outputPath, 'utf8').trimEnd().split('\n')
        : [],
    };
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
}

test('defaults to the API process', () => {
  const result = invokeEntrypoint();

  assert.equal(result.status, 0);
  assert.deepEqual(result.invocation, ['start:api']);
});

test('selects the worker process from the build-time environment', () => {
  const result = invokeEntrypoint({ processName: 'worker' });

  assert.equal(result.status, 0);
  assert.deepEqual(result.invocation, ['start:worker']);
});

test('explicit container commands override the default process', () => {
  const result = invokeEntrypoint({
    args: ['pnpm', 'db:migrate:deploy'],
    processName: 'api',
  });

  assert.equal(result.status, 0);
  assert.deepEqual(result.invocation, ['db:migrate:deploy']);
});

test('rejects an unsupported process selection', () => {
  const result = invokeEntrypoint({ processName: 'unknown' });

  assert.equal(result.status, 64);
  assert.match(result.stderr, /Unsupported RELAY_PROCESS: unknown/);
});
