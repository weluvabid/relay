import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { initializeEnvironment } from '../src/init.ts';

async function withDirectory(run: (cwd: string) => Promise<void>): Promise<void> {
  const cwd = await mkdtemp(join(tmpdir(), 'relay-init-'));

  try {
    await run(cwd);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

const TEMPLATE = [
  'DATABASE_URL="postgresql://relay:relay@localhost:5433/relay?schema=public"',
  'WEBHOOK_SECRET_ENCRYPTION_KEY=',
  'WEBHOOK_SECRET_ENCRYPTION_KEY_ID=primary',
  'RELAY_SEARCH_CURSOR_SECRET=',
  '',
].join('\n');

await test('init creates a private .env with independently generated application secrets', async () => {
  await withDirectory(async (cwd) => {
    await writeFile(join(cwd, '.env.example'), TEMPLATE, 'utf8');

    const result = await initializeEnvironment({ cwd, yes: true });
    const contents = await readFile(join(cwd, '.env'), 'utf8');
    const metadata = await stat(join(cwd, '.env'));
    const webhookKey = contents.match(/^WEBHOOK_SECRET_ENCRYPTION_KEY=(.+)$/mu)?.[1];
    const cursorSecret = contents.match(/^RELAY_SEARCH_CURSOR_SECRET=(.+)$/mu)?.[1];

    assert.equal(result.status, 'created');
    assert.equal(metadata.mode & 0o777, 0o600);
    assert.equal(Buffer.from(webhookKey ?? '', 'base64').byteLength, 32);
    assert.match(cursorSecret ?? '', /^[a-f0-9]{64}$/u);
    assert.notEqual(webhookKey, cursorSecret);
    assert.match(contents, /DATABASE_URL=/u);
    assert.match(contents, /WEBHOOK_SECRET_ENCRYPTION_KEY_ID=primary/u);
  });
});

await test('init never overwrites an existing .env, including with --yes', async () => {
  await withDirectory(async (cwd) => {
    const original = 'DATABASE_URL=custom\nWEBHOOK_SECRET_ENCRYPTION_KEY=keep-me\n';

    await writeFile(join(cwd, '.env'), original, 'utf8');
    await writeFile(join(cwd, '.env.example'), TEMPLATE, 'utf8');

    const result = await initializeEnvironment({ cwd, yes: true });

    assert.equal(result.status, 'exists');
    assert.equal(await readFile(join(cwd, '.env'), 'utf8'), original);
  });
});

await test('init requires --yes when no interactive terminal is available', async () => {
  await withDirectory(async (cwd) => {
    await writeFile(join(cwd, '.env.example'), TEMPLATE, 'utf8');

    await assert.rejects(
      initializeEnvironment({ cwd, yes: false, interactive: false }),
      /requires an interactive terminal/u,
    );
  });
});

await test('init leaves the filesystem unchanged when setup is declined', async () => {
  await withDirectory(async (cwd) => {
    await writeFile(join(cwd, '.env.example'), TEMPLATE, 'utf8');

    const result = await initializeEnvironment({
      cwd,
      yes: false,
      interactive: true,
      confirm: async () => false,
    });

    assert.equal(result.status, 'cancelled');
    await assert.rejects(readFile(join(cwd, '.env')), { code: 'ENOENT' });
  });
});

await test('init rejects an invalid template without creating a partial .env', async () => {
  await withDirectory(async (cwd) => {
    await writeFile(join(cwd, '.env.example'), 'DATABASE_URL=local\n', 'utf8');

    await assert.rejects(
      initializeEnvironment({ cwd, yes: true }),
      /must contain exactly one WEBHOOK_SECRET_ENCRYPTION_KEY/u,
    );
    await assert.rejects(readFile(join(cwd, '.env')), { code: 'ENOENT' });
  });
});
