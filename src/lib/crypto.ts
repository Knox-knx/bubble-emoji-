/**
 * BUBBLE Emoji Cloud - cryptographic helpers
 *
 * Uses the Web Crypto API (available in Workers and miniflare) so there are
 * no native module dependencies. Passwords are hashed with PBKDF2-HMAC-SHA256.
 */

const SALT_LEN = 16;
const ITERATIONS = 100_000; // Cloudflare Workers Web Crypto API ceiling
const KEY_LEN = 32;

export async function sha256Buffer(data: BufferSource): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", data);
  return hex(new Uint8Array(hash));
}

export async function sha256String(input: string): Promise<string> {
  const enc = new TextEncoder();
  return sha256Buffer(enc.encode(input));
}

export function randomBytes(length: number): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(length));
}

export function randomHex(length: number): string {
  const bytes = randomBytes(Math.ceil(length / 2));
  return hex(bytes).slice(0, length);
}

export function hex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

export function base64url(bytes: Uint8Array): string {
  const binary = String.fromCharCode(...bytes);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * Hash a password for storage. Returns a string in the format:
 * pbkdf2$iterations$salt$hash  (hex salt + hex hash)
 */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_LEN);
  const enc = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    enc.encode(password),
    "PBKDF2",
    false,
    ["deriveBits"]
  );
  const derivedBits = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      hash: "SHA-256",
      salt: salt as unknown as BufferSource,
      iterations: ITERATIONS,
    },
    keyMaterial,
    KEY_LEN * 8
  );
  return `pbkdf2$${ITERATIONS}$${hex(salt)}$${hex(new Uint8Array(derivedBits))}`;
}

/**
 * Verify a password against a stored hash.
 */
export async function verifyPassword(
  password: string,
  storedHash: string
): Promise<boolean> {
  const parts = storedHash.split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2") return false;
  const iterations = Number(parts[1]);
  if (!Number.isInteger(iterations) || iterations < 1 || iterations > 1_000_000) return false;
  if (!/^[0-9a-f]+$/i.test(parts[2]) || parts[2].length % 2 !== 0) return false;
  if (!/^[0-9a-f]+$/i.test(parts[3]) || parts[3].length % 2 !== 0) return false;
  const salt = hexToBytes(parts[2]);
  const expected = hexToBytes(parts[3]);
  const enc = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    enc.encode(password),
    "PBKDF2",
    false,
    ["deriveBits"]
  );
  const derivedBits = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      hash: "SHA-256",
      salt: salt as unknown as BufferSource,
      iterations,
    },
    keyMaterial,
    expected.length * 8
  );
  const actual = new Uint8Array(derivedBits);
  if (actual.length !== expected.length) return false;
  return constantTimeEq(actual, expected);
}

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function constantTimeEq(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

/**
 * Generate a developer API secret.
 * Format: bbl_live_<32 random base64url chars>
 * Returns both the full secret (shown once) and the stored representation.
 */
export interface GeneratedApiKey {
  secret: string;          // full secret, shown to user once
  prefix: string;          // bbl_live_<first 8>
  hash: string;            // sha256 of secret, stored in DB
}

export async function generateApiKey(): Promise<GeneratedApiKey> {
  const secret = `bbl_live_${base64url(randomBytes(24))}`;
  const hash = await sha256String(secret);
  const prefix = `bbl_live_${secret.slice("bbl_live_".length, "bbl_live_".length + 8)}`;
  return { secret, prefix, hash };
}

/**
 * Constant-time compare of an API key candidate against a stored hash.
 */
export async function verifyApiKey(candidate: string, storedHash: string): Promise<boolean> {
  const hash = await sha256String(candidate);
  // Compare hex strings in constant time.
  const a = new TextEncoder().encode(hash);
  const b = new TextEncoder().encode(storedHash);
  return constantTimeEq(a, b);
}

/**
 * Generate a secure session token.
 */
export function generateSessionToken(): string {
  return base64url(randomBytes(32));
}
