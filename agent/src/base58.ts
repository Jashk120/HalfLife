const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/**
 * Base58btc (Bitcoin alphabet) without padding.
 * HCS-14 encodes a SHA-384 digest with this exact alphabet.
 */
export function base58Encode(bytes: Uint8Array): string {
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros += 1;

  let value = 0n;
  for (const byte of bytes) value = value * 256n + BigInt(byte);

  let encoded = "";
  while (value > 0n) {
    const remainder = Number(value % 58n);
    encoded = ALPHABET[remainder] + encoded;
    value /= 58n;
  }

  return "1".repeat(zeros) + encoded;
}

export function isBase58(value: string): boolean {
  return /^[1-9A-HJ-NP-Za-km-z]+$/.test(value);
}
