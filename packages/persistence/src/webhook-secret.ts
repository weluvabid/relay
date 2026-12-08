import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import * as z from 'zod';

const ALGORITHM = 'aes-256-gcm';
const LEGACY_VERSION = 'enc:v1';
const VERSION = 'enc:v2';
const LEGACY_AAD = Buffer.from('relay:webhook-secret:v1');
const Base64UrlSchema = z.base64url();
const Base64KeySchema = z.base64();
const KeyIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u);
const LegacyEnvelopeSchema = z.tuple([
  z.literal('enc'),
  z.literal('v1'),
  Base64UrlSchema,
  Base64UrlSchema,
  Base64UrlSchema,
]);
const EnvelopeSchema = z.tuple([
  z.literal('enc'),
  z.literal('v2'),
  KeyIdSchema,
  Base64UrlSchema,
  Base64UrlSchema,
  Base64UrlSchema,
]);

export interface WebhookSecretCipherOptions {
  readonly activeKeyId?: string;
  readonly previousKeys?: Readonly<Record<string, string>>;
}

export interface WebhookSecretCipher {
  readonly activeKeyId: string;
  encrypt(secret: string): string;
  decrypt(value: string): string;
  isEncrypted(value: string): boolean;
  needsRotation(value: string): boolean;
}

function decodeKey(encodedKey: string): Buffer {
  const normalizedKey = encodedKey.endsWith('=') ? encodedKey : `${encodedKey}=`;
  const parsedKey = Base64KeySchema.safeParse(normalizedKey);
  const key = parsedKey.success ? Buffer.from(parsedKey.data, 'base64') : Buffer.alloc(0);
  const canonicalKey = key.toString('base64');
  const unpaddedCanonicalKey = canonicalKey.replaceAll('=', '');

  if (
    key.byteLength !== 32 ||
    (encodedKey !== canonicalKey && encodedKey !== unpaddedCanonicalKey)
  ) {
    throw new TypeError('Webhook secret encryption keys must be base64-encoded 32-byte keys');
  }

  return key;
}

export function parseWebhookSecretPreviousKeys(value: string): Readonly<Record<string, string>> {
  if (value.trim() === '') {
    return {};
  }

  const keys = Object.create(null) as Record<string, string>;

  for (const entry of value.split(',')) {
    const separator = entry.indexOf('=');
    const id = entry.slice(0, separator).trim();
    const key = entry.slice(separator + 1).trim();

    if (
      separator < 1 ||
      !KeyIdSchema.safeParse(id).success ||
      key.length === 0 ||
      Object.hasOwn(keys, id)
    ) {
      throw new TypeError(
        'WEBHOOK_SECRET_ENCRYPTION_PREVIOUS_KEYS must be comma-separated id=base64 entries',
      );
    }

    decodeKey(key);
    keys[id] = key;
  }

  return keys;
}

function decryptWithKey(
  key: Buffer,
  nonce: Buffer,
  tag: Buffer,
  ciphertext: Buffer,
  aad: Buffer,
): string {
  if (nonce.length !== 12 || tag.length !== 16 || ciphertext.length === 0) {
    throw new Error('Stored webhook secret has an invalid encryption envelope');
  }

  const decipher = createDecipheriv(ALGORITHM, key, nonce);

  decipher.setAAD(aad);
  decipher.setAuthTag(tag);

  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

export function createWebhookSecretCipher(
  encodedKey: string,
  options: WebhookSecretCipherOptions = {},
): WebhookSecretCipher {
  const activeKeyId = options.activeKeyId ?? 'primary';

  if (!KeyIdSchema.safeParse(activeKeyId).success) {
    throw new TypeError('Webhook secret encryption key ID must contain 1-64 safe characters');
  }

  const keys = new Map<string, Buffer>([[activeKeyId, decodeKey(encodedKey)]]);

  for (const [id, previousKey] of Object.entries(options.previousKeys ?? {})) {
    if (!KeyIdSchema.safeParse(id).success || keys.has(id)) {
      throw new TypeError(`Invalid or duplicate webhook secret encryption key ID: ${id}`);
    }

    keys.set(id, decodeKey(previousKey));
  }

  const activeKey = keys.get(activeKeyId);

  if (activeKey === undefined) {
    throw new Error('Active webhook secret encryption key is unavailable');
  }

  const isEncrypted = (value: string): boolean => value.startsWith('enc:');

  const decrypt = (value: string): string => {
    if (!isEncrypted(value)) {
      return value;
    }

    if (value.startsWith(`${VERSION}:`)) {
      const parsed = EnvelopeSchema.safeParse(value.split(':'));

      if (!parsed.success) {
        throw new Error('Stored webhook secret has an unsupported or invalid encryption envelope');
      }

      const [, , keyId, nonceValue, tagValue, ciphertextValue] = parsed.data;
      const key = keys.get(keyId);

      if (key === undefined) {
        throw new Error(`Webhook secret encryption key is unavailable: ${keyId}`);
      }

      return decryptWithKey(
        key,
        Buffer.from(nonceValue, 'base64url'),
        Buffer.from(tagValue, 'base64url'),
        Buffer.from(ciphertextValue, 'base64url'),
        Buffer.from(`${VERSION}:${keyId}`),
      );
    }

    if (value.startsWith(`${LEGACY_VERSION}:`)) {
      const parsed = LegacyEnvelopeSchema.safeParse(value.split(':'));

      if (!parsed.success) {
        throw new Error('Stored webhook secret has an unsupported or invalid encryption envelope');
      }

      const [, , nonceValue, tagValue, ciphertextValue] = parsed.data;
      const nonce = Buffer.from(nonceValue, 'base64url');
      const tag = Buffer.from(tagValue, 'base64url');
      const ciphertext = Buffer.from(ciphertextValue, 'base64url');

      for (const key of keys.values()) {
        try {
          return decryptWithKey(key, nonce, tag, ciphertext, LEGACY_AAD);
        } catch {
          // Legacy v1 envelopes did not record a key ID; try the configured key ring.
        }
      }

      throw new Error('Stored webhook secret cannot be decrypted with the configured key ring');
    }

    throw new Error('Stored webhook secret has an unsupported encryption version');
  };

  return {
    activeKeyId,
    encrypt(secret) {
      const nonce = randomBytes(12);
      const cipher = createCipheriv(ALGORITHM, activeKey, nonce);

      cipher.setAAD(Buffer.from(`${VERSION}:${activeKeyId}`));
      const ciphertext = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);

      return [
        VERSION,
        activeKeyId,
        nonce.toString('base64url'),
        cipher.getAuthTag().toString('base64url'),
        ciphertext.toString('base64url'),
      ].join(':');
    },
    decrypt,
    isEncrypted,
    needsRotation(value) {
      if (!isEncrypted(value)) {
        return true;
      }

      if (value.startsWith(`${VERSION}:`)) {
        const keyId = value.split(':')[2];

        return keyId !== activeKeyId;
      }

      return true;
    },
  };
}
