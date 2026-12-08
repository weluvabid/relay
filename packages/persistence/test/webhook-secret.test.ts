import assert from 'node:assert/strict';
import { createCipheriv, randomBytes } from 'node:crypto';
import test from 'node:test';

import {
  createWebhookSecretCipher,
  parseWebhookSecretPreviousKeys,
} from '../src/webhook-secret.ts';

const key = Buffer.alloc(32, 7).toString('base64');

function encryptLegacyV1(secret: string, encodedKey: string): string {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(encodedKey, 'base64'), nonce);

  cipher.setAAD(Buffer.from('relay:webhook-secret:v1'));
  const ciphertext = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);

  return [
    'enc:v1',
    nonce.toString('base64url'),
    cipher.getAuthTag().toString('base64url'),
    ciphertext.toString('base64url'),
  ].join(':');
}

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
  const nonce = parts[3];

  assert.ok(nonce);
  parts[3] = `${nonce.charAt(0) === 'A' ? 'B' : 'A'}${nonce.slice(1)}`;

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

await test('webhook secret cipher rotates between identified encryption keys', () => {
  const oldKey = Buffer.alloc(32, 11).toString('base64');
  const newKey = Buffer.alloc(32, 12).toString('base64');
  const oldCipher = createWebhookSecretCipher(oldKey, { activeKeyId: 'old' });
  const newCipher = createWebhookSecretCipher(newKey, {
    activeKeyId: 'new',
    previousKeys: { old: oldKey },
  });
  const oldEnvelope = oldCipher.encrypt('whsec_rotation-secret');

  assert.equal(newCipher.decrypt(oldEnvelope), 'whsec_rotation-secret');
  assert.equal(newCipher.needsRotation(oldEnvelope), true);

  const rotated = newCipher.encrypt(newCipher.decrypt(oldEnvelope));

  assert.match(rotated, /^enc:v2:new:/u);
  assert.equal(newCipher.needsRotation(rotated), false);
  assert.equal(newCipher.decrypt(rotated), 'whsec_rotation-secret');
});

await test('webhook secret cipher can rotate legacy v1 envelopes using a previous key', () => {
  const oldKey = Buffer.alloc(32, 13).toString('base64');
  const newKey = Buffer.alloc(32, 14).toString('base64');
  const legacyEnvelope = encryptLegacyV1('whsec_legacy-v1', oldKey);
  const cipher = createWebhookSecretCipher(newKey, {
    activeKeyId: 'current',
    previousKeys: { previous: oldKey },
  });

  assert.equal(cipher.decrypt(legacyEnvelope), 'whsec_legacy-v1');
  assert.equal(cipher.needsRotation(legacyEnvelope), true);
});

await test('previous webhook encryption keys parse safely and reject duplicate IDs', () => {
  const previousKey = Buffer.alloc(32, 17).toString('base64');
  const parsed = parseWebhookSecretPreviousKeys(`old=${previousKey}`);

  assert.equal(parsed.old, previousKey);
  assert.throws(() => parseWebhookSecretPreviousKeys(`old=${previousKey},old=${previousKey}`));
  assert.throws(() =>
    parseWebhookSecretPreviousKeys(`__proto__=${previousKey},__proto__=${previousKey}`),
  );
});
