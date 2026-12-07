import { spawnSync } from 'node:child_process';

const COMPOSE_CANDIDATES = [
  { command: 'docker-compose', prefix: [] },
  { command: 'docker', prefix: ['compose'] },
];

export function resolveComposeCommand(cwd = process.cwd()) {
  for (const candidate of COMPOSE_CANDIDATES) {
    const result = spawnSync(candidate.command, [...candidate.prefix, 'version'], {
      cwd,
      encoding: 'utf8',
      stdio: 'ignore',
    });

    if (result.error === undefined && result.status === 0) {
      return candidate;
    }
  }

  throw new Error(
    'Docker Compose was not found. Install either the docker-compose standalone command ' +
      'or the Docker Compose plugin.',
  );
}

export function runCompose(args, options = {}) {
  const cwd = options.cwd ?? process.cwd();
  const compose = options.compose ?? resolveComposeCommand(cwd);

  return spawnSync(compose.command, [...compose.prefix, '-f', 'compose.yaml', ...args], {
    cwd,
    env: options.env ?? process.env,
    encoding: options.encoding,
    stdio: options.input === undefined ? (options.stdio ?? 'inherit') : 'pipe',
    ...(options.input === undefined ? {} : { input: options.input }),
  });
}
