import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import * as z from 'zod';

const ALGORITHM = 'aes-256-gcm';
const VERSION = 'enc:v1';
const AAD = Buffer.from('relay:webhook-secret:v1');
const Base64UrlSchema = z.base64url();
const Base64KeySchema = z.base64();
const EncryptedEnvelopeSchema = z.tuple([
  z.literal('enc'),
  z.literal('v1'),
  Base64UrlSchema,
  Base64UrlSchema,
  Base64UrlSchema,
]);

export interface WebhookSecretCipher {
  encrypt(secret: string): string;
  decrypt(value: string): string;
  isEncrypted(value: string): boolean;
}

export function createWebhookSecretCipher(encodedKey: string): WebhookSecretCipher {
  const normalizedKey = encodedKey.endsWith('=') ? encodedKey : `${encodedKey}=`;
  const parsedKey = Base64KeySchema.safeParse(normalizedKey);
  const key = parsedKey.success ? Buffer.from(parsedKey.data, 'base64') : Buffer.alloc(0);
  const canonicalKey = key.toString('base64');
  const unpaddedCanonicalKey = canonicalKey.replaceAll('=', '');

  if (
    key.byteLength !== 32 ||
    (encodedKey !== canonicalKey && encodedKey !== unpaddedCanonicalKey)
  ) {
    throw new TypeError('WEBHOOK_SECRET_ENCRYPTION_KEY must be a base64-encoded 32-byte key');
  }

  const isEncrypted = (value: string): boolean => value.startsWith('enc:');

  return {
    encrypt(secret) {
      const nonce = randomBytes(12);
      const cipher = createCipheriv(ALGORITHM, key, nonce);

      cipher.setAAD(AAD);
      const ciphertext = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
      const tag = cipher.getAuthTag();

      return [
        VERSION,
        nonce.toString('base64url'),
        tag.toString('base64url'),
        ciphertext.toString('base64url'),
      ].join(':');
    },
    decrypt(value) {
      if (!isEncrypted(value)) {
        // Existing plaintext secrets are upgraded on the next delivery claim.
        return value;
      }

      if (!value.startsWith(`${VERSION}:`)) {
        throw new Error('Stored webhook secret has an unsupported encryption version');
      }

      const parsedEnvelope = EncryptedEnvelopeSchema.safeParse(value.split(':'));

      if (!parsedEnvelope.success) {
        throw new Error('Stored webhook secret has an unsupported or invalid encryption envelope');
      }

      const [, , nonceValue, tagValue, ciphertextValue] = parsedEnvelope.data;
      const nonce = Buffer.from(nonceValue, 'base64url');
      const tag = Buffer.from(tagValue, 'base64url');
      const ciphertext = Buffer.from(ciphertextValue, 'base64url');

      if (nonce.length !== 12 || tag.length !== 16 || ciphertext.length === 0) {
        throw new Error('Stored webhook secret has an invalid encryption envelope');
      }

      const decipher = createDecipheriv(ALGORITHM, key, nonce);

      decipher.setAAD(AAD);
      decipher.setAuthTag(tag);

      return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    },
    isEncrypted,
  };
}
