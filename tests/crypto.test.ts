import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  base32Decode,
  base32Encode,
  buildOtpAuthUri,
  decryptSecret,
  encryptSecret,
  generateRecoveryCodes,
  generateTotpSecret,
  hashPassword,
  hashRecoveryCode,
  normalizeRecoveryCode,
  totpAt,
  validatePassword,
  verifyPassword,
  verifyTotp,
} from '../src/server/crypto.js';

describe('encryption at rest', () => {
  const key = randomBytes(32);
  it('round-trips AES-256-GCM with AAD', () => {
    const blob = encryptSecret('cf-secret-token', key, 'cf-token:abc');
    expect(blob.ct).not.toContain('cf-secret-token');
    expect(decryptSecret(blob, key, 'cf-token:abc')).toBe('cf-secret-token');
  });
  it('rejects tampered ciphertext, wrong AAD and wrong key', () => {
    const blob = encryptSecret('cf-secret-token', key, 'cf-token:abc');
    expect(() => decryptSecret({ ...blob, ct: Buffer.from('tampered').toString('base64') }, key, 'cf-token:abc')).toThrow();
    expect(() => decryptSecret(blob, key, 'cf-token:other')).toThrow();
    expect(() => decryptSecret(blob, randomBytes(32), 'cf-token:abc')).toThrow();
  });
  it('uses unique IVs', () => {
    const a = encryptSecret('same', key, 'a');
    const b = encryptSecret('same', key, 'a');
    expect(a.iv).not.toBe(b.iv);
    expect(a.ct).not.toBe(b.ct);
  });
});

describe('passwords', () => {
  it('hashes with Argon2id and verifies', async () => {
    const hash = await hashPassword('Correct-Horse-Battery-9!');
    expect(hash.startsWith('$argon2id$')).toBe(true);
    expect(await verifyPassword(hash, 'Correct-Horse-Battery-9!')).toBe(true);
    expect(await verifyPassword(hash, 'wrong')).toBe(false);
  });
  it('enforces a strong password policy', () => {
    expect(validatePassword('short').valid).toBe(false);
    expect(validatePassword('alllowercaseletters').valid).toBe(false);
    expect(validatePassword('Str0ng-Password-2026!').valid).toBe(true);
  });
});

describe('TOTP (RFC 6238)', () => {
  const rfcSecret = base32Encode(Buffer.from('12345678901234567890', 'ascii'));
  it('matches the RFC test vector truncated to six digits', () => {
    expect(totpAt(rfcSecret, Math.floor(59 / 30))).toBe('287082');
  });
  it('accepts adjacent time steps and rejects invalid codes', () => {
    const secret = generateTotpSecret();
    const now = 1_800_000_000_000;
    const step = Math.floor(now / 30_000);
    expect(verifyTotp(secret, totpAt(secret, step), now).valid).toBe(true);
    expect(verifyTotp(secret, totpAt(secret, step + 1), now).valid).toBe(true);
    expect(verifyTotp(secret, totpAt(secret, step - 1), now).valid).toBe(true);
    expect(verifyTotp(secret, totpAt(secret, step + 2), now).valid).toBe(false);
    expect(verifyTotp(secret, 'abcdef', now).valid).toBe(false);
  });
  it('round-trips base32 and builds a valid otpauth URI', () => {
    const buf = randomBytes(20);
    expect(base32Decode(base32Encode(buf)).equals(buf)).toBe(true);
    const uri = new URL(buildOtpAuthUri('TempoDNS', 'admin', 'ABC'));
    expect(uri.protocol).toBe('otpauth:');
    expect(uri.searchParams.get('issuer')).toBe('TempoDNS');
    expect(uri.searchParams.get('period')).toBe('30');
  });
});

describe('recovery codes', () => {
  it('generates unique high-entropy codes with hash normalisation', () => {
    const codes = generateRecoveryCodes();
    expect(new Set(codes).size).toBe(8);
    for (const code of codes) expect(code).toMatch(/^[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}$/);
    expect(normalizeRecoveryCode(codes[0].toLowerCase().replace(/-/g, ' '))).toBe(codes[0].replace(/-/g, ''));
    expect(hashRecoveryCode(codes[0])).toBe(hashRecoveryCode(codes[0].replace(/-/g, '').toLowerCase()));
    expect(hashRecoveryCode(codes[0])).not.toBe(hashRecoveryCode(codes[1]));
  });
});
