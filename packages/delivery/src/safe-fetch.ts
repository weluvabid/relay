import type { IncomingHttpHeaders } from 'node:http';
import { lookup } from 'node:dns/promises';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';

import * as ipaddrNamespace from 'ipaddr.js';

// ipaddr.js is CommonJS; Node exposes its module.exports object as the ESM default.
const ipaddr =
  (ipaddrNamespace as unknown as { default?: typeof ipaddrNamespace }).default ?? ipaddrNamespace;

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

export function isPublicWebhookAddress(address: string): boolean {
  // ipaddr.js intentionally accepts legacy inet_aton IPv4 forms in its general
  // parser. DNS resolver output must be canonical four-part decimal instead.
  if (ipaddr.IPv4.isValidFourPartDecimal(address)) {
    return ipaddr.IPv4.parse(address).range() === 'unicast';
  }

  if (!ipaddr.IPv6.isValid(address)) {
    return false;
  }

  const ipv6 = ipaddr.IPv6.parse(address);

  // Restrict IPv6 to global unicast and reject scoped or mapped forms. Mapped
  // addresses are intentionally rejected rather than reinterpreted as IPv4.
  return (
    ipv6.zoneId === undefined &&
    !ipv6.isIPv4MappedAddress() &&
    ipv6.range() === 'unicast' &&
    ipv6.match(ipaddr.IPv6.parse('2000::'), 3)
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
      url.hostname.startsWith('[') && url.hostname.endsWith(']')
        ? url.hostname.slice(1, -1)
        : url.hostname,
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
    const hostname =
      url.hostname.startsWith('[') && url.hostname.endsWith(']')
        ? url.hostname.slice(1, -1)
        : url.hostname;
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
