import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { scan } from '../lib/secrets.mjs';

// Fixtures are assembled at run time so this file contains no secret-shaped string.
const cat = (...p) => p.join('');
const fixtures = {
  'private-key': cat('-----BEGIN RSA ', 'PRIVATE KEY-----\nabc'),
  'github-token': cat('gh', 'p_', 'a'.repeat(36)),
  'slack-token': cat('xo', 'xb-', '1234567890-abcdefghij'),
  'aws-access-key': cat('AK', 'IA', 'ABCDEFGHIJKLMNOP'),
  'google-api-key': cat('AI', 'za', 'x'.repeat(35)),
  'llm-api-key': cat('sk', '-ant-', 'a'.repeat(30)),
  jwt: cat('ey', 'J', 'a'.repeat(12), '.ey', 'J', 'b'.repeat(12), '.', 'c'.repeat(12)),
  'bearer-token': cat('Authorization: Bear', 'er ', 'q'.repeat(30)),
  'url-credentials': cat('https://user', ':pass', 'word1@host.example'),
  'cloud-account-key': cat('Account', 'Key=', 'A'.repeat(30)),
  'credential-assignment': cat('pass', 'word = ', 'hunter2hunter2'),
};

describe('secret scan', () => {
  for (const [rule, text] of Object.entries(fixtures)) {
    it(`finds ${rule}`, () => assert.ok(scan(`please use ${text} for it`).includes(rule), `${rule} not found`));
  }
  it('passes ordinary text, tickets, links and placeholders', () => {
    for (const ok of ['PROJ-1 is ready for review', 'see https://example.test/path?q=1', 'the token is stored in the secret store', 'token = <redacted>', 'password: ${PASSWORD}', 'run ./agent-bus send agent-b ACK PROJ-1']) {
      assert.deepEqual(scan(ok), [], ok);
    }
  });
  it('names the rule, never the match', () => {
    const hits = scan(fixtures['github-token']);
    assert.ok(hits.every((h) => !h.includes('ghp')));
  });
});
