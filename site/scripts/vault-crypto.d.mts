export declare const VAULT_FORMAT: string;
export declare const VAULT_CIPHER: string;
export declare const DEFAULT_AAD: string;

export interface VaultPayload {
  version: number;
  updatedAt: string;
  actionsSecrets: Record<string, string>;
  dependabotSecrets: Record<string, string>;
}

export interface VaultEnvelope {
  format: string;
  initialized: boolean;
  cipher: string;
  kdf: string;
  kdfParams?: { N: number; r: number; p: number; keyLen: number };
  aad: string;
  updatedAt?: string;
  secretNames?: { actions: string[]; dependabot: string[] };
  salt?: string;
  iv?: string;
  tag?: string;
  ciphertext?: string;
}

export declare function generateVaultKey(): string;
export declare function encryptVault(
  payload: Partial<VaultPayload>,
  key: string,
  options?: { aad?: string },
): VaultEnvelope;
export declare function validateVaultEnvelope(envelope: unknown): {
  ok: boolean;
  initialized: boolean;
  secretNames?: { actions: string[]; dependabot: string[] };
  errors: string[];
};
export declare function decryptVault(envelope: VaultEnvelope, key: string): VaultPayload;
