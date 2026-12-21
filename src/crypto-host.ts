/**
 * Opt-in host-side OpenSSL cryptographic primitives (`node:crypto`).
 *
 * Kept strictly separate from `src/sdk.ts` so `stream-plugin-engine/sdk`
 * stays 100% pure JS with zero Node dependencies. Hosts that opt in via
 * `new PluginRuntime({ enableNativeCrypto: true })` expose these bounded
 * helpers as `context.crypto` — beating SkyStream's native AES offload
 * with AES-128/192/256-CBC/CTR, SHA-256, HMAC-SHA-256, PBKDF2-SHA-256,
 * and UTF-8 Base64 at OpenSSL speed.
 *
 * Default is OFF so the default plugin context surface stays unchanged.
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  pbkdf2Sync,
  timingSafeEqual,
} from "node:crypto";

export const HOST_CRYPTO_LIMITS = {
  /** Max plaintext/ciphertext/message input size (1 MiB). */
  maxInputBytes: 1024 * 1024,
  /** Max PBKDF2 iteration count. */
  maxPbkdf2Iterations: 100_000,
  /** Max PBKDF2 derived key size (bytes). */
  maxDerivedBytes: 128,
} as const;

export const CRYPTO_ERROR_CODES = [
  "CRYPTO_INVALID_INPUT",
  "CRYPTO_INPUT_TOO_LARGE",
  "CRYPTO_OPERATION_FAILED",
] as const;

export type CryptoErrorCode = (typeof CRYPTO_ERROR_CODES)[number];

export class CryptoError extends Error {
  readonly code: CryptoErrorCode;

  constructor(code: CryptoErrorCode, message: string) {
    super(message);
    this.name = "CryptoError";
    this.code = code;
  }
}

export interface PluginCryptoSurface {
  sha256(text: string): string;
  hmacSha256(key: string, message: string): string;
  aesCbcEncrypt(keyHex: string, ivHex: string, plaintextUtf8: string): string;
  aesCbcDecrypt(keyHex: string, ivHex: string, ciphertextHex: string): string;
  aesCtrCrypt(keyHex: string, counterHex: string, inputHex: string): string;
  pbkdf2Sha256(
    password: string,
    salt: string,
    iterations: number,
    keyLenBytes: number,
  ): string;
  base64Encode(text: string): string;
  base64Decode(input: string): string;
  constantTimeEqual(a: string, b: string): boolean;
}

const HEX_RE = /^(?:[0-9a-fA-F]{2})*$/;

function assertBoundedUtf8(value: unknown, field: string): string {
  if (typeof value !== "string") {
    throw new CryptoError("CRYPTO_INVALID_INPUT", `${field} must be a string`);
  }
  if (Buffer.byteLength(value, "utf8") > HOST_CRYPTO_LIMITS.maxInputBytes) {
    throw new CryptoError(
      "CRYPTO_INPUT_TOO_LARGE",
      `${field} exceeds ${HOST_CRYPTO_LIMITS.maxInputBytes} bytes`,
    );
  }
  return value;
}

function parseHex(value: unknown, field: string, exactBytes?: number): Buffer {
  if (typeof value !== "string" || !HEX_RE.test(value)) {
    throw new CryptoError("CRYPTO_INVALID_INPUT", `${field} must be valid hex`);
  }
  const byteLen = value.length / 2;
  if (byteLen > HOST_CRYPTO_LIMITS.maxInputBytes) {
    throw new CryptoError(
      "CRYPTO_INPUT_TOO_LARGE",
      `${field} exceeds ${HOST_CRYPTO_LIMITS.maxInputBytes} bytes`,
    );
  }
  if (exactBytes !== undefined && byteLen !== exactBytes) {
    throw new CryptoError(
      "CRYPTO_INVALID_INPUT",
      `${field} must be exactly ${exactBytes} bytes`,
    );
  }
  return Buffer.from(value, "hex");
}

function aesAlgorithm(keyLen: number, mode: "cbc" | "ctr"): string {
  if (keyLen === 16) return `aes-128-${mode}`;
  if (keyLen === 24) return `aes-192-${mode}`;
  if (keyLen === 32) return `aes-256-${mode}`;
  throw new CryptoError(
    "CRYPTO_INVALID_INPUT",
    "AES key must be 16, 24, or 32 bytes (128, 192, or 256 bits)",
  );
}

export function nativeSha256Hex(text: string): string {
  const input = assertBoundedUtf8(text, "text");
  return createHash("sha256").update(input, "utf8").digest("hex");
}

