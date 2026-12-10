import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { FakeAdapter, FakeHub } from '../lib/adapters/fake.mjs';
import { LocalAdapter } from '../lib/adapters/local.mjs';
import { createEnvelope } from '../lib/envelope.mjs';
import { ChronologicalInboxStrategy, INBOX_TIERS, PriorityInboxStrategy } from '../lib/router.mjs';
import { routerFor } from './helpers/conformance.mjs';

let dir;
let hub;
const cat = (...p) => p.join('');
const fake = (agent, opts = {}) => new FakeAdapter({ agent, hub, ...opts });
const R = (agent, overrides = {}, extra = {}) => routerFor(fake(agent, extra.adapter), { dir, overrides, now: extra.now });
const hand = (over) => createEnvelope({ from: 'agent-a', to: 'agent-b', marker: 'PROGRESS', subject: 'PROJ-1', ...over });

beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bus-router-')); hub = new FakeHub(); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('router: sending', () => {
  it('sends and receives', async () => {
    const a = R('agent-a'); const b = R('agent-b');
    const res = await a.send({ to: 'agent-b', marker: 'HANDOFF', subject: 'PROJ-1', body: 'hi' });
    assert.equal(res.delivered.length, 1);
    const { messages } = await b.receive();
    assert.equal(messages.length, 1);
    assert.equal(messages[0].envelope.body, 'hi');
    assert.deepEqual([...messages[0].envelope.via], ['fake']);
  });

  it('refuses secrets without echoing them, and sends nothing', async () => {
    const a = R('agent-a');
    const token = cat('gh', 'p_', 'z'.repeat(36));
    await assert.rejects(a.send({ to: 'agent-b', marker: 'PROGRESS', subject: 'PROJ-1', body: `use ${token}` }), (e) => {
      assert.equal(e.code, 'secret_detected');
      assert.ok(!e.message.includes(token));
      return true;
    });
    await assert.rejects(a.send({ to: 'agent-b', marker: 'PROGRESS', subject: 'PROJ-1', refs: [cat('https://u', ':pass', 'word1@h.example')] }), (e) => e.code === 'secret_detected');
    assert.equal(hub.box('agent-b').inbox.length, 0);
  });

  it('enforces the size limit before delivery, from config and from the adapter', async () => {
    const small = R('agent-a', { limits: { max_body_bytes: 50 } });
    await assert.rejects(small.send({ to: 'agent-b', marker: 'PROGRESS', subject: 'PROJ-1', body: 'x'.repeat(51) }), (e) => e.code === 'too_large');
    const tiny = R('agent-a', {}, { adapter: { maxSize: 10 } });
    await assert.rejects(tiny.send({ to: 'agent-b', marker: 'PROGRESS', subject: 'PROJ-1', body: 'x'.repeat(11) }), (e) => e.code === 'too_large');
    assert.equal(hub.box('agent-b').inbox.length, 0);
  });

  it('refuses a marker that is not configured', async () => {
    await assert.rejects(R('agent-a').send({ to: 'agent-b', marker: 'SHOUT', subject: 'PROJ-1' }), (e) => e.code === 'invalid_envelope');
  });

  it('does not send a message back over an adapter it has crossed (loop prevention)', async () => {
    const a = R('agent-a');
    await assert.rejects(a.send({ to: 'agent-b', marker: 'PROGRESS', subject: 'PROJ-1', via: ['fake'] }), (e) => e.code === 'no_adapter' && /loop/.test(e.message));
  });

  it('honours the kill switch per adapter', async () => {
    const a = R('agent-a');
    a.state.setPaused('fake', true);
    await assert.rejects(a.send({ to: 'agent-b', marker: 'PROGRESS', subject: 'PROJ-1' }), (e) => e.code === 'no_adapter' && /paused/.test(e.message));
    a.state.setPaused('fake', false);
    await a.send({ to: 'agent-b', marker: 'PROGRESS', subject: 'PROJ-1' });
  });

  it('needs an agent identity', async () => {
    const r = routerFor(fake(undefined), { dir });
    await assert.rejects(r.send({ to: 'agent-b', marker: 'PROGRESS', subject: 'PROJ-1' }), (e) => e.code === 'no_agent');
  });
});

