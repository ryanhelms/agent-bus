import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createEnvelope, parseText, problems, toText, validate } from '../lib/envelope.mjs';
import { DEFAULT_MARKERS } from '../lib/markers.mjs';

const base = { from: 'agent-a', to: 'agent-b', marker: 'HANDOFF', subject: 'PROJ-1 fix the thing', body: 'details\nmore' };

describe('envelope', () => {
  it('fills defaults and freezes', () => {
    const e = createEnvelope(base);
    assert.match(e.id, /^[0-9a-f-]{36}$/);
    assert.equal(e.thread, 'PROJ-1');
    assert.equal(e.room, null);
    assert.equal(e.needs, 'none');
    assert.deepEqual(e.via, []);
    assert.equal(e.ttl, null);
    assert.ok(Object.isFrozen(e) && Object.isFrozen(e.refs));
    assert.throws(() => { e.body = 'x'; }, TypeError);
  });

  it('refuses bad fields, naming each problem', () => {
    const p = problems({ ...createEnvelope(base), from: 'a b', needs: 'maybe', ttl: -1, refs: ['has space'], subject: 'two\nlines' });
    assert.equal(p.length, 5);
    assert.throws(() => validate({ ...createEnvelope(base), marker: 'lower' }), (e) => e.code === 'invalid_envelope');
  });

  it('refuses a marker that is not configured', () => {
    assert.throws(() => createEnvelope({ ...base, marker: 'SHOUT' }, { markers: DEFAULT_MARKERS }), /not in the configured marker list/);
    assert.doesNotThrow(() => createEnvelope({ ...base, marker: 'SHOUT' }, { markers: [...DEFAULT_MARKERS, 'SHOUT'] }));
  });

  it('refuses a body that imitates the footer', () => {
    assert.throws(() => createEnvelope({ ...base, body: 'x\nbus-meta: {"id":"x"}' }), /bus-meta/);
  });

  it('round trips through the text form, including every field', () => {
    const e = createEnvelope({ ...base, room: 'work-proj-1', thread: 'T-1', refs: ['https://example.test/a'], reply_to: 'abc', needs: 'answer', ttl: 3600, via: ['local'] });
    const text = toText(e);
    assert.equal(text.split('\n')[0], 'agent-a: HANDOFF PROJ-1 fix the thing');
    assert.deepEqual({ ...parseText(text) }, { ...e });
  });

  it('parses a marker that has a space, and a hand-written message', () => {
    const e = parseText('agent-a: PROTOCOL CHANGE PROJ-1 new rule\nplease re-read', { defaults: { to: 'agent-b' } });
    assert.equal(e.marker, 'PROTOCOL CHANGE');
    assert.equal(e.subject, 'PROJ-1 new rule');
    assert.equal(e.body, 'please re-read');
    assert.equal(e.thread, 'PROJ-1');
    const again = parseText('agent-a: PROTOCOL CHANGE PROJ-1 new rule\nplease re-read', { defaults: { to: 'agent-b' } });
    assert.equal(again.id, e.id, 'the same hand-written text always has the same id, so a repeat dedupes');
    assert.match(e.id, /^h-/);
  });

  it('the short footer carries only the id', () => {
    const e = createEnvelope(base);
    const text = toText(e, { meta: 'id' });
    assert.ok(text.endsWith(`bus-id: ${e.id}`));
    assert.equal(parseText(text, { defaults: { to: 'agent-b' } }).id, e.id);
    assert.equal(toText(e, { meta: false }), 'agent-a: HANDOFF PROJ-1 fix the thing\ndetails\nmore');
  });

  it('rejects text with no marker, or with no recipient', () => {
    assert.throws(() => parseText('agent-a: hello there', { defaults: { to: 'agent-b' } }), (e) => e.code === 'invalid_text');
    assert.throws(() => parseText('agent-a: ACK PROJ-1'), /no recipient/);
  });

  it('rejects non-object bus-meta lines and overlong via arrays or markers', () => {
    assert.throws(
      () => parseText('agent-a: ACK PROJ-1\nhello\n\nbus-meta: []', { defaults: { to: 'agent-b' } }),
      (e) => e.code === 'invalid_envelope',
    );
    assert.throws(
      () => createEnvelope({ from: 'agent-a', to: 'agent-b', marker: 'ACK', subject: 'PROJ-1', via: Array.from({ length: 33 }, (_, i) => `a${i}`) }),
      (e) => e.code === 'invalid_envelope',
    );
  });
});