export function nativeHmacSha256Hex(key: string, message: string): string {
  const k = assertBoundedUtf8(key, "key");
  const m = assertBoundedUtf8(message, "message");
  return createHmac("sha256", k).update(m, "utf8").digest("hex");
}

export function nativeAesCbcEncryptHex(
  keyHex: string,
  ivHex: string,
  plaintextUtf8: string,
): string {
  const key = parseHex(keyHex, "keyHex");
  const iv = parseHex(ivHex, "ivHex", 16);
  const pt = assertBoundedUtf8(plaintextUtf8, "plaintext");
  try {
    const cipher = createCipheriv(aesAlgorithm(key.byteLength, "cbc"), key, iv);
    return Buffer.concat([cipher.update(pt, "utf8"), cipher.final()]).toString("hex");
  } catch (err) {
    if (err instanceof CryptoError) throw err;
    throw new CryptoError("CRYPTO_OPERATION_FAILED", "AES-CBC encryption failed");
  }
}

export function nativeAesCbcDecryptHex(
  keyHex: string,
  ivHex: string,
  ciphertextHex: string,
): string {
  const key = parseHex(keyHex, "keyHex");
  const iv = parseHex(ivHex, "ivHex", 16);
  const ct = parseHex(ciphertextHex, "ciphertextHex");
  if (ct.byteLength === 0 || ct.byteLength % 16 !== 0) {
    throw new CryptoError(
      "CRYPTO_INVALID_INPUT",
      "ciphertextHex length must be a positive multiple of 16 bytes",
    );
  }
  try {
    const decipher = createDecipheriv(aesAlgorithm(key.byteLength, "cbc"), key, iv);
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
  } catch (err) {
    if (err instanceof CryptoError) throw err;
    throw new CryptoError("CRYPTO_OPERATION_FAILED", "AES-CBC decryption failed");
  }
}

export function nativeAesCtrCryptHex(
  keyHex: string,
  counterHex: string,
  inputHex: string,
): string {
  const key = parseHex(keyHex, "keyHex");
  const counter = parseHex(counterHex, "counterHex", 16);
  const input = parseHex(inputHex, "inputHex");
  try {
    const cipher = createCipheriv(aesAlgorithm(key.byteLength, "ctr"), key, counter);
    return Buffer.concat([cipher.update(input), cipher.final()]).toString("hex");
  } catch (err) {
    if (err instanceof CryptoError) throw err;
    throw new CryptoError("CRYPTO_OPERATION_FAILED", "AES-CTR operation failed");
  }
}

export function nativePbkdf2Sha256Hex(
  password: string,
  salt: string,
  iterations: number,
  keyLenBytes: number,
): string {
  const pw = assertBoundedUtf8(password, "password");
  const st = assertBoundedUtf8(salt, "salt");
  if (
    typeof iterations !== "number" ||
    !Number.isInteger(iterations) ||
    iterations < 1 ||
    iterations > HOST_CRYPTO_LIMITS.maxPbkdf2Iterations
  ) {
    throw new CryptoError(
      "CRYPTO_INVALID_INPUT",
      `iterations must be an integer between 1 and ${HOST_CRYPTO_LIMITS.maxPbkdf2Iterations}`,
    );
  }
  if (
    typeof keyLenBytes !== "number" ||
    !Number.isInteger(keyLenBytes) ||
    keyLenBytes < 1 ||
    keyLenBytes > HOST_CRYPTO_LIMITS.maxDerivedBytes
  ) {
    throw new CryptoError(
      "CRYPTO_INVALID_INPUT",
      `keyLenBytes must be an integer between 1 and ${HOST_CRYPTO_LIMITS.maxDerivedBytes}`,
    );
  }
  return pbkdf2Sync(pw, st, iterations, keyLenBytes, "sha256").toString("hex");
}

export function nativeBase64Encode(text: string): string {
  const input = assertBoundedUtf8(text, "text");
  return Buffer.from(input, "utf8").toString("base64");
}

export function nativeBase64Decode(input: string): string {
  const cleaned = assertBoundedUtf8(input, "input")
    .replace(/[\r\n\s]+/g, "")
    .replace(/-/g, "+")
    .replace(/_/g, "/");
  return Buffer.from(cleaned, "base64").toString("utf8");
}

export function nativeConstantTimeEqual(a: string, b: string): boolean {
  const left = Buffer.from(assertBoundedUtf8(a, "a"), "utf8");
  const right = Buffer.from(assertBoundedUtf8(b, "b"), "utf8");
  if (left.byteLength !== right.byteLength) return false;
  return timingSafeEqual(left, right);
}
