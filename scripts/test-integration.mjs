import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import process from 'node:process';

import { resolveComposeCommand, runCompose } from './compose-utils.mjs';

const rootDirectory = process.cwd();

if (existsSync('.env') && typeof process.loadEnvFile === 'function') {
  process.loadEnvFile('.env');
}

const defaultTestDatabaseName = process.env.RELAY_TEST_DATABASE_NAME ?? 'relay_test';

function parseDatabaseUrl(value, label) {
  let url;

  try {
    url = new URL(value);
  } catch (cause) {
    throw new Error(`${label} must be a valid PostgreSQL connection URL.`, { cause });
  }

  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    throw new Error(`${label} must use the postgres:// or postgresql:// protocol.`);
  }

  const databaseName = decodeURIComponent(url.pathname.replace(/^\/+/, ''));

  if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(databaseName)) {
    throw new Error(`${label} must identify a database using letters, digits and underscores.`);
  }

  return { url, databaseName };
}

function databaseIdentity(url) {
  const defaultPort = url.protocol === 'postgres:' || url.protocol === 'postgresql:' ? '5432' : '';
  const hostname = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(url.hostname)
    ? 'loopback'
    : url.hostname.toLowerCase();

  return [
    hostname,
    url.port || defaultPort,
    decodeURIComponent(url.pathname.replace(/^\/+/, '')),
  ].join(':');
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

function runComposeChecked(args, options = {}) {
  const result = runCompose(args, options);

  if (result.error !== undefined) {
    throw result.error;
  }

  if (result.status !== 0) {
    throw new Error(
      `docker compose ${args.join(' ')} exited with status ${result.status ?? 'unknown'}.`,
    );
  }

  return result;
}

function databaseExists(compose, databaseName, user) {
  const result = runCompose(
    [
      'exec',
      '-T',
      'postgres',
      'psql',
      '-X',
      '-h',
      '127.0.0.1',
      '-v',
      'ON_ERROR_STOP=1',
      '-v',
      `database_name=${databaseName}`,
      '-U',
      user,
      '-d',
      'postgres',
      '-tA',
    ],
    {
      compose,
      cwd: rootDirectory,
      encoding: 'utf8',
      input: "SELECT 1 FROM pg_database WHERE datname = :'database_name';\n",
    },
  );

  if (result.error !== undefined) {
    throw result.error;
  }

  if (result.status !== 0) {
    throw new Error(`Unable to inspect PostgreSQL databases: ${result.stderr || 'psql failed'}`);
  }

  return result.stdout.trim() === '1';
}

async function waitForPostgres(compose, user) {
  const attempts = 60;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const result = runCompose(
      ['exec', '-T', 'postgres', 'pg_isready', '-h', '127.0.0.1', '-U', user, '-d', 'postgres'],
      { compose, cwd: rootDirectory, stdio: 'ignore' },
    );

    if (result.error === undefined && result.status === 0) {
      return;
    }

    await delay(1_000);
  }

  throw new Error(`PostgreSQL did not become ready within ${attempts} seconds.`);
}

async function ensureLocalTestDatabase(compose, databaseName, user) {
  if (databaseExists(compose, databaseName, user)) {
    process.stdout.write(`Test database "${databaseName}" already exists.\n`);

    return;
  }

  const create = runCompose(
    [
      'exec',
      '-T',
      'postgres',
      'psql',
      '-X',
      '-h',
      '127.0.0.1',
      '-v',
      'ON_ERROR_STOP=1',
      '-v',
      `database_name=${databaseName}`,
      '-v',
      `owner_name=${user}`,
      '-U',
      user,
      '-d',
      'postgres',
    ],
    {
      compose,
      cwd: rootDirectory,
      input: 'CREATE DATABASE :"database_name" OWNER :"owner_name";\n',
    },
  );

  if (create.error !== undefined) {
    throw create.error;
  }

  if (create.status !== 0 && !databaseExists(compose, databaseName, user)) {
    throw new Error(`Unable to create PostgreSQL test database "${databaseName}".`);
  }
}

async function collectIntegrationTests() {
  const files = [];

  for (const root of ['packages', 'adapters', 'apps']) {
    const projects = await readdir(`${rootDirectory}/${root}`, { withFileTypes: true });

    for (const project of projects) {
      if (!project.isDirectory()) {
        continue;
      }

      const testDirectory = `${rootDirectory}/${root}/${project.name}/test`;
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
        if (entry.isFile() && entry.name.endsWith('.integration.test.ts')) {
          files.push(`${root}/${project.name}/test/${entry.name}`);
        }
      }
    }
  }

  return files.sort();
}

