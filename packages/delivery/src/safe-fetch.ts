import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { request as httpsRequest } from 'node:https';
import type { IncomingHttpHeaders } from 'node:http';

export class WebhookDestinationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WebhookDestinationError';
  }
}

interface ResolvedAddress {
  readonly address: string;
  readonly family: number;
}

export type WebhookAddressResolver = (hostname: string) => Promise<readonly ResolvedAddress[]>;

const resolveAddresses: WebhookAddressResolver = async (hostname) => {
  const family = isIP(hostname);

  if (family !== 0) {
    return [{ address: hostname, family }];
  }

  return lookup(hostname, { all: true, verbatim: true });
};

function ipv4ToNumber(address: string): number | undefined {
  const parts = address.split('.').map(Number);

  if (
    parts.length !== 4 ||
    parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)
  ) {
    return undefined;
  }

  return parts.reduce((value, part) => (value * 256 + part) >>> 0, 0);
}

function inIpv4Range(address: number, network: number, prefix: number): boolean {
  const mask = prefix === 0 ? 0 : (0xffff_ffff << (32 - prefix)) >>> 0;

  return (address & mask) === (network & mask);
}

function expandIpv6(address: string): bigint | undefined {
  const normalized = address.toLowerCase().split('%', 1)[0];

  if (normalized === undefined || normalized.length === 0) {
    return undefined;
  }

  const halves = normalized.split('::');

  if (halves.length > 2) {
    return undefined;
  }

  const parseHalf = (half: string): string[] => (half.length === 0 ? [] : half.split(':'));
  const left = parseHalf(halves[0] ?? '');
  const right = parseHalf(halves[1] ?? '');
  const groups = [...left, ...right];

  if (groups.some((group) => !/^[0-9a-f]{1,4}$/u.test(group))) {
    return undefined;
  }

  const missing = 8 - groups.length;

  if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 1)) {
    return undefined;
  }

  const expanded = halves.length === 1 ? groups : [...left, ...Array(missing).fill('0'), ...right];

  return expanded.reduce((value, group) => (value << 16n) | BigInt(`0x${group}`), 0n);
}

export function isPublicWebhookAddress(address: string): boolean {
  const family = isIP(address);

  if (family === 4) {
    const value = ipv4ToNumber(address);

    if (value === undefined) {
      return false;
    }

    const denied: readonly [string, number][] = [
      ['0.0.0.0', 8],
      ['10.0.0.0', 8],
      ['100.64.0.0', 10],
      ['127.0.0.0', 8],
      ['169.254.0.0', 16],
      ['172.16.0.0', 12],
      ['192.0.0.0', 24],
      ['192.0.2.0', 24],
      ['192.88.99.0', 24],
      ['192.168.0.0', 16],
      ['198.18.0.0', 15],
      ['198.51.100.0', 24],
      ['203.0.113.0', 24],
      ['224.0.0.0', 4],
      ['240.0.0.0', 4],
    ];

    return denied.every(([network, prefix]) => {
      const networkValue = ipv4ToNumber(network);

      return networkValue === undefined || !inIpv4Range(value, networkValue, prefix);
    });
  }

  if (family !== 6) {
    return false;
  }

  const value = expandIpv6(address);

  if (value === undefined) {
    return false;
  }

  // Only global unicast (2000::/3) is accepted. Special-purpose, transition,
  // documentation and IPv4-mapped ranges are excluded explicitly.
  const globalUnicast = value >> 125n === 1n;
  const denied = [
    ['2001:db8::', 32],
    ['2001::', 23],
    ['2002::', 16],
  ] as const;

  return (
    globalUnicast &&
    denied.every(([network, prefix]) => {
      const networkValue = expandIpv6(network);
      const shift = BigInt(128 - prefix);

      return networkValue === undefined || value >> shift !== networkValue >> shift;
    })
  );
}

