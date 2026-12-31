/**
 * Hookdeck's signature on the requests it forwards to us
 * (https://hookdeck.com/docs/authentication, "Hookdeck webhook signature
 * verification"): `x-hookdeck-signature` is the base64 HMAC-SHA256 of the raw
 * request body, keyed with the project's signing secret. While a rotated
 * secret is still active, `x-hookdeck-signature-2` carries a second one; a
 * match in either header is enough.
 *
 * Trusting this signature is trusting Hookdeck and whatever it verifies on
 * receipt from the source (configure the source's own verification on the
 * Hookdeck source). There is no timestamp in this scheme: replays of a signed
 * body are absorbed by the webhook_event dedupe, not by this check.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

export interface HookdeckSignatures {
  /** `x-hookdeck-signature`. */
  readonly signature?: string | undefined;
  /** `x-hookdeck-signature-2`, present during a delayed secret rotation. */
  readonly signature2?: string | undefined;
}

/** Whether either header holds the body's signature, each compared in constant time. */
export function verifyHookdeckSignature(
  secret: string,
  rawBody: Uint8Array,
  { signature, signature2 }: HookdeckSignatures,
): boolean {
  const expected = Buffer.from(createHmac('sha256', secret).update(rawBody).digest('base64'));
  // Both headers are checked, whatever the first gave, so timing never says which matched.
  const first = matches(expected, signature);
  const second = matches(expected, signature2);
  return first || second;
}

function matches(expected: Buffer, header: string | undefined): boolean {
  const given = Buffer.from(header ?? '');
  // timingSafeEqual needs equal lengths; a digest's length is public anyway.
  return given.length === expected.length && timingSafeEqual(given, expected);
}
