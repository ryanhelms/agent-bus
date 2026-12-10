import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { FileState } from '../lib/state.mjs';
import { KVState } from '../lib/mailbox.mjs';
import { RecordSink } from '../lib/records.mjs';
import { KVRecordSink } from '../lib/mailbox-records.mjs';
import {
  STATE_STORE_METHODS,
  STATE_STORE_OPTIONAL_METHODS,
  StateStore,
  checkStateStore,
  RECORD_SINK_METHODS as STATE_REEXPORT_RECORD_SINK_METHODS,
  RecordSinkBase as StateReexportRecordSinkBase,
  checkRecordSink as stateReexportCheckRecordSink,
} from '../lib/state-base.mjs';
import {
  RECORD_SINK_METHODS,
  RECORD_SINK_OPTIONAL_METHODS,
  RecordSinkBase,
  checkRecordSink,
} from '../lib/record-sink-base.mjs';
import { SecretScrubber, createScrubber } from '../lib/secrets-scrubber.mjs';
import { forgetSecrets, registerSecret } from '../lib/secrets.mjs';
import {
  INSTRUCTION_LIMIT,
  extractProtocolYamlOrJson,
  normalizeBundleSource,
  parseProtocolMarkdown,
  renderProtocolMarkdown,
  verifyProtocolMarkdownRoundTrip,
} from '../lib/protocol-markdown.mjs';
import { validateBundle } from '../lib/protocol-bundle.mjs';

const cat = (...parts) => parts.join('');

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe('StateStore SPI (lib/state-base.mjs)', () => {
  it('validates real FileState and KVState instances without modifications', (t) => {
    const dir = makeTempDir(t, 'bus-state-spi-');
    const fileState = new FileState(dir);
    assert.equal(checkStateStore(fileState), fileState);

    const mockRows = {
      value: async () => null,
      set: async () => {},
      delete: async () => {},
      once: async () => true,
      change: async () => null,
      list: async () => [],
      leased: async (_k, fn) => fn(null, async () => {}),
    };
    const kvState = new KVState(mockRows, 'agent-a', fileState);
    assert.equal(checkStateStore(kvState), kvState);
  });

  it('validates async KVState-shaped mocks and complete StateStore subclasses', async () => {
    const kvMock = Object.fromEntries(STATE_STORE_METHODS.map((m) => [m, async () => null]));
    kvMock.compact = async () => ({ pruned: 0 });
    kvMock.health = async () => ({ ok: true });
    kvMock.close = async () => {};
    assert.equal(checkStateStore(kvMock), kvMock);

    class CustomStateStore extends StateStore {}
    for (const m of STATE_STORE_METHODS) {
      CustomStateStore.prototype[m] = async () => null;
    }
    const custom = new CustomStateStore();
    assert.equal(checkStateStore(custom, { requireSubclass: true }), custom);
    assert.deepEqual(await custom.health(), { ok: true });
    assert.equal(await custom.close(), undefined);
  });

  it('rejects incomplete StateStore subclasses, missing methods, and invalid optional members', async () => {
    class EmptyState extends StateStore {}
    const empty = new EmptyState();
    assert.throws(() => checkStateStore(empty), (err) => err.code === 'bad_store' && err.message.includes('floor'));
    await assert.rejects(() => empty.floor('a', 'local'), { code: 'bad_store' });
    assert.throws(() => empty.outbox('a'), { code: 'bad_store' });

    const partial = Object.fromEntries(STATE_STORE_METHODS.map((m) => [m, async () => null]));
    delete partial.mergeRoom;
    assert.throws(() => checkStateStore(partial), (err) => err.code === 'bad_store' && err.message.includes('mergeRoom'));

    const badOptional = Object.fromEntries(STATE_STORE_METHODS.map((m) => [m, async () => null]));
    badOptional.compact = 'not-a-function';
    assert.throws(() => checkStateStore(badOptional), (err) => err.code === 'bad_store' && err.message.includes('compact'));

    assert.throws(() => checkStateStore(null), { code: 'bad_store' });
    assert.throws(() => checkStateStore([]), { code: 'bad_store' });
    assert.throws(
      () => checkStateStore(Object.fromEntries(STATE_STORE_METHODS.map((m) => [m, () => {}])), { requireSubclass: true }),
      { code: 'bad_store' },
    );
    assert.ok(Object.isFrozen(STATE_STORE_METHODS));
    assert.ok(Object.isFrozen(STATE_STORE_OPTIONAL_METHODS));
  });
});