describe('router: registry and allowlist', () => {
  const registry = { agents: { 'agent-a': { may_send: '*' }, 'agent-b': { may_send: ['ACK', 'PROGRESS'] }, 'agent-c': { may_send: ['ACK'] } }, roles: { coordinator: 'agent-a' } };

  it('refuses to send a marker the sender may not use, and an unknown recipient', async () => {
    const b = R('agent-b', { registry });
    await assert.rejects(b.send({ to: 'agent-a', marker: 'HANDOFF', subject: 'PROJ-1' }), (e) => e.code === 'not_allowed');
    await assert.rejects(b.send({ to: 'agent-zz', marker: 'ACK', subject: 'PROJ-1' }), (e) => e.code === 'unknown_recipient');
    await b.send({ to: 'coordinator', marker: 'ACK', subject: 'PROJ-1' });
    assert.equal(hub.box('agent-a').inbox.length, 1, 'a role reaches its holder');
  });

  it('rejects inbound messages from an unlisted sender or for a marker not allowed, and says why', async () => {
    const a = R('agent-a', { registry });
    await fake('agent-c').send(hand({ from: 'agent-c', to: 'agent-a', marker: 'HANDOFF' }));
    await fake('agent-x').send(hand({ from: 'agent-x', to: 'agent-a' }));
    await fake('agent-b').send(hand({ from: 'agent-b', to: 'agent-a', marker: 'PROGRESS', body: 'fine' }));
    const { messages, rejected } = await a.receive();
    assert.deepEqual(messages.map((m) => m.envelope.body), ['fine']);
    assert.deepEqual(rejected.map((r) => r.reason).sort(), ['not_allowed', 'unknown_sender']);
    // Permanent rejections (not_allowed) are cached and not reconsidered; transient ones (unknown_sender) can recover once the sender is enrolled.
    const second = await a.receive();
    assert.deepEqual(second.rejected.map((r) => r.reason), ['unknown_sender']);
    a.config.registry.agents['agent-x'] = { may_send: ['PROGRESS'] };
    const recovered = await a.receive();
    assert.ok(recovered.messages.some((m) => m.envelope.from === 'agent-x'));
    assert.equal(recovered.rejected.length, 0);
  });

  it('refuses gate markers that arrive over a shared login', async () => {
    const shared = { capabilities: { shared_identity: true } };
    const a = routerFor(fake('agent-a', shared), { dir, overrides: { registry } });
    await fake('agent-b', shared).send(hand({ from: 'agent-b', to: 'agent-a', marker: 'READY' }));
    await fake('agent-b', shared).send(hand({ from: 'agent-b', to: 'agent-a', marker: 'PROGRESS' }));
    const { messages, rejected } = await a.receive();
    assert.equal(messages.length, 1);
    assert.equal(rejected[0].reason, 'gate_marker_over_shared_login');
  });

  it('is open (every sender allowed) when no agents are registered', async () => {
    await fake('agent-q').send(hand({ from: 'agent-q', to: 'agent-a' }));
    assert.equal((await R('agent-a').receive()).messages.length, 1);
  });
});

describe('router: receiving', () => {
  it('delivers an id once even when two adapters carry it', async () => {
    const hub2 = new FakeHub();
    const one = new FakeAdapter({ agent: 'agent-b', hub, name: 'one' });
    const two = new FakeAdapter({ agent: 'agent-b', hub: hub2, name: 'two' });
    const e = hand();
    await new FakeAdapter({ agent: 'agent-a', hub, name: 'one' }).send(e);
    await new FakeAdapter({ agent: 'agent-a', hub: hub2, name: 'two' }).send(e);
    const config = routerFor(one, { dir, overrides: { routes: ['one', 'two'] } });
    const b = new config.constructor({ config: config.config, adapters: new Map([['one', one], ['two', two]]), self: 'agent-b', state: config.state, sink: config.sink });
    assert.equal((await b.receive()).messages.length, 1);
  });

  it('never announces its own messages or ones for someone else', async () => {
    const a = R('agent-a');
    await a.send({ to: 'agent-b', marker: 'PROGRESS', subject: 'PROJ-1' });
    await fake('agent-c').send(hand({ from: 'agent-c', to: 'agent-q' }), { recipients: ['agent-b'] });
    assert.deepEqual((await a.nextAnnouncements()).messages, []);
    const b = R('agent-b');
    const { messages, rejected } = await b.nextAnnouncements();
    assert.equal(messages.length, 1);
    assert.equal(rejected[0].reason, 'not_for_me');
  });

  it('announces each message once, but keeps it in the inbox until acked', async () => {
    const a = R('agent-a'); const b = R('agent-b');
    await a.send({ to: 'agent-b', marker: 'PROGRESS', subject: 'PROJ-1', body: '1' });
    assert.equal((await b.nextAnnouncements()).messages.length, 1);
    assert.equal((await b.nextAnnouncements()).messages.length, 0);
    const { messages } = await b.receive();
    assert.equal(messages.length, 1);
    await b.markHandled(messages);
    assert.equal((await b.receive()).messages.length, 0);
    assert.equal((await b.receive({ includeHandled: true })).messages.length, 1);
    assert.ok(b.state.floor('agent-b', 'fake'), 'the floor moved past the handled prefix');
  });

  it('drops an expired message', async () => {
    let t = Date.parse('2026-12-07T10:00:00Z');
    const a = R('agent-a', {}, { now: () => new Date(t) });
    const b = R('agent-b', {}, { now: () => new Date(t) });
    await a.send({ to: 'agent-b', marker: 'PROGRESS', subject: 'PROJ-1', ttl: 60 });
    t += 120_000;
    const { messages, rejected } = await b.receive();
    assert.equal(messages.length, 0);
    assert.equal(rejected[0].reason, 'expired');
  });

  it('refuses a message with an invalid envelope without crashing', async () => {
    hub.box('agent-b').inbox.push({ envelope: { id: 'x y', nope: true }, sender: 'agent-a', cursor: '000000000001' });
    const { messages, rejected } = await R('agent-b').receive();
    assert.equal(messages.length, 0);
    assert.equal(rejected[0].reason, 'invalid');
  });
});

