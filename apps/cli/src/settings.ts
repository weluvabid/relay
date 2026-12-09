import { randomUUID } from 'node:crypto';
import { open, mkdir, readFile, rename, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import * as z from 'zod';

const RelaySettingsSchema = z.strictObject({
  version: z.literal(1),
  sync: z.strictObject({
    maxConcurrentBoards: z.number().int().min(1).max(32),
    maxConcurrentPerProvider: z.number().int().min(1).max(8),
  }),
  terminal: z.strictObject({
    showProgress: z.boolean(),
    verboseDiagnostics: z.boolean(),
  }),
  automation: z.strictObject({
    catalogRefresh: z.enum(['ask', 'automatic', 'manual']),
  }),
});

export type RelaySettings = z.infer<typeof RelaySettingsSchema>;

export const DEFAULT_RELAY_SETTINGS: RelaySettings = {
  version: 1,
  sync: {
    maxConcurrentBoards: 16,
    maxConcurrentPerProvider: 4,
  },
  terminal: {
    showProgress: true,
    verboseDiagnostics: false,
  },
  automation: {
    catalogRefresh: 'ask',
  },
};

export function getRelaySettingsPath(env: NodeJS.ProcessEnv = process.env): string {
  const configRoot = env.XDG_CONFIG_HOME?.trim() || join(homedir(), '.config');

  return join(resolve(configRoot), 'relay', 'settings.json');
}

export class RelaySettingsStore {
  private value: RelaySettings;
  private readonly filePath: string;

  private constructor(initial: RelaySettings, filePath: string) {
    this.value = initial;
    this.filePath = filePath;
  }

  static async load(filePath = getRelaySettingsPath()): Promise<RelaySettingsStore> {
    let contents: string;

    try {
      contents = await readFile(filePath, 'utf8');
    } catch (error) {
      if (isNodeError(error, 'ENOENT')) {
        return new RelaySettingsStore(DEFAULT_RELAY_SETTINGS, filePath);
      }

      throw error;
    }

    let parsed: unknown;

    try {
      parsed = JSON.parse(contents) as unknown;
    } catch {
      throw new Error(
        `Relay settings at ${filePath} contain invalid JSON; fix or remove the file.`,
      );
    }

    const result = RelaySettingsSchema.safeParse(parsed);

    if (!result.success) {
      throw new Error(
        `Relay settings at ${filePath} are invalid: ${result.error.issues
          .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
          .join('; ')}`,
      );
    }

    return new RelaySettingsStore(result.data, filePath);
  }

  get current(): RelaySettings {
    return this.value;
  }

  get path(): string {
    return this.filePath;
  }

  async update(next: RelaySettings): Promise<void> {
    const validated = RelaySettingsSchema.parse(next);
    const directory = dirname(this.filePath);
    const temporaryPath = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    let file: Awaited<ReturnType<typeof open>> | undefined;

    await mkdir(directory, { recursive: true, mode: 0o700 });

    try {
      file = await open(temporaryPath, 'wx', 0o600);
      await file.writeFile(`${JSON.stringify(validated, null, 2)}\n`, 'utf8');
      await file.sync();
      await file.close();
      file = undefined;
      await rename(temporaryPath, this.filePath);
      this.value = validated;
    } catch (error) {
      if (file !== undefined) await file.close().catch(() => undefined);

      await unlink(temporaryPath).catch(() => undefined);
      throw error;
    }
  }
}

function isNodeError(error: unknown, code: string): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error && error.code === code;
}
