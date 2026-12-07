import { timingSafeEqual } from 'node:crypto';

const PUBLIC_PATHS = new Set(['/health/live', '/health/ready']);

export function isLoopbackHost(host: string): boolean {
  const trimmedHost = host.trim().toLowerCase();
  const normalized =
    trimmedHost.startsWith('[') && trimmedHost.endsWith(']')
      ? trimmedHost.slice(1, -1)
      : trimmedHost;

  return normalized === 'localhost' || normalized === '::1' || normalized.startsWith('127.');
}

export function isValidBearerToken(
  authorization: string | undefined,
  expectedToken: string,
): boolean {
  if (authorization === undefined) {
    return false;
  }

  const separator = authorization.indexOf(' ');
  const scheme = authorization.slice(0, separator);
  const token = authorization.slice(separator + 1);

  if (
    separator <= 0 ||
    scheme.toLowerCase() !== 'bearer' ||
    token.length === 0 ||
    token.includes(' ')
  ) {
    return false;
  }

  const supplied = Buffer.from(token);
  const expected = Buffer.from(expectedToken);

  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

export function isPublicApiPath(url: string): boolean {
  const pathname = url.split('?', 1)[0] ?? url;

  return PUBLIC_PATHS.has(pathname);
}