async function main() {
  const applicationUrlValue =
    process.env.DIRECT_URL ??
    process.env.DATABASE_URL ??
    'postgresql://relay:relay@localhost:5433/relay?schema=public';
  const application = parseDatabaseUrl(applicationUrlValue, 'DIRECT_URL or DATABASE_URL');

  const testUrlValue =
    process.env.RELAY_TEST_DATABASE_URL ??
    (() => {
      const url = new URL(application.url);

      url.pathname = `/${defaultTestDatabaseName}`;

      return url.toString();
    })();
  const testDatabase = parseDatabaseUrl(testUrlValue, 'RELAY_TEST_DATABASE_URL');

  const protectedDatabases = new Map([
    ['application database', application.url],
    ...(process.env.DATABASE_URL === undefined
      ? []
      : [['DATABASE_URL', parseDatabaseUrl(process.env.DATABASE_URL, 'DATABASE_URL').url]]),
    ...(process.env.DIRECT_URL === undefined
      ? []
      : [['DIRECT_URL', parseDatabaseUrl(process.env.DIRECT_URL, 'DIRECT_URL').url]]),
  ]);

  for (const [name, url] of protectedDatabases) {
    if (databaseIdentity(url) === databaseIdentity(testDatabase.url)) {
      throw new Error(
        `Refusing to run integration tests against ${name}: the test database must be isolated.`,
      );
    }
  }

  const localHosts = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
  const isLocalHost = localHosts.has(testDatabase.url.hostname);
  const composePort = process.env.POSTGRES_PORT || '5433';
  const testPort = testDatabase.url.port || '5432';
  const testEnvironment = {
    ...process.env,
    RELAY_TEST_DATABASE_URL: testDatabase.url.toString(),
    DATABASE_URL: testDatabase.url.toString(),
    DIRECT_URL: testDatabase.url.toString(),
  };

  if (isLocalHost) {
    if (testPort !== composePort) {
      throw new Error(
        `Local RELAY_TEST_DATABASE_URL must use Compose's published PostgreSQL port ` +
          `${composePort}; received ${testPort}.`,
      );
    }

    const compose = resolveComposeCommand(rootDirectory);
    const postgresUser = process.env.POSTGRES_USER || 'relay';
    const testUser = decodeURIComponent(testDatabase.url.username);

    if (testUser !== postgresUser) {
      throw new Error(
        `Local RELAY_TEST_DATABASE_URL must use the Compose PostgreSQL user "${postgresUser}".`,
      );
    }

    process.stdout.write('Starting the Compose PostgreSQL service...\n');
    runComposeChecked(['up', '-d', 'postgres'], { compose, cwd: rootDirectory });
    await waitForPostgres(compose, postgresUser);
    await ensureLocalTestDatabase(compose, testDatabase.databaseName, postgresUser);
  } else if (process.env.RELAY_TEST_DATABASE_URL === undefined) {
    throw new Error(
      'For a non-local PostgreSQL server, set RELAY_TEST_DATABASE_URL to an already-provisioned, ' +
        'isolated test database.',
    );
  }

  process.stdout.write('Generating Prisma Client from the current schema...\n');
  run('pnpm', ['db:generate'], testEnvironment);

  process.stdout.write(
    `Applying migrations to isolated test database ` +
      `${testDatabase.url.hostname}/${testDatabase.databaseName}...\n`,
  );
  run('pnpm', ['db:migrate:deploy'], testEnvironment);

  if (process.env.RELAY_INTEGRATION_SETUP_ONLY === '1') {
    process.stdout.write('Integration database is ready.\n');

    return;
  }

  const integrationTests = await collectIntegrationTests();

  if (integrationTests.length === 0) {
    throw new Error('No integration test files were discovered.');
  }

  process.stdout.write(`Running ${integrationTests.length} integration test file(s)...\n`);
  run(
    process.execPath,
    [
      ...(process.env.RELAY_COVERAGE === '1' ? ['--experimental-test-coverage'] : []),
      '--test',
      '--test-concurrency=1',
      ...integrationTests,
    ],
    testEnvironment,
  );

  process.stdout.write('\nIntegration tests passed.\n');
}

try {
  await main();
} catch (error) {
  process.stderr.write(
    `Integration test setup failed: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
}
