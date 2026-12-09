import { randomBytes } from 'node:crypto';
import { open, readFile, unlink } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';
import { join } from 'node:path';

export interface InitializeEnvironmentOptions {
  readonly cwd?: string;
  readonly yes: boolean;
  readonly interactive?: boolean;
  readonly confirm?: () => Promise<boolean>;
}

export interface InitializeEnvironmentResult {
  readonly status: 'created' | 'exists' | 'cancelled';
  readonly path: string;
}

const SECRET_ASSIGNMENTS = [
  ['WEBHOOK_SECRET_ENCRYPTION_KEY', () => randomBytes(32).toString('base64')],
  ['RELAY_SEARCH_CURSOR_SECRET', () => randomBytes(32).toString('hex')],
] as const;

function replaceAssignment(template: string, name: string, value: string): string {
  const assignment = new RegExp(`^${name}=.*$`, 'gmu');
  const matches = template.match(assignment);

  if (matches?.length !== 1) {
    throw new Error(`.env.example must contain exactly one ${name}= assignment`);
  }

  return template.replace(assignment, `${name}=${value}`);
}

async function confirmInitialization(): Promise<boolean> {
  const prompt = createInterface({ input: process.stdin, output: process.stdout });

  try {
    const answer = await prompt.question(
      'Create .env with local defaults and fresh secrets? [Y/n] ',
    );
    const normalized = answer.trim().toLowerCase();

    return normalized === '' || normalized === 'y' || normalized === 'yes';
  } finally {
    prompt.close();
  }
}

export async function initializeEnvironment(
  options: InitializeEnvironmentOptions,
): Promise<InitializeEnvironmentResult> {
  const cwd = options.cwd ?? process.cwd();
  const envPath = join(cwd, '.env');
  const templatePath = join(cwd, '.env.example');

  try {
    await readFile(envPath);

    return { status: 'exists', path: envPath };
  } catch (error) {
    if (!isNodeError(error, 'ENOENT')) {
      throw error;
    }
  }

  if (!options.yes) {
    const interactive =
      options.interactive ?? (process.stdin.isTTY === true && process.stdout.isTTY === true);

    if (!interactive) {
      throw new Error(
        'Relay setup requires an interactive terminal; use `pnpm relay init --yes` ' +
          'to create .env non-interactively',
      );
    }

    const confirmed = await (options.confirm ?? confirmInitialization)();

    if (!confirmed) {
      return { status: 'cancelled', path: envPath };
    }
  }

  let template: string;

  try {
    template = await readFile(templatePath, 'utf8');
  } catch (error) {
    if (isNodeError(error, 'ENOENT')) {
      throw new Error(
        '.env.example was not found in the current directory; run `pnpm relay init` ' +
          'from the Relay repository root',
      );
    }

    throw error;
  }

  let contents = template;

  for (const [name, generate] of SECRET_ASSIGNMENTS) {
    contents = replaceAssignment(contents, name, generate());
  }

  let file: FileHandle;

  try {
    file = await open(envPath, 'wx', 0o600);
  } catch (error) {
    if (isNodeError(error, 'EEXIST')) {
      return { status: 'exists', path: envPath };
    }

    throw error;
  }

  try {
    await file.writeFile(contents, 'utf8');
  } catch (error) {
    await file.close();
    await unlink(envPath).catch(() => undefined);
    throw error;
  }

  await file.close();

  return { status: 'created', path: envPath };
}

function isNodeError(error: unknown, code: string): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error && error.code === code;
}
