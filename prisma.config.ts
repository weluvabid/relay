import { existsSync } from 'node:fs';
import process from 'node:process';

import { defineConfig } from 'prisma/config';

if (existsSync('.env')) {
  process.loadEnvFile();
}

const directUrl =
  process.env.DIRECT_URL ?? 'postgresql://relay:relay@localhost:5432/relay?schema=public';

export default defineConfig({
  schema: 'packages/persistence/prisma/schema.prisma',
  migrations: {
    path: 'packages/persistence/prisma/migrations',
  },
  datasource: {
    url: directUrl,
  },
});
