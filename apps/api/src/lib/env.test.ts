import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { loadEnv } from './env';

const base = {
  NODE_ENV: 'test',
  TOKEN_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
  SESSION_SECRET: randomBytes(48).toString('base64'),
};
const pem = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
}).privateKey;
const walmart = {
  WALMART_CONSUMER_ID: '00000000-0000-4000-8000-000000000000',
  WALMART_KEY_VERSION: '1',
  WALMART_PRIVATE_KEY: pem,
};

describe('walmart env', () => {
  it('is off when none of the vars are set', () => {
    expect(loadEnv(base)).toMatchObject({
      WALMART_CONSUMER_ID: '',
      WALMART_KEY_VERSION: '',
      WALMART_PRIVATE_KEY: '',
    });
  });

  it('accepts a PEM with real or escaped line breaks', () => {
    expect(loadEnv({ ...base, ...walmart })).toMatchObject({
      WALMART_KEY_VERSION: 1,
      WALMART_PRIVATE_KEY: pem.trim(),
    });
    const escaped = loadEnv({
      ...base,
      ...walmart,
      WALMART_PRIVATE_KEY: pem.replace(/\n/g, '\\n'),
    });
    expect(escaped.WALMART_PRIVATE_KEY).toBe(pem.trim());
  });

  it('fails fast on a partial or invalid config, naming keys and never values', () => {
    expect(() => loadEnv({ ...base, WALMART_CONSUMER_ID: walmart.WALMART_CONSUMER_ID })).toThrow(
      /WALMART_CONSUMER_ID/,
    );
    expect(() => loadEnv({ ...base, ...walmart, WALMART_PRIVATE_KEY: 'not-a-key' })).toThrow(
      /WALMART_PRIVATE_KEY/,
    );
    expect(() => loadEnv({ ...base, ...walmart, WALMART_KEY_VERSION: 'one' })).toThrow(
      /WALMART_KEY_VERSION/,
    );
    expect(() => loadEnv({ ...base, ...walmart, WALMART_PRIVATE_KEY: 'not-a-key' })).not.toThrow(
      /not-a-key/,
    );
  });
});
