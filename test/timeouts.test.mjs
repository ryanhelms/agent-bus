import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { FakeAdapter, FakeHub } from '../lib/adapters/fake.mjs';
import { routerFor } from './helpers/conformance.mjs';
import { parseLine } from '../lib/machine-line.mjs';

let dir;
let hub;
let t;
const now = () => new Date(t);
const R = (agent) => routerFor(new FakeAdapter({ agent, hub }), { dir, now });
const ask = (a, over = {}) => a.send({ to: 'agent-b', marker: 'QUESTION', subject: 'PROJ-1', body: 'which?', needs: 'answer', ttl: 600, thread: 'PROJ-1', ...over });

beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bus-timeouts-')); hub = new FakeHub(); t = Date.parse('2026-12-08T10:00:00Z'); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('timeouts: a needs=answer message whose ttl ran out with no ANSWER', () => {
  it('lists nothing before the ttl ends, then lists the message once', async () => {
    const a = R('agent-a');
    await ask(a);
    t += 599_000;
    assert.deepEqual((await a.timeouts()).timeouts, []);
    t += 2_000;
    const { timeouts } = await a.timeouts();
    assert.equal(timeouts.length, 1);
    assert.equal(timeouts[0].marker, 'QUESTION');
    assert.equal(timeouts[0].to, 'agent-b');
    assert.equal(timeouts[0].posted, false);
    assert.equal(hub.box('agent-b').inbox.filter((m) => m.envelope.marker === 'TIMEOUT').length, 0, 'listing sends nothing');
  });

  it('ignores a message with needs other than answer, and one with no ttl', async () => {
    const a = R('agent-a');
    await ask(a, { needs: 'ack' });
    await ask(a, { ttl: null });
    t += 3_600_000;
    assert.deepEqual((await a.timeouts()).timeouts, []);
  });

  it('an ANSWER whose reply_to is the id clears it, even if it arrives after the ttl', async () => {
    const a = R('agent-a'); const b = R('agent-b');
    await ask(a);
    const [{ envelope }] = (await b.receive()).messages;
    await b.send({ to: 'agent-a', marker: 'ANSWER', subject: 'PROJ-1', body: 'this one', reply_to: envelope.id, thread: 'PROJ-1' });
    t += 3_600_000;
    assert.deepEqual((await a.timeouts()).timeouts, []);
  });

  it('an ANSWER to a different message does not clear it', async () => {
    const a = R('agent-a'); const b = R('agent-b');
    await ask(a);
    await b.send({ to: 'agent-a', marker: 'ANSWER', subject: 'PROJ-2', body: 'other', thread: 'PROJ-2' });
    t += 3_600_000;
    assert.equal((await a.timeouts()).timeouts.length, 1);
  });

  it('post sends one TIMEOUT line per id and never repeats it', async () => {
    const a = R('agent-a'); const b = R('agent-b');
    const sentId = (await ask(a)).envelope.id;
    t += 3_600_000;
    const first = await a.timeouts({ post: true });
    assert.equal(first.timeouts[0].sent_now, true);
    const again = await a.timeouts({ post: true });
    assert.equal(again.timeouts[0].posted, true);
    assert.equal(again.timeouts[0].sent_now, undefined);
    const lines = (await b.receive()).messages.filter((m) => m.envelope.marker === 'TIMEOUT');
    assert.equal(lines.length, 1);
    assert.match(lines[0].envelope.body, /No answer after 60m/);
    assert.ok(!/\bre=|[0-9a-f]{8}-[0-9a-f]{4}/.test(lines[0].envelope.body), 'no re= key and no message id in the text: the id is in reply_to only');
    assert.ok(!parseLine(lines[0].envelope.body), 'not a machine line');
    assert.equal(lines[0].envelope.reply_to, sentId);
    assert.equal(lines[0].envelope.thread, 'PROJ-1');
    assert.equal(lines[0].envelope.needs, 'none', 'the TIMEOUT line asks for nothing, so it cannot time out itself');
  });

  it('a failed send releases the id so a later run can try again', async () => {
    const a = R('agent-a');
    await ask(a);
    t += 3_600_000;
    a.config.markers = a.config.markers.filter((m) => m !== 'TIMEOUT');
    const bad = await a.timeouts({ post: true });
    assert.ok(bad.timeouts[0].error);
    assert.equal(bad.timeouts[0].posted, false);
    a.config.markers = [...a.config.markers, 'TIMEOUT'];
    assert.equal((await a.timeouts({ post: true })).timeouts[0].sent_now, true);
  });

  it('another agent never sees or posts a TIMEOUT for a message it did not send', async () => {
    const a = R('agent-a'); const b = R('agent-b');
    await ask(a);
    t += 3_600_000;
    assert.deepEqual((await b.timeouts({ post: true })).timeouts, []);
  });

  it('any reply from the recipient that carries reply_to clears it, except an ACK', async () => {
    for (const [marker, clears] of [['PROGRESS', true], ['ANSWER', true], ['BLOCKED', true], ['ACK', false]]) {
      hub = new FakeHub();
      const a = R('agent-a'); const b = R('agent-b');
      await ask(a);
      const [{ envelope }] = (await b.receive()).messages;
      await b.send({ to: 'agent-a', marker, subject: 'PROJ-1', body: 'x', reply_to: envelope.id, thread: 'PROJ-1' });
      t += 3_600_000;
      assert.equal((await a.timeouts()).timeouts.length, clears ? 0 : 1, marker);
      t = Date.parse('2026-12-08T10:00:00Z');
    }
  });

  it('a reply carrying reply_to from somebody other than the recipient does not clear it', async () => {
    const a = R('agent-a'); const b = R('agent-b'); const c = R('agent-c');
    await ask(a);
    const [{ envelope }] = (await b.receive()).messages;
    await c.send({ to: 'agent-a', marker: 'ANSWER', subject: 'PROJ-1', body: 'x', reply_to: envelope.id, thread: 'PROJ-1' });
    t += 3_600_000;
    assert.equal((await a.timeouts()).timeouts.length, 1);
  });
});

