import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createSafeWebhookFetch,
  isPublicWebhookAddress,
  WebhookDestinationError,
} from '../src/index.ts';

await test('public webhook address validation rejects private, local and reserved IPv4 ranges', () => {
  for (const address of [
    '0.0.0.0',
    '10.1.2.3',
    '100.64.0.1',
    '127.0.0.1',
    '169.254.169.254',
    '172.16.0.1',
    '192.0.2.1',
    '192.168.1.1',
    '198.18.0.1',
    '198.51.100.1',
    '203.0.113.1',
    '224.0.0.1',
    '240.0.0.1',
  ]) {
    assert.equal(isPublicWebhookAddress(address), false, address);
  }

  assert.equal(isPublicWebhookAddress('1.1.1.1'), true);
  assert.equal(isPublicWebhookAddress('8.8.8.8'), true);
  assert.equal(isPublicWebhookAddress('192.0.0.9'), false);
  assert.equal(isPublicWebhookAddress('999.1.1.1'), false);
  assert.equal(isPublicWebhookAddress('127.1'), false);
  assert.equal(isPublicWebhookAddress('0x7f.1'), false);
});

await test('public webhook address validation accepts only global-unicast IPv6', () => {
  for (const address of ['::', '::1', 'fc00::1', 'fe80::1', 'ff02::1', '2001:db8::1', '2002::1']) {
    assert.equal(isPublicWebhookAddress(address), false, address);
  }

  assert.equal(isPublicWebhookAddress('2606:4700:4700::1111'), true);
  assert.equal(isPublicWebhookAddress('::ffff:1.1.1.1'), false);
  assert.equal(isPublicWebhookAddress('2001:4860::1%eth0'), false);
  assert.equal(isPublicWebhookAddress('not-an-ip'), false);
});

await test('safe webhook fetch rejects HTTP and embedded credentials before DNS resolution', async () => {
  let resolved = false;
  const fetch = createSafeWebhookFetch(async () => {
    resolved = true;

    return [{ address: '1.1.1.1', family: 4 }];
  });

  await assert.rejects(
    fetch('http://receiver.example/webhook', { method: 'POST', redirect: 'manual' }),
    WebhookDestinationError,
  );
  await assert.rejects(
    fetch('https://user:password@receiver.example/webhook', {
      method: 'POST',
      redirect: 'manual',
    }),
    WebhookDestinationError,
  );
  assert.equal(resolved, false);
});

await test('IPv6 URL literals are normalized before address resolution', async () => {
  let resolvedHostname: string | undefined;
  const fetch = createSafeWebhookFetch(async (hostname) => {
    resolvedHostname = hostname;

    return [{ address: '::1', family: 6 }];
  });

  await assert.rejects(
    fetch('https://[::1]/webhook', { method: 'POST', redirect: 'manual' }),
    WebhookDestinationError,
  );
  assert.equal(resolvedHostname, '::1');
});

await test('safe webhook fetch rejects DNS answers containing any non-public address', async () => {
  const fetch = createSafeWebhookFetch(async () => [
    { address: '1.1.1.1', family: 4 },
    { address: '127.0.0.1', family: 4 },
  ]);

  await assert.rejects(
    fetch('https://receiver.example/webhook', { method: 'POST', redirect: 'manual' }),
    WebhookDestinationError,
  );
});

await test('safe webhook fetch rejects redirects as a delivery policy', async () => {
  const fetch = createSafeWebhookFetch(async () => [{ address: '1.1.1.1', family: 4 }]);

  await assert.rejects(
    fetch('https://receiver.example/webhook', { method: 'POST', redirect: 'follow' }),
    WebhookDestinationError,
  );
});

await test('safe webhook fetch observes cancellation that occurs during DNS resolution', async () => {
  const controller = new AbortController();
  const fetch = createSafeWebhookFetch(async () => {
    controller.abort(new Error('request budget expired during DNS'));

    return [{ address: '1.1.1.1', family: 4 }];
  });

  await assert.rejects(
    fetch('https://receiver.example/webhook', {
      method: 'POST',
      redirect: 'manual',
      signal: controller.signal,
    }),
    /request budget expired during DNS/u,
  );
});

await test('safe webhook fetch enforces the request deadline while DNS is pending', async () => {
  const controller = new AbortController();
  const fetch = createSafeWebhookFetch(() => new Promise(() => undefined));
  const timeout = setTimeout(() => controller.abort(new Error('DNS deadline exceeded')), 5);

  try {
    await assert.rejects(
      fetch('https://receiver.example/webhook', {
        method: 'POST',
        redirect: 'manual',
        signal: controller.signal,
      }),
      /DNS deadline exceeded/u,
    );
  } finally {
    clearTimeout(timeout);
  }
});
