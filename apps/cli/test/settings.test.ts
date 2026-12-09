import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { DEFAULT_RELAY_SETTINGS, RelaySettingsStore } from '../src/settings.ts';
import type { RelaySettings } from '../src/settings.ts';

await test('settings use safe defaults when no settings file exists', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'relay-settings-'));

  try {
    const store = await RelaySettingsStore.load(join(directory, 'settings.json'));

    assert.deepEqual(store.current, DEFAULT_RELAY_SETTINGS);
    assert.equal(store.current.sync.maxConcurrentBoards, 16);
    assert.equal(store.current.sync.maxConcurrentPerProvider, 4);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

await test('settings persist atomically and are loaded on the next invocation', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'relay-settings-'));
  const path = join(directory, 'config', 'settings.json');

  try {
    const store = await RelaySettingsStore.load(path);
    const updated = {
      ...store.current,
      sync: { maxConcurrentBoards: 24, maxConcurrentPerProvider: 6 },
      automation: { catalogRefresh: 'automatic' as const },
    };

    await store.update(updated);

    const reloaded = await RelaySettingsStore.load(path);
    const persisted = await readFile(path, 'utf8');
    const fileStats = await stat(path);

    assert.deepEqual(reloaded.current, updated);
    const persistedSettings = JSON.parse(persisted) as RelaySettings;

    assert.equal(persistedSettings.sync.maxConcurrentBoards, 24);
    assert.equal(fileStats.mode & 0o777, 0o600);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

await test('settings reject invalid concurrency instead of silently falling back', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'relay-settings-'));
  const path = join(directory, 'settings.json');

  try {
    const store = await RelaySettingsStore.load(path);

    await assert.rejects(
      store.update({
        ...store.current,
        sync: { maxConcurrentBoards: 100, maxConcurrentPerProvider: 2 },
      }),
      /maxConcurrentBoards/u,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

await test('settings report malformed persisted JSON with its file path', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'relay-settings-'));
  const path = join(directory, 'settings.json');

  try {
    await writeFile(path, '{broken', 'utf8');

    await assert.rejects(
      RelaySettingsStore.load(path),
      (error: unknown) => error instanceof Error && error.message.includes(path),
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
