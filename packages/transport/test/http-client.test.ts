import assert from 'node:assert/strict';
import test from 'node:test';

import * as z from 'zod';

import { HttpClient, HttpRequestError, parseRetryAfter } from '../src/index.ts';

const payloadSchema = z.strictObject({ id: z.string(), title: z.string() });

await test('requestJson parses and validates a successful JSON response', async () => {
  const client = new HttpClient({
    fetch: async () =>
      new Response(JSON.stringify({ id: 'job-1', title: 'Engineer' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  });

  const response = await client.requestJson(
    { url: 'https://api.example.test/jobs/1' },
    payloadSchema,
  );

  assert.deepEqual(response.data, { id: 'job-1', title: 'Engineer' });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/json');
  assert.equal(response.durationMs >= 0, true);
});

await test('requestJson rejects non-success responses and exposes Retry-After metadata', async () => {
  const client = new HttpClient({
    fetch: async () =>
      new Response('rate limited', {
        status: 429,
        headers: { 'retry-after': '3' },
      }),
  });

  await assert.rejects(
    client.requestJson({ url: 'https://api.example.test/jobs' }, payloadSchema),
    (error: unknown) => {
      assert.equal(error instanceof HttpRequestError, true);

      if (!(error instanceof HttpRequestError)) {
        return false;
      }

      assert.equal(error.code, 'HTTP_STATUS');
      assert.equal(error.statusCode, 429);
      assert.equal(error.retryAfterMs, 3_000);

      return true;
    },
  );
});

await test('requestJson enforces the response byte limit while streaming', async () => {
  const client = new HttpClient({
    maxResponseBytes: 8,
    fetch: async () => new Response('{"id":"123456","title":"x"}'),
  });

  await assert.rejects(
    client.requestJson({ url: 'https://api.example.test/jobs' }, payloadSchema),
    (error: unknown) => error instanceof HttpRequestError && error.code === 'RESPONSE_TOO_LARGE',
  );
});

await test('requestJson rejects malformed JSON and schema mismatches separately', async () => {
  const malformedClient = new HttpClient({
    fetch: async () => new Response('{invalid-json'),
  });
  const mismatchClient = new HttpClient({
    fetch: async () => new Response(JSON.stringify({ id: 1, title: 'Engineer' })),
  });

  await assert.rejects(
    malformedClient.requestJson({ url: 'https://api.example.test/jobs' }, payloadSchema),
    (error: unknown) => error instanceof HttpRequestError && error.code === 'INVALID_JSON',
  );
  await assert.rejects(
    mismatchClient.requestJson({ url: 'https://api.example.test/jobs' }, payloadSchema),
    (error: unknown) => error instanceof HttpRequestError && error.code === 'INVALID_RESPONSE',
  );
});

await test('requestJson rejects non-HTTP URLs and URLs containing credentials', async () => {
  const client = new HttpClient({ fetch: async () => new Response('{}') });

  await assert.rejects(
    client.requestJson({ url: 'ftp://api.example.test/jobs' }, payloadSchema),
    (error: unknown) => error instanceof HttpRequestError && error.code === 'INVALID_URL',
  );
  await assert.rejects(
    client.requestJson({ url: 'https://user:secret@api.example.test/jobs' }, payloadSchema),
    (error: unknown) => error instanceof HttpRequestError && error.code === 'INVALID_URL',
  );
});

await test('requestJson propagates caller cancellation', async () => {
  const controller = new AbortController();
  const client = new HttpClient({
    fetch: async (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;

        if (signal === undefined || signal === null) {
          reject(new Error('Expected an abort signal'));

          return;
        }

        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      }),
  });

  const pending = client.requestJson(
    { url: 'https://api.example.test/jobs', signal: controller.signal },
    payloadSchema,
  );

  controller.abort();

  await assert.rejects(
    pending,
    (error: unknown) => error instanceof HttpRequestError && error.code === 'ABORTED',
  );
});

await test('requestJson distinguishes request deadlines from caller cancellation', async () => {
  const client = new HttpClient({
    fetch: async (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;

        if (signal === undefined || signal === null) {
          reject(new Error('Expected an abort signal'));

          return;
        }

        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      }),
  });

  await assert.rejects(
    client.requestJson({ url: 'https://api.example.test/jobs', timeoutMs: 5 }, payloadSchema),
    (error: unknown) => error instanceof HttpRequestError && error.code === 'TIMEOUT',
  );
});

await test('parseRetryAfter handles delta-seconds and HTTP dates without accepting numeric coercions', () => {
  const now = Date.parse('2026-12-07T10:00:00.000Z');

  assert.equal(parseRetryAfter('3', now), 3_000);
  assert.equal(parseRetryAfter(' 0 ', now), 0);
  assert.equal(parseRetryAfter('01', now), 1_000);
  assert.equal(parseRetryAfter('Mon, 07 Dec 2026 10:00:05 GMT', now), 5_000);
  assert.equal(parseRetryAfter('Mon, 07 Dec 2026 09:59:55 GMT', now), 0);
  assert.equal(parseRetryAfter(null, now), undefined);
  assert.equal(parseRetryAfter('3.5', now), undefined);
  assert.equal(parseRetryAfter('1e3', now), undefined);
  assert.equal(parseRetryAfter('-1', now), undefined);
  assert.equal(parseRetryAfter('not a date', now), undefined);
  assert.equal(parseRetryAfter('2026-12-07', now), undefined);
  assert.equal(parseRetryAfter('Tue, 07 Dec 2026 10:00:05 GMT', now), undefined);
  assert.equal(parseRetryAfter('Mon, 32 Dec 2026 10:00:05 GMT', now), undefined);
  assert.equal(parseRetryAfter('9007199254740992', now), undefined);
  assert.equal(parseRetryAfter('1.0', now), undefined);
  assert.equal(
    parseRetryAfter('Sunday, 06-Nov-94 08:49:37 GMT', Date.parse('Sun, 06 Nov 1994 08:49:37 GMT')),
    0,
  );
  assert.equal(
    parseRetryAfter('Sun Nov  6 08:49:37 1994', Date.parse('Sun, 06 Nov 1994 08:49:37 GMT')),
    0,
  );
  assert.equal(parseRetryAfter('Mon, 07 Dec 2026 10:00:05 GMT', Number.NaN), undefined);
});
