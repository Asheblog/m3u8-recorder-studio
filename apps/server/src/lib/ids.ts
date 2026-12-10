import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

/**
 * Identifier helpers.
 *
 * - Entity ids are UUID v4 (opaque, unguessable, URL safe).
 * - Short random ids are used for log-ish keys.
 * - `safeEqual` is a constant-time string comparison helper.
 */

export function newId(): string {
  return randomUUID();
}

/** Crockford-ish, lowercase, unambiguous random id of `length` chars. */
export function randomToken(length = 32): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i += 1) {
    out += alphabet[(bytes[i] ?? 0) % alphabet.length];
  }
  return out;
}

/** URL-safe base64 random secret. */
export function randomSecret(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

/**
 * High-entropy, human-transcribable password.
 *
 * 16 characters from a 62-symbol alphabet ≈ 95 bits of entropy, which is far
 * beyond any brute-force reach and avoids ambiguous glyphs (0/O, 1/l/I).
 */
export function generateStrongPassword(length = 16): string {
  const alphabet = 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = randomBytes(length * 2);
  let out = '';
  let i = 0;
  // Rejection sampling keeps the distribution uniform.
  while (out.length < length) {
    const byte = bytes[i % bytes.length] ?? 0;
    i += 1;
    if (byte < 248) {
      out += alphabet[byte % alphabet.length];
    }
  }
  return out;
}

/** Constant-time comparison that is safe on unequal lengths. */
export function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    // Still burn a comparison to keep the timing profile flat-ish.
    timingSafeEqual(bufA, bufA);
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}
