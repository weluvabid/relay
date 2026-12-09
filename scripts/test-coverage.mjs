import { readdir } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import process from 'node:process';

const rootDirectory = process.cwd();

process.env.RELAY_COVERAGE = '1';

if (typeof process.loadEnvFile === 'function') {
  try {
    process.loadEnvFile('.env');
  } catch (error) {
    if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) {
      throw error;
    }
  }
}

function run(command, args, env = process.env) {
  const result = spawnSync(command, args, {
    cwd: rootDirectory,
    env,
    stdio: 'inherit',
  });

  if (result.error !== undefined) {
    throw result.error;
  }

  if (result.status !== 0) {
    throw new Error(
      `${command} ${args.join(' ')} exited with status ${result.status ?? 'unknown'}.`,
    );
  }
}

async function collectTests() {
  const roots = ['packages', 'apps', 'adapters'];
  const files = [];

  for (const root of roots) {
    let projects;

    try {
      projects = await readdir(resolve(rootDirectory, root), { withFileTypes: true });
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
        continue;
      }

      throw error;
    }

    for (const project of projects) {
      if (!project.isDirectory()) {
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
        if (entry.isFile() && entry.name.endsWith('.test.ts')) {
          files.push(resolve(testDirectory, entry.name));
        }
      }
    }
  }

  return files.sort();
}

function resolveTestDatabaseEnvironment() {
  const applicationUrlValue =
    process.env.DIRECT_URL ??
    process.env.DATABASE_URL ??
    'postgresql://relay:relay@localhost:5433/relay?schema=public';
  const applicationUrl = new URL(applicationUrlValue);
  const testUrl = new URL(process.env.RELAY_TEST_DATABASE_URL ?? applicationUrl.toString());

  if (process.env.RELAY_TEST_DATABASE_URL === undefined) {
    testUrl.pathname = `/${process.env.RELAY_TEST_DATABASE_NAME ?? 'relay_test'}`;
  }

  const databaseUrl = testUrl.toString();

  return {
    ...process.env,
    RELAY_TEST_DATABASE_URL: databaseUrl,
    DATABASE_URL: databaseUrl,
    DIRECT_URL: databaseUrl,
  };
}

async function main() {
  const testEnvironment = resolveTestDatabaseEnvironment();

  process.stdout.write('Preparing the isolated PostgreSQL integration database...\n');
  run(process.execPath, ['scripts/test-integration.mjs'], {
    ...process.env,
    RELAY_INTEGRATION_SETUP_ONLY: '1',
    RELAY_TEST_DATABASE_URL: testEnvironment.RELAY_TEST_DATABASE_URL,
  });

  const testFiles = await collectTests();

  if (testFiles.length === 0) {
    throw new Error('No test files were discovered.');
  }

  process.stdout.write(`Running ${testFiles.length} test file(s) in one coverage session...\n`);
  run(
    process.execPath,
    [
      '--experimental-test-coverage',
      '--test-coverage-include-all',
      '--test-coverage-include=packages/**/src/**',
      '--test-coverage-include=apps/**/src/**',
      '--test-coverage-include=adapters/**/src/**',
      '--test-coverage-exclude=**/generated/**',
      '--test-coverage-exclude=**/generated.ts',
      '--test-coverage-exclude=**/*.d.ts',
      '--test-coverage-lines=75',
      '--test-coverage-branches=80',
      '--test-coverage-functions=85',
      '--test-concurrency=1',
      '--test',
      ...testFiles,
    ],
    testEnvironment,
  );
}

try {
  await main();
} catch (error) {
  process.stderr.write(
    `Coverage run failed: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
}