describe('RecordSinkBase SPI (lib/record-sink-base.mjs & lib/state-base.mjs)', () => {
  it('re-exports RecordSinkBase symbols identically from state-base.mjs', () => {
    assert.equal(STATE_REEXPORT_RECORD_SINK_METHODS, RECORD_SINK_METHODS);
    assert.equal(StateReexportRecordSinkBase, RecordSinkBase);
    assert.equal(stateReexportCheckRecordSink, checkRecordSink);
  });

  it('validates real RecordSink and KVRecordSink instances and custom subclasses', async (t) => {
    const dir = makeTempDir(t, 'bus-record-spi-');
    const fileSink = new RecordSink({ dir });
    assert.equal(checkRecordSink(fileSink), fileSink);

    const mockRows = {
      value: async () => null,
      set: async () => {},
      delete: async () => {},
      change: async () => null,
      list: async () => [],
    };
    const kvSink = new KVRecordSink(mockRows, {
      ticketPattern: '^[A-Z][A-Z0-9]+-[0-9]+$',
      now: () => new Date(),
      owner: 'agent-a',
    });
    assert.equal(checkRecordSink(kvSink), kvSink);

    class CustomSink extends RecordSinkBase {}
    for (const m of RECORD_SINK_METHODS) {
      CustomSink.prototype[m] = async () => null;
    }
    const custom = new CustomSink();
    assert.equal(checkRecordSink(custom, { requireSubclass: true }), custom);
    assert.deepEqual(await custom.health(), { ok: true });
    assert.equal(await custom.close(), undefined);
  });

  it('rejects incomplete RecordSinkBase subclasses and malformed optional members', async () => {
    class EmptySink extends RecordSinkBase {}
    const empty = new EmptySink();
    assert.throws(() => checkRecordSink(empty), (err) => err.code === 'bad_store' && err.message.includes('write'));
    await assert.rejects(() => empty.write({}), { code: 'bad_store' });
    assert.throws(() => empty.target({}), { code: 'bad_store' });

    const partial = Object.fromEntries(RECORD_SINK_METHODS.map((m) => [m, async () => null]));
    delete partial.claim;
    assert.throws(() => checkRecordSink(partial), (err) => err.code === 'bad_store' && err.message.includes('claim'));

    const badOptional = Object.fromEntries(RECORD_SINK_METHODS.map((m) => [m, async () => null]));
    badOptional.unresolvedIds = 42;
    assert.throws(() => checkRecordSink(badOptional), (err) => err.code === 'bad_store' && err.message.includes('unresolvedIds'));

    assert.throws(() => checkRecordSink(undefined), { code: 'bad_store' });
    assert.ok(Object.isFrozen(RECORD_SINK_METHODS));
    assert.ok(Object.isFrozen(RECORD_SINK_OPTIONAL_METHODS));
  });
});

