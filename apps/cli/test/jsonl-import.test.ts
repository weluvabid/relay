import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { CliError, readJsonLinesFile, writeJsonLinesFile } from '../src/helpers.ts';

await test('JSONL candidate reader streams non-empty records with source line numbers', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'relay-jsonl-'));
  const path = join(directory, 'candidates.jsonl');

  try {
    await writeFile(path, '{"provider":"ashby"}\n\n{"provider":"lever"}\n');
    const records = [];

    for await (const item of readJsonLinesFile(path)) {
      records.push(item);
    }

    assert.deepEqual(records, [
      { value: { provider: 'ashby' }, line: 1 },
      { value: { provider: 'lever' }, line: 3 },
    ]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

await test('JSONL candidate reader reports malformed input with its line number', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'relay-jsonl-'));
  const path = join(directory, 'invalid.jsonl');

  try {
    await writeFile(path, '{"provider":"ashby"}\nnot-json\n');
    await assert.rejects(
      async () => {
        for await (const _item of readJsonLinesFile(path)) {
          // Consume the stream to surface parse errors.
        }
      },
      (error: unknown) =>
        error instanceof CliError && error.code === 'INVALID_JSON' && /:2:/u.test(error.message),
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

await test('JSONL export writes an atomic file and returns a reproducible checksum', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'relay-jsonl-export-'));
  const path = join(directory, 'sources.jsonl');

  try {
    const records = (async function* () {
      yield { schemaVersion: 1, sourceKey: 'ashby:acme' };
      yield { schemaVersion: 1, sourceKey: 'lever:globex' };
    })();
    const result = await writeJsonLinesFile(path, records);
    const contents = await readFile(path, 'utf8');

    assert.equal(result.recordCount, 2);
    assert.equal(result.sha256.length, 64);
    assert.equal(
      contents,
      '{"schemaVersion":1,"sourceKey":"ashby:acme"}\n{"schemaVersion":1,"sourceKey":"lever:globex"}\n',
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
