import crypto from 'node:crypto';
import { FakeAdapter } from '../../lib/adapters/fake.mjs';
import { BusError } from '../../lib/errors.mjs';

/**
 * A test-only provider with nothing in common with Slack: different names, kinds and scope. One
 * credential is per-agent and minted for each agent (`mint`), one is a shared certificate. It lets a
 * test prove the enrollment core works for a provider it was not written for.
 */
export const ENV_ROLE = 'TEST_VAULT_ROLE_KEY';
export const ENV_CA = 'TEST_VAULT_CA_CERT';

export class VaultAdapter extends FakeAdapter {
  constructor(opts = {}) {
    super({ name: 'vault', ...opts });
    this.minted = [];
    this.revoked = [];
  }

  credentialSpec() {
    return [
      { name: 'ROLE_KEY', kind: 'key', env: ENV_ROLE, required: true, scope: 'per-agent', description: 'a key minted for one agent' },
      { name: 'CA_CERT', kind: 'cert', env: ENV_CA, required: false, scope: 'shared', description: 'the certificate authority the vault is signed by' },
    ];
  }

  async issue(_who, source) {
    const credentials = {};
    const ca = source.get('CA_CERT');
    if (ca) credentials.CA_CERT = ca;
    return { credentials, config: { endpoint: 'https://vault.example.test', realm: 'lab' } };
  }

  async mint({ agent }) {
    const value = `vault-minted-${agent}-${crypto.randomBytes(12).toString('hex')}`;
    this.minted.push({ agent });
    return { credentials: { ROLE_KEY: value } };
  }

  async onEnroll({ agent, config }) {
    if (typeof config.endpoint !== 'string' || !/^https:\/\/[a-z0-9.-]+$/.test(config.endpoint)) throw new BusError('grant_malformed', 'vault config: bad endpoint');
    return { config: { endpoint: config.endpoint }, steps: [`Vault: ${agent} must reach ${config.endpoint}`] };
  }

  async onRevoke({ agent, credentials }) {
    this.revoked.push({ agent, credentials });
    return { rotate: credentials.includes('CA_CERT') ? ['CA_CERT'] : [], notes: [`Vault: revoke the key minted for ${agent}`] };
  }

  reopen() { return new VaultAdapter({ agent: this.agent, hub: this.hub, maxSize: this.maxSize, admins: this.admins, pollMs: this.pollMs }); }
}