describe('SecretScrubber additive strategy (lib/secrets-scrubber.mjs)', () => {
  it('always runs immutable baseline rules first and layers additive rules, fields, and redactor', () => {
    const ghToken = cat('gh', 'p_', 'a'.repeat(36));
    const corpToken = cat('CORP_TOK_', '1234567890ab');
    const runtimeSecret = cat('runtime-secret-', '77665544');

    const scrubber = createScrubber({
      extraRules: [['corp-token', /\bCORP_TOK_[a-z0-9]{12}\b/]],
      extraFields: ['corp_secret', 'ssn'],
      customRedactor: (text) => text.replace(/\bemp_\d{4}\b/g, '[redacted:emp]'),
    });
    assert.ok(scrubber instanceof SecretScrubber);
    assert.deepEqual(scrubber.extraRuleNames, ['corp-token']);
    assert.deepEqual(scrubber.extraFields, ['corp_secret', 'ssn']);

    registerSecret(runtimeSecret);
    try {
      const sample = `gh=${ghToken} corp=${corpToken} run=${runtimeSecret} emp=emp_4242`;
      const hits = scrubber.scan(sample);
      assert.ok(hits.includes('registered-secret'));
      assert.ok(hits.includes('github-token'));
      assert.ok(hits.includes('corp-token'));
      // Baseline rules precede additive rules
      assert.ok(hits.indexOf('github-token') < hits.indexOf('corp-token'));

      const fieldHits = scrubber.scanFields({
        a: ghToken,
        b: ['clean text', corpToken],
      });
      assert.deepEqual(fieldHits, [
        { field: 'a', rule: 'github-token' },
        { field: 'b', rule: 'corp-token' },
      ]);

      const scrubbed = scrubber.scrubText(sample);
      assert.ok(!scrubbed.includes(ghToken));
      assert.ok(!scrubbed.includes(corpToken));
      assert.ok(!scrubbed.includes(runtimeSecret));
      assert.ok(!scrubbed.includes('emp_4242'));
      assert.ok(scrubbed.includes('[redacted:github-token]'));
      assert.ok(scrubbed.includes('[redacted:corp-token]'));
      assert.ok(scrubbed.includes('[redacted:emp]'));

      const payload = {
        private_key: 'keep-out',
        corp_secret: { nested: 'hidden' },
        ssn: '111-22-3333',
        note: `leaked ${ghToken} and ${corpToken}`,
        tags: ['ok', 'id emp_9999'],
      };
      payload.self = payload;
      const clean = scrubber.redactDeep(payload);
      assert.equal(clean.private_key, '[redacted]');
      assert.equal(clean.corp_secret, '[redacted]');
      assert.equal(clean.ssn, '[redacted]');
      assert.ok(!clean.note.includes(ghToken));
      assert.ok(!clean.note.includes(corpToken));
      assert.equal(clean.tags[1], 'id [redacted:emp]');
      assert.equal(clean.self, '[circular]');
    } finally {
      forgetSecrets();
    }
  });

  it('catches throwing or non-string customRedactor without weakening baseline scrubbing', () => {
    const ghToken = cat('gh', 'p_', 'z'.repeat(36));
    const throwing = createScrubber({
      customRedactor: () => {
        throw new Error('redactor crashed');
      },
    });
    const out1 = throwing.scrubText(`secret ${ghToken}`);
    assert.ok(!out1.includes(ghToken));
    assert.ok(out1.includes('[redacted:github-token]'));

    const nonString = createScrubber({
      customRedactor: () => 12345,
    });
    const out2 = nonString.scrubText(`secret ${ghToken}`);
    assert.ok(!out2.includes(ghToken));
    assert.ok(out2.includes('[redacted:github-token]'));
  });

  it('rejects invalid custom rules, empty/zero-width regexes, invalid fields, and bad redactors', () => {
    assert.throws(() => createScrubber({ extraRules: 'bad' }), { code: 'bad_config' });
    assert.throws(() => createScrubber({ extraRules: [['x', 'not-a-regex']] }), { code: 'bad_config' });
    assert.throws(() => createScrubber({ extraRules: [['bad name', /foo/]] }), { code: 'bad_config' });
    assert.throws(() => createScrubber({ extraRules: [['empty', new RegExp('')]] }), { code: 'bad_config' });
    assert.throws(() => createScrubber({ extraRules: [['zero-width', /.*/]] }), { code: 'bad_config' });
    assert.throws(() => createScrubber({ extraRules: [['anchor', /^/]] }), { code: 'bad_config' });
    assert.throws(() => createScrubber({ extraFields: [''] }), { code: 'bad_config' });
    assert.throws(() => createScrubber({ extraFields: [123] }), { code: 'bad_config' });
    assert.throws(() => createScrubber({ customRedactor: 'nope' }), { code: 'bad_config' });
  });
});

