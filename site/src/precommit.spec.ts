import { describe, expect, it } from 'vitest';
import { evaluateStagedDocsParity } from '../scripts/check-docs-precommit.mjs';

describe('check-docs-precommit', () => {
  it('blocks staged public plugin code when no docs/ or plugin.site.json changes are staged', () => {
    const res = evaluateStagedDocsParity(['src/cli.ts', 'skills/deploy/SKILL.md']);
    expect(res.missingDocsParity).toBe(true);
    expect(res.publicCodeFiles).toEqual(['src/cli.ts', 'skills/deploy/SKILL.md']);
    expect(res.docsFiles).toEqual([]);
  });

  it('passes when public plugin code is accompanied by docs/ or site/plugin.site.json updates', () => {
    const withDocs = evaluateStagedDocsParity(['cmd/bus/main.go', 'docs/architecture/runtime.md', 'docs/log.md']);
    expect(withDocs.missingDocsParity).toBe(false);
    expect(withDocs.needsDocsValidation).toBe(true);

    const withSiteJson = evaluateStagedDocsParity(['.claude-plugin/plugin.json', 'site/plugin.site.json']);
    expect(withSiteJson.missingDocsParity).toBe(false);
    expect(withSiteJson.needsDocsValidation).toBe(true);
  });

  it('allows test-only and site-only UI commits without flagging plugin docs parity', () => {
    const testOnly = evaluateStagedDocsParity(['tests/runtime.test.ts', 'cmd/bus/main_test.go', 'site/src/App.tsx']);
    expect(testOnly.missingDocsParity).toBe(false);
    expect(testOnly.publicCodeFiles).toEqual([]);
  });

  it('supports explicit DOCS_SYNC_OK=1 acknowledgment for internal refactors and flags rulebook changes', () => {
    const bypassed = evaluateStagedDocsParity(['internal/cache.go', '.rules/config.json'], { docsSyncOk: true });
    expect(bypassed.missingDocsParity).toBe(false);
    expect(bypassed.bypassed).toBe(true);
    expect(bypassed.needsRulebookCheck).toBe(true);
  });
});