function resolveWithSignal(
  resolver: WebhookAddressResolver,
  hostname: string,
  signal: AbortSignal | undefined,
): Promise<readonly ResolvedAddress[]> {
  const resolving = resolver(hostname);

  if (signal === undefined) {
    return resolving;
  }

  if (signal.aborted) {
    return Promise.reject(
      signal.reason ?? new DOMException('Webhook request aborted', 'AbortError'),
    );
  }

  return new Promise((resolve, reject) => {
    const cleanup = (): void => signal.removeEventListener('abort', abort);
    const abort = (): void => {
      cleanup();
      reject(signal.reason ?? new DOMException('Webhook request aborted', 'AbortError'));
    };

    signal.addEventListener('abort', abort, { once: true });
    resolving.then(
      (addresses) => {
        cleanup();
        resolve(addresses);
      },
      (error: unknown) => {
        cleanup();
        reject(error);
      },
    );
  });
}

function toHeaderRecord(headers: IncomingHttpHeaders): Record<string, string> {
  const result: Record<string, string> = {};

  for (const [name, value] of Object.entries(headers)) {
    if (value !== undefined) {
      result[name] = Array.isArray(value) ? value.join(', ') : value;
    }
  }

  return result;
}

export function createSafeWebhookFetch(
  resolver: WebhookAddressResolver = resolveAddresses,
): typeof fetch {
  return async (input, init = {}) => {
    const url =
      input instanceof URL ? input : new URL(typeof input === 'string' ? input : input.url);

    if (url.protocol !== 'https:' || url.username.length > 0 || url.password.length > 0) {
      throw new WebhookDestinationError('Webhook destination must be a credential-free HTTPS URL');
    }

    if (init.redirect !== undefined && init.redirect !== 'manual') {
      throw new WebhookDestinationError('Webhook redirects are not permitted');
    }

    const signal = init.signal ?? undefined;

    if (signal?.aborted) {
      throw signal.reason ?? new DOMException('Webhook request aborted', 'AbortError');
    }

    const addresses = await resolveWithSignal(
      resolver,
      url.hostname.replace(/^\[|\]$/gu, ''),
      signal,
    );

    if (signal?.aborted) {
      throw signal.reason ?? new DOMException('Webhook request aborted', 'AbortError');
    }

    if (
      addresses.length === 0 ||
      addresses.some(({ address }) => !isPublicWebhookAddress(address))
    ) {
      throw new WebhookDestinationError('Webhook destination resolved to a non-public IP address');
    }

    const selected = addresses[0];

    if (selected === undefined) {
      throw new WebhookDestinationError('Webhook destination did not resolve to an IP address');
    }

    const headers = new Headers(init.headers);

    headers.set('host', url.host);

    const requestHeaders = Object.fromEntries(headers.entries());
    const hostname = url.hostname.replace(/^\[|\]$/gu, '');
    const servername = isIP(hostname) === 0 ? hostname : undefined;

    return new Promise<Response>((resolve, reject) => {
      const request = httpsRequest(
        {
          protocol: 'https:',
          hostname: selected.address,
          family: selected.family,
          port: url.port.length === 0 ? 443 : Number(url.port),
          method: init.method ?? 'GET',
          path: `${url.pathname}${url.search}`,
          headers: requestHeaders,
          ...(servername === undefined ? {} : { servername }),
          agent: false,
        },
        (response) => {
          const result = new Response(null, {
            status: response.statusCode ?? 502,
            ...(response.statusMessage === undefined ? {} : { statusText: response.statusMessage }),
            headers: toHeaderRecord(response.headers),
          });

          response.destroy();
          resolve(result);
        },
      );

      const abort = (): void => {
        request.destroy(
          signal?.reason instanceof Error ? signal.reason : new Error('Webhook request aborted'),
        );
      };

      signal?.addEventListener('abort', abort, { once: true });
      request.once('close', () => signal?.removeEventListener('abort', abort));
      request.once('error', reject);

      const body = init.body;

      if (typeof body === 'string' || body instanceof Uint8Array) {
        request.end(body);
      } else if (body === undefined || body === null) {
        request.end();
      } else {
        request.destroy(new TypeError('Webhook request body must be a string or byte array'));
      }
    });
  };
}