describe('protocol-markdown codec and generic source provenance (lib/protocol-markdown.mjs)', () => {
  it('normalizes both legacy Confluence and generic source provenance', () => {
    assert.equal(normalizeBundleSource(undefined), undefined);

    const legacy = normalizeBundleSource({ page_id: '32538625', page_version: 4, title: '  Team Protocol  ' });
    assert.deepEqual(legacy, { page_id: '32538625', page_version: 4, title: 'Team Protocol' });

    const gitSource = normalizeBundleSource({
      type: 'git',
      ref: 'protocols/team.md',
      version: 'a1b2c3d4',
      title: 'Team Protocol',
    });
    assert.deepEqual(gitSource, {
      type: 'git',
      ref: 'protocols/team.md',
      version: 'a1b2c3d4',
      title: 'Team Protocol',
    });

    const numericVersion = normalizeBundleSource({
      type: 'markdown',
      ref: 'protocol.md',
      version: 3,
      title: 'Local Protocol',
    });
    assert.deepEqual(numericVersion, {
      type: 'markdown',
      ref: 'protocol.md',
      version: 3,
      title: 'Local Protocol',
    });

    assert.throws(() => normalizeBundleSource(null), { code: 'invalid_protocol' });
    assert.throws(() => normalizeBundleSource([]), { code: 'invalid_protocol' });
    assert.throws(() => normalizeBundleSource({ type: 'INVALID!', ref: 'a', version: 1, title: 'T' }), { code: 'invalid_protocol' });
    assert.throws(() => normalizeBundleSource({ type: 'git', ref: '', version: 1, title: 'T' }), { code: 'invalid_protocol' });
    assert.throws(() => normalizeBundleSource({ type: 'git', ref: 'a', version: 0, title: 'T' }), { code: 'invalid_protocol' });
    assert.throws(() => normalizeBundleSource({ type: 'git', ref: 'a', version: 1, title: 'T', extra: true }), { code: 'invalid_protocol' });
    assert.throws(() => normalizeBundleSource({ page_id: 'abc', page_version: 1, title: 'T' }), { code: 'invalid_protocol' });
    assert.throws(() => normalizeBundleSource({ page_id: '12', page_version: 0, title: 'T' }), { code: 'invalid_protocol' });
  });

  it('extracts and parses both JSON and YAML rules blocks cleanly', () => {
    const yamlDoc = [
      '# Team Coordination',
      '',
      'Workers post evidence before closing.',
      '',
      '## Agent Bus rules',
      '',
      '```yaml',
      '# Protocol settings',
      'id: team-yaml-v1',
      'allow_other_markers: false',
      'capabilities:',
      '  - message-rules-v1',
      '  - instructions-v1',
      '  - routes-v1',
      'routes: [nats, slack]',
      'fields:',
      '  severity:',
      '    type: string',
      '    enum: [low, high]',
      '  priority:',
      '    type: integer',
      '    enum:',
      '      - 1',
      '      - 2',
      'rules:',
      '  HANDOFF:',
      '    required:',
      '      - body',
      '      - fields.severity',
      '    needs: ack',
      '  PROGRESS:',
      '    required: [body]',
      '    states: [queued, running, pass]',
      '```',
      '',
      '## Notes',
      '',
      'Keep updates brief.',
    ].join('\n');

    const extracted = extractProtocolYamlOrJson(yamlDoc);
    assert.equal(extracted.format, 'yaml');
    assert.equal(extracted.has_rules_block, true);
    assert.ok(!extracted.instructions.includes('Agent Bus rules'));
    assert.match(extracted.instructions, /Workers post evidence before closing\.\n\n## Notes/);

    const source = { type: 'git', ref: 'docs/protocol.md', version: 'v1.0.0', title: 'Team Coordination' };
    const parsed = parseProtocolMarkdown(yamlDoc, { source });
    assert.equal(parsed.bundle.id, 'team-yaml-v1');
    assert.equal(parsed.bundle.title, 'Team Coordination');
    assert.equal(parsed.bundle.allow_other_markers, false);
    assert.deepEqual(parsed.bundle.routes, ['nats', 'slack']);
    assert.deepEqual(parsed.bundle.fields, {
      severity: { type: 'string', enum: ['low', 'high'] },
      priority: { type: 'integer', enum: [1, 2] },
    });
    assert.deepEqual(parsed.bundle.rules.HANDOFF, { required: ['body', 'fields.severity'], needs: 'ack' });
    assert.deepEqual(parsed.bundle.source, source);
    assert.equal(parsed.rule_count, 2);
    assert.match(parsed.digest, /^[a-f0-9]{64}$/);
  });

  it('ignores nested fences and refuses malformed blocks, duplicates, unknown keys, and oversized prose', () => {
    const nested = 'Intro\n\n## Agent Bus rules\n\n~~~text\n```json\n{"rules":{}}\n```\n~~~\n';
    assert.equal(extractProtocolYamlOrJson(nested).has_rules_block, false);

    const tagged = 'Intro\n\n## Custom Heading\n\n```agent-bus-protocol\n{"rules":{"BLOCKED":{"required":["body"]}}}\n```\n';
    assert.deepEqual(parseProtocolMarkdown(tagged, { title: 'Tagged' }).bundle.rules, {
      BLOCKED: { required: ['body'] },
    });

    const wrap = (tag, body) => `## Agent Bus rules\n\n\`\`\`${tag}\n${body}\n\`\`\`\n`;
    assert.throws(() => extractProtocolYamlOrJson(wrap('json', '{broken')), { code: 'invalid_protocol' });
    assert.throws(() => extractProtocolYamlOrJson(wrap('yaml', '\tbad: indent')), { code: 'invalid_protocol' });
    assert.throws(() => extractProtocolYamlOrJson(wrap('json', '{"source":{}}')), { code: 'invalid_protocol' });
    assert.throws(() => extractProtocolYamlOrJson(wrap('json', '{}') + '\n' + wrap('json', '{}')), { code: 'invalid_protocol' });
    assert.throws(
      () => extractProtocolYamlOrJson('## Agent Bus backup\n\na\n\n## Agent Bus backup\n\nb'),
      { code: 'invalid_protocol' },
    );
    assert.throws(
      () => parseProtocolMarkdown('x'.repeat(INSTRUCTION_LIMIT + 1), { title: 'Huge' }),
      { code: 'invalid_protocol' },
    );
  });

  it('renders and round-trip verifies bundles with both generic and legacy sources and tricky backticks', () => {
    const genericSource = { type: 'git', ref: 'protocol.md', version: 'deadbeef', title: 'Generic' };
    const bundle = {
      ...validateBundle({
        schema: 1,
        id: 'tricky-proto',
        title: 'Tricky Protocol',
        instructions: 'Use ```` four ticks ```` and:\n\n```sh\n## Agent Bus rules\n```',
        capabilities: ['message-rules-v1', 'instructions-v1', 'routes-v1'],
        allow_other_markers: false,
        fields: { note: { type: 'string', enum: ['a```b'] } },
        rules: { BLOCKED: { required: ['body'], needs: 'answer' } },
        routes: ['nats'],
      }),
      source: genericSource,
    };

    const rendered = renderProtocolMarkdown(bundle, {
      revision: 'a'.repeat(64),
      sequence: 5,
      actor: 'publisher',
      at: '2026-12-10T00:00:00.000Z',
    });
    assert.match(rendered.markdown, /## Agent Bus rules/);
    assert.match(rendered.markdown, /## Agent Bus backup/);
    assert.equal(rendered.sequence, 5);
    assert.ok(rendered.bytes > 0);

    const check = verifyProtocolMarkdownRoundTrip(bundle, rendered.markdown);
    assert.equal(check.ok, true);
    assert.deepEqual(check.backup.imported_from, genericSource);
    assert.equal(check.backup.published_by, 'publisher');

    // Accepts a registry head object directly
    const headRendered = renderProtocolMarkdown({
      bundle,
      revision: 'b'.repeat(64),
      sequence: 6,
      digest: 'c'.repeat(64),
      actor: 'admin',
      at: '2026-12-10T01:00:00.000Z',
    });
    assert.equal(headRendered.revision, 'b'.repeat(64));

    // Refuses text with conflicting backup heading that breaks round-trip
    const clashing = validateBundle({
      schema: 1,
      id: 'clash',
      title: 'Clash',
      instructions: 'Intro\n\n## Agent Bus backup\n\nConflicting user notes.',
      capabilities: [],
      allow_other_markers: true,
      fields: {},
      rules: {},
    });
    assert.throws(() => renderProtocolMarkdown(clashing), { code: 'invalid_protocol' });
  });

  it('ships public TypeScript declarations covering all 5 SDK entrypoints', () => {
    const dtsPath = path.resolve(import.meta.dirname, '..', 'types', 'agent-bus.d.ts');
    const dts = fs.readFileSync(dtsPath, 'utf8');
    for (const mod of [
      "declare module 'agent-bus'",
      "declare module 'agent-bus/adapters'",
      "declare module 'agent-bus/extensions'",
      "declare module 'agent-bus/protocol'",
      "declare module 'agent-bus/testing'",
    ]) {
      assert.ok(dts.includes(mod), `missing ${mod}`);
    }
    for (const sym of [
      'interface Envelope',
      'class BusError',
      'interface ErrorCodeInfo',
      'class Router',
      'class Adapter',
      'interface AdapterCapabilities',
      'class BackboneExtension',
      'interface ExtensionCapabilities',
      'class ExtensionHost',
      'interface BusEvent',
      'class BusEventBus',
      'class TypeRegistry',
      'interface StateStore',
      'interface RecordSink',
      'class ProtocolStore',
      'class ProtocolSource',
      'class InterceptorPipeline',
      'function createBus',
    ]) {
      assert.ok(dts.includes(sym), `missing symbol declaration: ${sym}`);
    }
  });
});
