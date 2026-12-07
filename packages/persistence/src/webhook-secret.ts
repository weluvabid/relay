import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import * as z from 'zod';

const ALGORITHM = 'aes-256-gcm';
const VERSION = 'enc:v1';
const AAD = Buffer.from('relay:webhook-secret:v1');
const Base64UrlSchema = z.base64url();

export interface WebhookSecretCipher {
  encrypt(secret: string): string;
  decrypt(value: string): string;
  isEncrypted(value: string): boolean;
}

export function createWebhookSecretCipher(encodedKey: string): WebhookSecretCipher {
  const key = Buffer.from(encodedKey, 'base64');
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

      const [, version, nonceValue, tagValue, ciphertextValue, extra] = value.split(':');

      if (
        version !== 'v1' ||
        nonceValue === undefined ||
        tagValue === undefined ||
        ciphertextValue === undefined ||
        extra !== undefined
      ) {
        throw new Error('Stored webhook secret has an unsupported encryption envelope');
      }

      const parsedNonce = Base64UrlSchema.safeParse(nonceValue);
      const parsedTag = Base64UrlSchema.safeParse(tagValue);
      const parsedCiphertext = Base64UrlSchema.safeParse(ciphertextValue);

      if (!parsedNonce.success || !parsedTag.success || !parsedCiphertext.success) {
        throw new Error('Stored webhook secret has an invalid encryption envelope');
      }

      const nonce = Buffer.from(parsedNonce.data, 'base64url');
      const tag = Buffer.from(parsedTag.data, 'base64url');
      const ciphertext = Buffer.from(parsedCiphertext.data, 'base64url');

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
