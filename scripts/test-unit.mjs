import { readdir } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import process from 'node:process';

const rootDirectory = process.cwd();
const testRoots = ['packages', 'apps'];

async function collectTests() {
  const files = [];

  for (const root of testRoots) {
    const projects = await readdir(resolve(rootDirectory, root), {
      withFileTypes: true,
    });

    for (const project of projects) {
      if (!project.isDirectory() || (root === 'packages' && project.name === 'adapter-readiness')) {
        continue;
      }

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
        if (
          entry.isFile() &&
          entry.name.endsWith('.test.ts') &&
          !entry.name.endsWith('.integration.test.ts')
        ) {
          files.push(resolve(testDirectory, entry.name));
        }
      }
    }
  }

  return files.sort();
}

const testFiles = await collectTests();

if (testFiles.length === 0) {
  throw new Error('No unit test files were discovered.');
}

const watch = process.argv.slice(2).includes('--watch');
const args = [
  ...(process.env.RELAY_COVERAGE === '1' ? ['--experimental-test-coverage'] : []),
  '--test',
  ...(watch ? ['--watch'] : []),
  ...testFiles,
];
const result = spawnSync(process.execPath, args, {
  cwd: rootDirectory,
  stdio: 'inherit',
});

if (result.error !== undefined) {
  throw result.error;
}

process.exitCode = result.status ?? 1;
