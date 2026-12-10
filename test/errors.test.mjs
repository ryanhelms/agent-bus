import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  BusError,
  ERROR_CATEGORIES,
  ERROR_CODES,
  classifyError,
  isRetryableError,
} from '../lib/errors.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');

function walkMjs(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'vendor') continue;
      walkMjs(full, out);
    } else if (entry.name.endsWith('.mjs')) {
      out.push(full);
    }
  }
  return out;
}

describe('canonical error taxonomy (lib/errors.mjs)', () => {
  it('preserves full BusError backwards compatibility and attaches read-only metadata', () => {
    const plain = new BusError('not_found', 'missing item');
    assert.ok(plain instanceof Error);
    assert.ok(plain instanceof BusError);
    assert.equal(plain.name, 'BusError');
    assert.equal(plain.code, 'not_found');
    assert.equal(plain.message, 'missing item');
    assert.equal('details' in plain, false);
    assert.equal(plain.category, 'not_found');
    assert.equal(plain.retryable, false);
    assert.equal(plain.cliExit, 1);
    assert.equal(plain.mcpCode, -32000);

    const withDetails = new BusError('usage', 'bad flag', { flag: '--limit' });
    assert.deepEqual(withDetails.details, { flag: '--limit' });
    assert.equal(withDetails.category, 'usage');
    assert.equal(withDetails.retryable, false);
    assert.equal(withDetails.cliExit, 2);
    assert.equal(withDetails.mcpCode, -32602);

    assert.throws(() => {
      plain.retryable = true;
    }, TypeError);
    assert.throws(() => {
      plain.category = 'transient';
    }, TypeError);
    assert.throws(() => {
      plain.cliExit = 99;
    }, TypeError);
    assert.throws(() => {
      plain.mcpCode = 0;
    }, TypeError);
  });

  it('freezes ERROR_CATEGORIES, ERROR_CODES, and every catalog entry with valid metadata', () => {
    assert.ok(Object.isFrozen(ERROR_CATEGORIES));
    assert.ok(Object.isFrozen(ERROR_CODES));
    const categorySet = new Set(ERROR_CATEGORIES);
    for (const expected of [
      'usage',
      'config',
      'auth',
      'policy',
      'not_found',
      'conflict',
      'transient',
      'protocol',
      'envelope',
      'extension',
      'internal',
    ]) {
      assert.ok(categorySet.has(expected), `missing category ${expected}`);
    }

    const entries = Object.entries(ERROR_CODES);
    assert.ok(entries.length >= 150, `expected catalog of codebase codes, got ${entries.length}`);
    for (const [key, info] of entries) {
      assert.ok(Object.isFrozen(info), `${key} metadata must be frozen`);
      assert.equal(info.code, key);
      assert.ok(categorySet.has(info.category), `${key} has invalid category ${info.category}`);
      assert.equal(typeof info.retryable, 'boolean');
      assert.ok(info.cliExit === 1 || info.cliExit === 2, `${key} cliExit must be 1 or 2`);
      assert.ok(Number.isInteger(info.mcpCode) && info.mcpCode < 0, `${key} mcpCode must be a negative integer`);
      if (info.category === 'usage') {
        assert.equal(info.cliExit, 2, `${key} usage error must exit 2`);
        assert.equal(info.mcpCode, -32602, `${key} usage error must use -32602`);
      }
    }
  });

  it('catalogs every literal BusError code thrown across lib/', () => {
    const missing = [];
    for (const file of walkMjs(path.join(ROOT, 'lib'))) {
      const text = fs.readFileSync(file, 'utf8');
      for (const match of text.matchAll(/new\s+BusError\(\s*['"]([a-z0-9_:-]+)['"]/g)) {
        const code = match[1];
        if (!Object.hasOwn(ERROR_CODES, code)) {
          missing.push(`${path.relative(ROOT, file)}:${code}`);
        }
      }
    }
    assert.deepEqual(missing, [], `uncataloged BusError codes: ${missing.join(', ')}`);
  });

  it('classifies permanent vs retryable BusError codes accurately', () => {
    const retryableCodes = [
      'network',
      'nats_unavailable',
      'rate_limited',
      'busy',
      'directory_busy',
      'directory_offline',
      'protocol_busy',
      'protocol_offline',
      'protocol_conflict',
      'protocol_revision',
      'protocol_stale',
      'stale_lease',
      'lease_held',
      'claim_lost',
      'delivery_failed',
      'extension_failed',
      'extension_unhealthy',
      'ack_signer_unknown',
    ];
    for (const code of retryableCodes) {
      const err = new BusError(code, 'retry me');
      assert.equal(err.retryable, true, `${code} should be retryable`);
      assert.equal(isRetryableError(err), true, `isRetryableError(${code})`);
    }

    const permanentCodes = [
      'too_large',
      'invalid_envelope',
      'invalid_text',
      'loop_limit',
      'secret_detected',
      'not_allowed',
      'forbidden',
      'bad_config',
      'bad_adapter',
      'bad_extension',
      'bad_store',
      'usage',
      'not_found',
      'no_room',
      'room_archived',
      'invalid_protocol',
      'protocol_rule',
      'protocol_rewind',
      'unsupported_protocol',
      'submission_conflict',
      'address_collision',
      'grant_bad_signature',
      'identity_binding',
    ];
    for (const code of permanentCodes) {
      const err = new BusError(code, 'do not retry');
      assert.equal(err.retryable, false, `${code} should not be retryable`);
      assert.equal(isRetryableError(err), false, `isRetryableError(${code})`);
    }
  });

  it('falls back safely for unknown custom BusError codes and prototype names', () => {
    const custom = new BusError('custom_future_code', 'unknown');
    assert.equal(custom.code, 'custom_future_code');
    assert.equal(custom.category, 'internal');
    assert.equal(custom.retryable, false);
    assert.equal(custom.cliExit, 1);
    assert.equal(custom.mcpCode, -32000);
    assert.deepEqual(classifyError(custom), {
      code: 'custom_future_code',
      category: 'internal',
      retryable: false,
      cliExit: 1,
      mcpCode: -32000,
    });

    const proto = new BusError('toString', 'prototype collision');
    assert.equal(proto.category, 'internal');
    assert.equal(proto.retryable, false);
  });

  it('classifies Node.js, HTTP, Abort/Timeout, and wrapped cause errors cleanly', () => {
    for (const code of ['ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'EAI_AGAIN', 'EPIPE', 'EBUSY', 'TIMEOUT', 'CONNECTION_CLOSED']) {
      const err = Object.assign(new Error(`node ${code}`), { code });
      const info = classifyError(err);
      assert.equal(info.code, code);
      assert.equal(info.category, 'transient');
      assert.equal(info.retryable, true);
      assert.equal(isRetryableError(err), true);
    }

    assert.equal(classifyError(Object.assign(new Error('missing'), { code: 'ENOENT' })).category, 'not_found');
    assert.equal(classifyError(Object.assign(new Error('denied'), { code: 'EACCES' })).category, 'auth');
    assert.equal(classifyError(Object.assign(new Error('exists'), { code: 'EEXIST' })).category, 'conflict');
    assert.equal(isRetryableError(Object.assign(new Error('missing'), { code: 'ENOENT' })), false);

    assert.equal(classifyError({ status: 429 }).retryable, true);
    assert.equal(classifyError({ statusCode: 503 }).retryable, true);
    assert.equal(classifyError({ status: 401 }).category, 'auth');
    assert.equal(classifyError({ status: 404 }).category, 'not_found');
    assert.equal(classifyError({ status: 409 }).category, 'conflict');
    assert.equal(classifyError({ status: 400 }).cliExit, 2);

    const abortErr = Object.assign(new Error('aborted'), { name: 'AbortError' });
    assert.equal(classifyError(abortErr).category, 'transient');
    assert.equal(isRetryableError(abortErr), true);

    const wrapped = new TypeError('request failed', {
      cause: Object.assign(new Error('connect failed'), { code: 'ECONNREFUSED' }),
    });
    assert.equal(classifyError(wrapped).code, 'ECONNREFUSED');
    assert.equal(isRetryableError(wrapped), true);

    // Cycle-safe cause traversal
    const cyclic = new Error('loop');
    cyclic.cause = cyclic;
    assert.equal(classifyError(cyclic).category, 'internal');
    assert.equal(isRetryableError(cyclic), false);

    assert.equal(classifyError({ code: 'rate_limited' }), ERROR_CODES.rate_limited);
    assert.equal(classifyError(null).category, 'internal');
    assert.equal(classifyError(undefined).retryable, false);
    assert.equal(classifyError('boom').category, 'internal');
  });
});