describe('router: quiet hours', () => {
  const registry = { agents: { 'agent-a': { may_send: '*' }, 'agent-b': { may_send: '*', hours: { tz: 'UTC', days: [1, 2, 3, 4, 5], start: '09:00', end: '17:00' } } } };
  const night = () => new Date('2026-12-08T03:00:00Z');

  it('tells the sender once, delivers anyway, and does not wake the receiver', async () => {
    const a = R('agent-a', { registry }, { now: night });
    const b = R('agent-b', { registry }, { now: night });
    const first = await a.send({ to: 'agent-b', marker: 'PROGRESS', subject: 'PROJ-1' });
    assert.equal(first.notices.length, 1);
    assert.match(first.notices[0], /not a refusal/);
    assert.equal((await a.send({ to: 'agent-b', marker: 'PROGRESS', subject: 'PROJ-1' })).notices.length, 0, 'told once');
    const { messages } = await b.nextAnnouncements();
    assert.equal(messages.length, 0, 'held');
    assert.equal((await b.receive()).messages.length, 2, 'but present in the inbox');
  });

  it('lets an urgent marker through, and releases the rest when the hours open', async () => {
    const a = R('agent-a', { registry }, { now: night });
    await a.send({ to: 'agent-b', marker: 'PROGRESS', subject: 'PROJ-1', body: 'later' });
    await a.send({ to: 'agent-b', marker: 'BLOCKED', subject: 'PROJ-1', body: 'now' });
    const bNight = R('agent-b', { registry }, { now: night });
    assert.deepEqual((await bNight.nextAnnouncements()).messages.map((m) => m.envelope.body), ['now']);
    const bDay = R('agent-b', { registry }, { now: () => new Date('2026-12-08T15:00:00Z') });
    assert.deepEqual((await bDay.nextAnnouncements()).messages.map((m) => m.envelope.body), ['later']);
  });
});

describe('router: record markers', () => {
  it('queues a record for a record marker before delivery, once per id', async () => {
    const a = R('agent-a');
    const res = await a.send({ to: 'agent-b', marker: 'PROGRESS', subject: 'PROJ-1', body: 'ran it' });
    assert.equal(res.record, null, 'PROGRESS is a chat marker');
    const h = await a.send({ to: 'agent-b', marker: 'HANDOFF', subject: 'PROJ-1', body: 'do it' });
    assert.equal(h.record.queued, true);
    assert.equal(a.sink.list('pending').length, 1);
    const q = await a.send({ to: 'agent-b', marker: 'QUESTION', subject: 'PROJ-1', body: 'which?', record: true });
    assert.equal(q.record.queued, true, '--record queues a chat marker too');
  });
});

describe('router: identity on the local adapter', () => {
  it('refuses a file whose recorded sender is not the envelope sender, or whose owner is not who it says', async () => {
    const root = path.join(dir, 'local');
    const adapter = new LocalAdapter({ agent: 'agent-b', root });
    const b = routerFor(adapter, { dir });
    const inboxDir = path.join(root, 'agents', 'agent-b', 'inbox');
    fs.mkdirSync(inboxDir, { recursive: true });
    const write = (n, sender, uid) => fs.writeFileSync(path.join(inboxDir, `${String(n).padStart(12, '0')}.json`), JSON.stringify({ v: 1, transport: { adapter: 'local', sender, uid }, envelope: hand({ from: 'agent-a', to: 'agent-b', body: `m${n}` }) }));
    write(1, 'agent-c', os.userInfo().uid);
    write(2, 'agent-a', os.userInfo().uid + 1);
    write(3, 'agent-a', os.userInfo().uid);
    const { messages, rejected } = await b.receive();
    assert.deepEqual(rejected.map((r) => r.reason), ['identity_mismatch', 'unauthenticated']);
    assert.deepEqual(messages.map((m) => m.envelope.body), ['m3']);
  });
});

