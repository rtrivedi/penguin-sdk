/**
 * Password hashing using Web Crypto API (bcrypt alternative for Deno Deploy)
 *
 * bcrypt doesn't work in Deno Deploy (no WASM support)
 * Using PBKDF2 with Web Crypto API instead
 */

// Hash password using PBKDF2
export async function hashPassword(password: string): Promise<string> {
  // Generate random salt
  const salt = crypto.getRandomValues(new Uint8Array(16));

  // Convert password to ArrayBuffer
  const passwordBuffer = new TextEncoder().encode(password);

  // Import password as CryptoKey
  const key = await crypto.subtle.importKey(
    'raw',
    passwordBuffer,
    { name: 'PBKDF2' },
    false,
    ['deriveBits']
  );

  // Derive 256-bit key using PBKDF2
  const derivedBits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: salt,
      iterations: 600000, // OWASP 2023 recommendation for PBKDF2-SHA256
      hash: 'SHA-256'
    },
    key,
    256
  );

  // Convert to hex and combine salt + hash
  const hashArray = new Uint8Array(derivedBits);
  const saltHex = Array.from(salt).map(b => b.toString(16).padStart(2, '0')).join('');
  const hashHex = Array.from(hashArray).map(b => b.toString(16).padStart(2, '0')).join('');

  // Format: iterations:salt:hash
  return `600000:${saltHex}:${hashHex}`;
}

// Compare password with hash
export async function comparePassword(password: string, storedHash: string): Promise<boolean> {
  try {
    // Parse stored hash
    const parts = storedHash.split(':');
    if (parts.length !== 3) {
      return false;
    }

    const iterations = parseInt(parts[0]);
    const saltHex = parts[1];
    const hashHex = parts[2];

    // Convert salt from hex
    const salt = new Uint8Array(saltHex.match(/.{2}/g)!.map(byte => parseInt(byte, 16)));

    // Hash the input password with the same salt
    const passwordBuffer = new TextEncoder().encode(password);
    const key = await crypto.subtle.importKey(
      'raw',
      passwordBuffer,
      { name: 'PBKDF2' },
      false,
      ['deriveBits']
    );

    const derivedBits = await crypto.subtle.deriveBits(
      {
        name: 'PBKDF2',
        salt: salt,
        iterations: iterations,
        hash: 'SHA-256'
      },
      key,
      256
    );

    // Convert to hex
    const hashArray = new Uint8Array(derivedBits);
    const computedHashHex = Array.from(hashArray).map(b => b.toString(16).padStart(2, '0')).join('');

    // Constant-time comparison to prevent timing attacks
    return timingSafeEqual(computedHashHex, hashHex);
  } catch {
    return false;
  }
}

// Timing-safe string comparison
function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) {
    return false;
  }

  let result = 0;
  for (let i = 0; i < a.length; i++) {
    result |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }

  return result === 0;
}

// Alias for compatibility
export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  return comparePassword(password, storedHash);
}

// Generate API key with prefix
export function generateAPIKey(environment: 'test' | 'live'): string {
  const prefix = environment === 'test' ? 'am_test_' : 'am_live_';
  const randomBytes = crypto.getRandomValues(new Uint8Array(24));
  const key = Array.from(randomBytes)
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
  return prefix + key;
}
