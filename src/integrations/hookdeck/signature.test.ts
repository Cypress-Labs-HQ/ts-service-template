import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { verifyHookdeckSignature } from './signature.js';

const SECRET = 'hookdeck-test-secret';
const OLD_SECRET = 'hookdeck-old-secret';
const body = Buffer.from('{"id":"evt_1","type":"thing.created"}');

/** Hookdeck's scheme: base64 HMAC-SHA256 of the raw body with the project secret. */
const sign = (secret: string, bytes: Uint8Array) =>
  createHmac('sha256', secret).update(bytes).digest('base64');

describe('verifyHookdeckSignature', () => {
  it('accepts the base64 HMAC-SHA256 of the raw body in x-hookdeck-signature', () => {
    expect(verifyHookdeckSignature(SECRET, body, { signature: sign(SECRET, body) })).toBe(true);
  });

  it('accepts a match in x-hookdeck-signature-2, sent while a rotated secret is still active', () => {
    expect(
      verifyHookdeckSignature(SECRET, body, {
        signature: sign(OLD_SECRET, body),
        signature2: sign(SECRET, body),
      }),
    ).toBe(true);
  });

  it('rejects a body changed after signing', () => {
    const tampered = Buffer.from('{"id":"evt_1","type":"thing.deleted"}');
    expect(verifyHookdeckSignature(SECRET, tampered, { signature: sign(SECRET, body) })).toBe(
      false,
    );
  });

  it('rejects a signature made with another secret, in either header', () => {
    const other = sign(OLD_SECRET, body);
    expect(verifyHookdeckSignature(SECRET, body, { signature: other, signature2: other })).toBe(
      false,
    );
  });

  it('rejects missing, empty and wrong-length signatures', () => {
    expect(verifyHookdeckSignature(SECRET, body, {})).toBe(false);
    expect(verifyHookdeckSignature(SECRET, body, { signature: '' })).toBe(false);
    expect(verifyHookdeckSignature(SECRET, body, { signature: 'c2hvcnQ=' })).toBe(false);
    // Same length as a real digest, not the digest.
    expect(verifyHookdeckSignature(SECRET, body, { signature: 'A'.repeat(44) })).toBe(false);
  });
});
