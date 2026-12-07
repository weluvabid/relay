import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDirectory = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const tscPath = resolve(rootDirectory, 'node_modules', 'typescript', 'bin', 'tsc');
const maxConcurrency = 4;

const projects = [
  'packages/domain/tsconfig.json',
  'packages/async/tsconfig.json',
  'packages/observability/tsconfig.json',
  'packages/adapter-catalog/tsconfig.json',
  'packages/adapter-sdk/tsconfig.json',
  'packages/adapter-readiness/tsconfig.json',
  'packages/transport/tsconfig.json',
  'packages/adapter-utils/tsconfig.json',
  'packages/discovery/tsconfig.json',
  'packages/ingestion/tsconfig.json',
  'packages/events/tsconfig.json',
  'packages/delivery/tsconfig.json',
  'packages/persistence/tsconfig.json',
  'packages/application/tsconfig.json',
  'apps/api/tsconfig.json',
  'apps/cli/tsconfig.json',
  'apps/worker/tsconfig.json',
  'adapters/ashby/tsconfig.json',
  'adapters/greenhouse/tsconfig.json',
  'adapters/lever/tsconfig.json',
  'adapters/workday/tsconfig.json',
  'adapters/smartrecruiters/tsconfig.json',
  'adapters/workable/tsconfig.json',
  'adapters/recruitee/tsconfig.json',
  'adapters/teamtailor/tsconfig.json',
  'adapters/pinpoint/tsconfig.json',
];

function runProject(project) {
  return new Promise((resolveResult) => {
    const child = spawn(
      process.execPath,
      [tscPath, '--noEmit', '--project', project, '--pretty', 'false'],
      {
        cwd: rootDirectory,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

    let stdout = '';
    let stderr = '';
    let settled = false;

    const finish = (result) => {
      if (settled) {
        return;
      }

      settled = true;
      resolveResult(result);
    };

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });

    child.on('error', (error) => {
      finish({
        exitCode: 1,
        output: `Unable to start TypeScript for ${project}: ${error.message}`,
      });
    });

    child.on('close', (exitCode, signal) => {
      const output = [stdout.trimEnd(), stderr.trimEnd()].filter(Boolean).join('\n');

      finish({
        exitCode: exitCode ?? 1,
        output: output || (signal ? `TypeScript process terminated by ${signal}.` : ''),
      });
    });
  });
}

async function main() {
  const results = new Array(projects.length);
  let nextProjectIndex = 0;

  async function runWorker() {
    while (nextProjectIndex < projects.length) {
      const index = nextProjectIndex;

      nextProjectIndex += 1;
      results[index] = await runProject(projects[index]);
    }
  }

  process.stdout.write(`Relay TypeScript check (${maxConcurrency} concurrent projects)\n\n`);

  await Promise.all(
    Array.from({ length: Math.min(maxConcurrency, projects.length) }, () => runWorker()),
  );

  let passed = 0;
  let failed = 0;

  for (const [index, project] of projects.entries()) {
    const result = results[index];
    const succeeded = result.exitCode === 0;

    if (succeeded) {
      passed += 1;
      process.stdout.write(`[PASS] ${project}\n`);
      continue;
    }

    failed += 1;
    process.stdout.write(`[FAIL] ${project}\n`);

    if (result.output) {
      process.stdout.write(`${result.output}\n`);
    }

    process.stdout.write('\n');
  }

  process.stdout.write('\n');
  process.stdout.write('TypeScript summary\n');
  process.stdout.write(`Projects checked: ${projects.length}\n`);
  process.stdout.write(`Passed:           ${passed}\n`);
  process.stdout.write(`Failed:           ${failed}\n`);
  process.stdout.write(
    failed === 0 ? '\nTypeScript check passed.\n' : '\nTypeScript check failed.\n',
  );

  process.exitCode = failed === 0 ? 0 : 1;
}

await main();
