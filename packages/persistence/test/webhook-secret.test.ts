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
  const parts = encrypted.split(':');
  const tag = parts[3];

  assert.ok(tag);
  parts[3] = `${tag.charAt(0) === 'A' ? 'B' : 'A'}${tag.slice(1)}`;

  assert.throws(() => cipher.decrypt(parts.join(':')));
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

await test('webhook secret cipher accepts canonical padded and unpadded base64 keys', () => {
  const paddedKey = Buffer.alloc(32, 9).toString('base64');
  const unpaddedKey = paddedKey.replaceAll('=', '');
  const cipher = createWebhookSecretCipher(unpaddedKey);
  const encrypted = cipher.encrypt('whsec_unpadded-key');

  assert.equal(cipher.decrypt(encrypted), 'whsec_unpadded-key');
});
