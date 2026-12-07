import { readdir } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import process from 'node:process';

const rootDirectory = process.cwd();
const testRoots = ['adapters', 'packages/adapter-readiness'];
const testFiles = [];

for (const root of testRoots) {
  let projects;

  try {
    projects = await readdir(resolve(rootDirectory, root), { withFileTypes: true });
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      continue;
    }

    throw error;
  }

  const directories =
    root === 'packages/adapter-readiness'
      ? [{ name: '.', isDirectory: () => true }]
      : projects.filter((entry) => entry.isDirectory());

  for (const project of directories) {
    const testDirectory = resolve(rootDirectory, root, project.name, 'test');
    let entries;

    try {
      entries = await readdir(testDirectory, { withFileTypes: true });
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
        continue;
      }

      throw error;
    }

    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith('.test.ts')) {
        testFiles.push(resolve(testDirectory, entry.name));
      }
    }
  }
}

if (testFiles.length === 0) {
  throw new Error('No adapter test files were discovered.');
}

const args = [
  ...(process.env.RELAY_COVERAGE === '1' ? ['--experimental-test-coverage'] : []),
  '--test',
  ...testFiles.sort(),
];
const result = spawnSync(process.execPath, args, {
  cwd: rootDirectory,
  stdio: 'inherit',
});

if (result.error !== undefined) {
  throw result.error;
}

process.exitCode = result.status ?? 1;
