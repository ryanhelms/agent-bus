import { describe, expect, it } from 'vitest';
import { decryptVault, encryptVault, generateVaultKey, validateVaultEnvelope } from '../scripts/vault-crypto.mjs';

describe('Encrypted plugin-deploy-vault crypto helper', () => {
  it('encrypts and decrypts Actions + Dependabot secrets in memory without leaking plaintext', () => {
    const key = generateVaultKey();
    const envelope = encryptVault(
      {
        actionsSecrets: {
          CLOUDFLARE_API_TOKEN: 'cf_secret',
          CLOUDFLARE_ACCOUNT_ID: 'acct_123',
          PACKAGES_READ_TOKEN: 'ghp_pkg',
        },
        dependabotSecrets: {
          PACKAGES_READ_TOKEN: 'ghp_pkg',
        },
      },
      key,
    );

    expect(validateVaultEnvelope(envelope).ok).toBe(true);
    expect(JSON.stringify(envelope)).not.toContain('cf_secret');
    expect(JSON.stringify(envelope)).not.toContain('ghp_pkg');

    const decoded = decryptVault(envelope, key);
    expect(decoded.actionsSecrets.CLOUDFLARE_API_TOKEN).toBe('cf_secret');
    expect(decoded.dependabotSecrets.PACKAGES_READ_TOKEN).toBe('ghp_pkg');
  });

  it('rejects wrong keys and tampered ciphertext', () => {
    const key = generateVaultKey();
    const envelope = encryptVault({ actionsSecrets: { CLOUDFLARE_API_TOKEN: 'abc' } }, key);
    expect(() => decryptVault(envelope, generateVaultKey())).toThrow();
    expect(() =>
      decryptVault({ ...envelope, ciphertext: Buffer.from('bad').toString('base64') }, key),
    ).toThrow();
  });
});
