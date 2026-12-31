// Legacy password bridge (Option A): verify old PBKDF2-HMAC-SHA256 hashes
// stored as "<salt_hex>:<hash_hex>" (200k iterations). No plaintext stored.

const ITERATIONS = 200_000;

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.substr(i * 2, 2), 16);
  return bytes;
}

function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

export async function verifyLegacyPbkdf2(password: string, stored: string): Promise<boolean> {
  try {
    const [saltHex, hashHex] = String(stored).split(":");
    if (!saltHex || !hashHex) return false;
    const salt = hexToBytes(saltHex);
    const expected = hexToBytes(hashHex);
    const keyMaterial = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(password),
      "PBKDF2",
      false,
      ["deriveBits"],
    );
    const bits = await crypto.subtle.deriveBits(
      { name: "PBKDF2", salt, iterations: ITERATIONS, hash: "SHA-256" },
      keyMaterial,
      expected.length * 8,
    );
    return timingSafeEqual(new Uint8Array(bits), expected);
  } catch {
    return false;
  }
}