describe('inbox priority strategy and selective consumer', () => {
  it('orders control -> actionable -> info before limit slicing so PROGRESS backlogs cannot starve invites or requests', async () => {
    let t = Date.parse('2026-12-09T10:00:00Z');
    const now = () => new Date((t += 1000));
    const a = R('agent-a', {}, { now });
    const b = R('agent-b', {}, { now });

    await a.createRoom({ name: 'ops', purpose: 'Ops room', refs: ['repo:example/AGENTS.md'] });
    for (let i = 0; i < 165; i++) {
      await a.send({ to: 'agent-b', marker: 'PROGRESS', needs: 'none', subject: `p-${i}`, body: `progress ${i}` });
    }
    const q = await a.send({ to: 'agent-b', marker: 'QUESTION', needs: 'answer', subject: 'Need decision', body: 'yes or no?' });
    const h = await a.send({ to: 'agent-b', marker: 'HANDOFF', needs: 'ack', subject: 'Review diff', body: 'please ack' });
    await a.invite('ops', ['agent-b']);

    // Default PriorityInboxStrategy slices AFTER tiering
    const top = await b.receive({ limit: 5 });
    assert.equal(top.messages.length, 5);
    assert.equal(top.messages[0].envelope.marker, 'INVITE');
    assert.deepEqual(top.messages[0].envelope.refs, ['room:ops', 'repo:example/AGENTS.md']);
    assert.equal(top.messages[1].envelope.id, q.envelope.id);
    assert.equal(top.messages[2].envelope.id, h.envelope.id);
    assert.equal(top.messages[3].envelope.subject, 'p-0');
    assert.equal(top.messages[4].envelope.subject, 'p-1');

    // ChronologicalInboxStrategy preserves raw arrival order
    const chrono = await b.receive({ limit: 3, strategy: new ChronologicalInboxStrategy() });
    assert.deepEqual(chrono.messages.map((m) => m.envelope.subject), ['p-0', 'p-1', 'p-2']);

    // Tier classification covers control, actionable, info, and matches({ infoOnly: true }) excludes kind=person
    const strategy = new PriorityInboxStrategy();
    assert.equal(strategy.classify(top.messages[0]).tier, INBOX_TIERS.CONTROL);
    assert.equal(strategy.classify({ envelope: { marker: 'PROTOCOL CHANGE', needs: 'none' } }).tier, INBOX_TIERS.CONTROL);
    assert.equal(strategy.classify(top.messages[1]).tier, INBOX_TIERS.ACTIONABLE);
    assert.equal(strategy.classify(top.messages[3]).tier, INBOX_TIERS.INFO);
    assert.equal(strategy.matches({ kind: 'person', envelope: { marker: 'PROGRESS', needs: 'none' } }, { infoOnly: true }), false);
    assert.equal(strategy.matches({ kind: 'agent', envelope: { marker: 'PROGRESS', needs: 'none' } }, { infoOnly: true }), true);

    // Selective consumer filters
    const onlyInvites = await b.receive({ markers: ['INVITE'] });
    assert.deepEqual(onlyInvites.messages.map((m) => m.envelope.marker), ['INVITE']);

    const onlyAnswer = await b.receive({ needs: ['answer'] });
    assert.deepEqual(onlyAnswer.messages.map((m) => m.envelope.id), [q.envelope.id]);

    const onlyInfo = await b.receive({ infoOnly: true, limit: 10 });
    assert.equal(onlyInfo.messages.length, 10);
    assert.ok(onlyInfo.messages.every((m) => m.envelope.marker === 'PROGRESS'));

    // Marking the late INVITE handled must NOT advance floor past earlier unhandled p-0
    await b.markHandled(onlyInvites.messages);
    const remaining = await b.receive({ unhandled: true });
    assert.equal(remaining.messages.length, 167); // 165 PROGRESS + QUESTION + HANDOFF
    assert.equal(remaining.messages[0].envelope.id, q.envelope.id);
    assert.equal(remaining.messages[1].envelope.id, h.envelope.id);
    assert.equal(remaining.messages[2].envelope.subject, 'p-0');
  });
});