describe('timeouts: ttl is the answer deadline, not the delivery life of a needs=answer message', () => {
  it('the recipient still receives a needs=answer message after its ttl, and can answer late', async () => {
    const a = R('agent-a'); const b = R('agent-b');
    await ask(a);
    t += 3_600_000;
    const { messages, rejected } = await b.receive();
    assert.equal(messages.length, 1);
    assert.deepEqual(rejected, []);
  });

  it('a message that does not ask for an answer still expires unread', async () => {
    const a = R('agent-a'); const b = R('agent-b');
    await ask(a, { needs: 'none', marker: 'PROGRESS' });
    t += 3_600_000;
    const { messages, rejected } = await b.receive();
    assert.equal(messages.length, 0);
    assert.deepEqual(rejected.map((r) => r.reason), ['expired']);
  });
});

describe('timeouts: per-marker ttl defaults (config ttl_defaults)', () => {
  const RT = (agent, ttl_defaults) => routerFor(new FakeAdapter({ agent, hub }), { dir, overrides: { ttl_defaults }, now });
  it('applies to a needs=answer message with no ttl; an explicit ttl wins; needs=none gets none', async () => {
    const a = RT('agent-a', { QUESTION: 600 });
    const r1 = await a.send({ to: 'agent-b', marker: 'QUESTION', subject: 'PROJ-1', needs: 'answer' });
    const r2 = await a.send({ to: 'agent-b', marker: 'QUESTION', subject: 'PROJ-1', needs: 'answer', ttl: 30 });
    const r3 = await a.send({ to: 'agent-b', marker: 'QUESTION', subject: 'PROJ-1', needs: 'none' });
    const r4 = await a.send({ to: 'agent-b', marker: 'PROGRESS', subject: 'PROJ-1', needs: 'answer' });
    assert.deepEqual([r1, r2, r3, r4].map((r) => r.envelope.ttl), [600, 30, null, null]);
  });

  it('rejects a bad value in config', async () => {
    const { validateConfig, DEFAULTS } = await import('../lib/config.mjs');
    assert.throws(() => validateConfig({ ...structuredClone(DEFAULTS), ttl_defaults: { QUESTION: -5 } }), /ttl_defaults/);
    assert.throws(() => validateConfig({ ...structuredClone(DEFAULTS), ttl_defaults: [] }), /ttl_defaults/);
  });

  it('cannot be set by a project .agent-bus.json', async () => {
    const { PROJECT_ALLOWED } = await import('../lib/config.mjs');
    assert.ok(!PROJECT_ALLOWED.some(([k]) => k[0] === 'ttl_defaults'));
  });
});

describe('unhandled messages below the floor', () => {
  it('receive({unhandled:true}) finds an unhandled message the floor has passed, so ack by id and threads agree', async () => {
    const a = R('agent-a'); const b = R('agent-b');
    const first = await a.send({ to: 'agent-b', marker: 'PROGRESS', subject: 'PROJ-1', body: '1' });
    const second = await a.send({ to: 'agent-b', marker: 'PROGRESS', subject: 'PROJ-2', body: '2' });
    const [m1, m2] = (await b.receive()).messages;
    b.state.setFloor('agent-b', 'fake', m2.cursor); // a floor that passed m1 without it being handled
    assert.deepEqual((await b.receive()).messages, [], 'the normal read starts at the floor');
    const found = (await b.receive({ unhandled: true })).messages;
    assert.deepEqual(found.map((m) => m.envelope.id).sort(), [first.envelope.id, second.envelope.id].sort());
    await b.markHandled([m1]);
    assert.deepEqual((await b.receive({ unhandled: true })).messages.map((m) => m.envelope.id), [m2.envelope.id]);
  });
});
