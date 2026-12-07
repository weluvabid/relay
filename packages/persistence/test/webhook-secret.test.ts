import assert from 'node:assert/strict';
import test from 'node:test';

import { createWebhookSecretCipher } from '../src/webhook-secret.ts';

const key = Buffer.alloc(32, 7).toString('base64');

await test('webhook secret cipher encrypts with authenticated versioned envelopes', () => {
  const cipher = createWebhookSecretCipher(key);
  const encrypted = cipher.encrypt('whsec_example-secret');

  assert.notEqual(encrypted, 'whsec_example-secret');
  assert.equal(cipher.isEncrypted(encrypted), true);
  assert.equal(cipher.decrypt(encrypted), 'whsec_example-secret');
});

await test('webhook secret cipher rejects tampering and incorrect keys', () => {
  const cipher = createWebhookSecretCipher(key);
  const encrypted = cipher.encrypt('whsec_example-secret');
  const tampered = `${encrypted.slice(0, -1)}${encrypted.endsWith('a') ? 'b' : 'a'}`;

  assert.throws(() => cipher.decrypt(tampered));
  assert.throws(() => cipher.decrypt('enc:v2:unsupported'));
  assert.throws(() => createWebhookSecretCipher(Buffer.alloc(16).toString('base64')));
  assert.throws(() =>
    createWebhookSecretCipher(Buffer.alloc(32, 8).toString('base64')).decrypt(encrypted),
  );
});

await test('webhook secret cipher supports legacy plaintext during rolling migration', () => {
  const cipher = createWebhookSecretCipher(key);

  assert.equal(cipher.isEncrypted('legacy-plaintext-secret'), false);
  assert.equal(cipher.decrypt('legacy-plaintext-secret'), 'legacy-plaintext-secret');
});
