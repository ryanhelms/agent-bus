import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { validateDeployConfigAsync } from '../scripts/validate-deploy-config.mjs';
import docsBundle from 'virtual:plugin-docs';

describe('Canonical OKF 0.2 documentation contract', () => {
  it('compiles canonical docs/ into virtual:plugin-docs with SHA-256 digests and graph links', () => {
    expect(docsBundle.manifest.format).toBe('helms-docs/1');
    expect(docsBundle.manifest.okfVersion).toBe('0.2');
    expect(docsBundle.manifest.conceptCount).toBeGreaterThanOrEqual(1);
    expect(docsBundle.manifest.digest).toMatch(/^sha256:[a-f0-9]{64}$/);
  });

  it('passes async deploy + OKF 0.2 + loose-doc hygiene validation cleanly', async () => {
    const deployCfg = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'deploy.config.json'), 'utf8'));
    const res = await validateDeployConfigAsync({
      siteDir: process.cwd(),
      allowTemplate: deployCfg.configured !== true,
      skipRulebook: true,
    });
    expect(res.ok, res.errors.join('\n')).toBe(true);
    const docsCheck = res.checks.find((c) => c.check === 'okf-docs');
    expect(docsCheck?.ok).toBe(true);
  });
});
