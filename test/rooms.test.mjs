import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { FakeAdapter, FakeHub } from '../lib/adapters/fake.mjs';
import { routerFor } from './helpers/conformance.mjs';

let dir;
let hub;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bus-rooms-')); hub = new FakeHub(); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
const R = (agent, rooms = {}, over = {}, adapterOpts = {}) => routerFor(new FakeAdapter({ agent, hub, ...adapterOpts }), { dir, overrides: { rooms, ...over } });

describe('rooms: policy', () => {
  it('lets only listed agents (or a listed role) create rooms', async () => {
    const registry = { agents: { 'agent-a': { may_send: '*' }, 'agent-b': { may_send: '*' } }, roles: { lead: 'agent-b' } };
    const a = R('agent-a', { create_by: ['lead'] }, { registry });
    await assert.rejects(a.createRoom({ name: 'work-x' }), (e) => e.code === 'forbidden');
    const b = R('agent-b', { create_by: ['lead'] }, { registry });
    assert.equal((await b.createRoom({ name: 'work-x' })).created, true);
  });

  it('enforces the name pattern and prefix, and can derive a name from the subject', async () => {
    const a = R('agent-a', { name_prefix: 'work' });
    await assert.rejects(a.createRoom({ name: 'other-x' }), (e) => e.code === 'bad_room_name');
    await assert.rejects(a.createRoom({ name: 'work-Bad Name' }), (e) => e.code === 'bad_room_name');
    const r = await a.createRoom({ subject: 'PROJ-7', purpose: 'p' });
    assert.equal(r.room.name, 'work-proj-7');
    assert.equal((await a.createRoom({ name: 'WORK-Upper' })).room.name, 'work-upper', 'lower-cased');
  });

  it('caps open rooms, but a repeated create of an existing room is still fine', async () => {
    const a = R('agent-a', { max_open: 2 });
    await a.createRoom({ name: 'r1' });
    await a.createRoom({ name: 'r2' });
    await assert.rejects(a.createRoom({ name: 'r3' }), (e) => e.code === 'too_many_rooms');
    assert.equal((await a.createRoom({ name: 'r2' })).created, false);
    await a.archive('r1');
    assert.equal((await a.createRoom({ name: 'r3' })).created, true);
  });

  it('is private by default, and --public overrides', async () => {
    const a = R('agent-a');
    assert.equal((await a.createRoom({ name: 'r1' })).room.private, true);
    assert.equal((await a.createRoom({ name: 'r2', private: false })).room.private, false);
    assert.equal((await R('agent-a', { private_by_default: false }).createRoom({ name: 'r3' })).room.private, false);
  });

  it('reports an adapter that cannot do rooms instead of pretending', async () => {
    const a = R('agent-a', {}, {}, { capabilities: { rooms: false } });
    await assert.rejects(a.createRoom({ name: 'r1' }), (e) => e.code === 'rooms_unsupported');
    const p = R('agent-a', {}, {}, { capabilities: { private_rooms: false } });
    await assert.rejects(p.createRoom({ name: 'r1' }), (e) => e.code === 'rooms_unsupported');
    assert.equal((await p.createRoom({ name: 'r2', private: false })).created, true);
  });

  it('enforces caps.invite and caps.archive in RoomManager without calling unsupported adapter hooks', async () => {
    const noInviteAdapter = new FakeAdapter({ agent: 'agent-a', hub, capabilities: { invite: false } });
    noInviteAdapter.invite = async () => { throw new Error('invite should not be called'); };
    const rInvite = routerFor(noInviteAdapter, { dir });
    await rInvite.createRoom({ name: 'r-no-inv' });
    const inv = await rInvite.invite('r-no-inv', ['agent-b']);
    assert.equal(inv[0].status, 'unsupported');
    assert.deepEqual(inv[0].adapters, { fake: 'unsupported' });
    assert.equal(inv[0].invite_sent, false);

    const noArchiveAdapter = new FakeAdapter({ agent: 'agent-a', hub, capabilities: { archive: false } });
    noArchiveAdapter.archive = async () => { throw new Error('archive should not be called'); };
    const rArchive = routerFor(noArchiveAdapter, { dir });
    await rArchive.createRoom({ name: 'r-no-arch' });
    await assert.rejects(rArchive.archive('r-no-arch'), (e) => e.code === 'archive_unsupported');
    assert.equal((await rArchive.showRoom('r-no-arch')).state, 'open');
  });

  it('archives by owner or admin only; an admin role may clean up any room', async () => {
    const registry = { agents: { 'agent-a': { may_send: '*' }, 'agent-b': { may_send: '*' }, 'agent-c': { may_send: '*' } }, roles: { coordinator: 'agent-c' } };
    const rooms = { admins: ['coordinator'] };
    const adapterAdmins = { admins: ['agent-c'] };
    const a = R('agent-a', rooms, { registry }, adapterAdmins);
    await a.createRoom({ name: 'r1', private: false });
    const b = R('agent-b', rooms, { registry }, adapterAdmins);
    await assert.rejects(b.archive('r1'), (e) => e.code === 'forbidden');
    const c = R('agent-c', rooms, { registry }, adapterAdmins);
    assert.equal((await c.archive('r1')).state, 'archived');
    assert.equal(c.state.getRoom('r1').archived_by, 'agent-c');
  });

  it('lists rooms for the coordinator, with idle ones flagged', async () => {
    let t = Date.parse('2026-12-07T00:00:00Z');
    const a = routerFor(new FakeAdapter({ agent: 'agent-a', hub }), { dir, overrides: { rooms: { max_idle_hours: 24 } }, now: () => new Date(t) });
    await a.createRoom({ name: 'r1' });
    t += 25 * 3600_000;
    await a.createRoom({ name: 'r2' });
    const list = await a.listRooms({ state: 'open' });
    assert.deepEqual(list.map((r) => [r.name, r.idle]), [['r1', true], ['r2', false]]);
    assert.deepEqual((await a.listRooms({ idle: true })).map((r) => r.name), ['r1']);
  });
});

describe('rooms: invitations', () => {
  const registry = { agents: { 'agent-a': { may_send: '*' }, 'agent-b': { may_send: '*', may_join: ['work-*'] }, 'agent-c': { may_send: '*' } } };

  it('reports each invitee: unknown, refused by policy, invited, already invited', async () => {
    const a = R('agent-a', {}, { registry });
    await a.createRoom({ name: 'war-room' });
    const res = await a.invite('war-room', ['agent-b', 'agent-c', 'agent-zz']);
    assert.deepEqual(res.map((r) => r.status), ['refused_by_policy', 'invited', 'unknown_agent']);
    assert.equal((await a.invite('war-room', ['agent-c']))[0].status, 'already_invited');
    assert.equal(hub.box('agent-c').inbox.length, 1, 'one INVITE, not two');
    assert.equal(hub.box('agent-b').inbox.length, 0);
    await a.createRoom({ name: 'work-x' });
    assert.equal((await a.invite('work-x', ['agent-b']))[0].status, 'invited');
    await assert.rejects(R('agent-b', {}, { registry }).join('war-room'), (e) => e.code === 'forbidden');
  });

  it('reports an invitee with no address on the adapter, and does not drop it', async () => {
    const reg = { agents: { 'agent-a': { may_send: '*', addresses: { fake: 'agent-a' } }, 'agent-b': { may_send: '*', addresses: { fake: 'agent-b' } }, 'agent-c': { may_send: '*' } } };
    const a = R('agent-a', {}, { registry: reg }, { capabilities: { agent_id_addresses: false } });
    await a.createRoom({ name: 'r1' });
    const res = await a.invite('r1', ['agent-b', 'agent-c']);
    assert.equal(res[0].status, 'invited');
    assert.equal(res[1].status, 'no_address');
    assert.deepEqual(res[1].adapters, { fake: 'no_address' });
    assert.equal(res[1].invite_sent, false);
  });

  it('does not invite into an archived or missing room', async () => {
    const a = R('agent-a');
    await assert.rejects(a.invite('nope', ['agent-b']), (e) => e.code === 'no_room');
    await a.createRoom({ name: 'r1' });
    await a.archive('r1');
    await assert.rejects(a.invite('r1', ['agent-b']), (e) => e.code === 'room_archived');
  });
});

describe('rooms: records and hooks', () => {
  it('posts ROOM-CREATED as a record for a ticket room, and not for other rooms', async () => {
    const a = R('agent-a');
    await a.createRoom({ name: 'work-proj-1', subject: 'PROJ-1', purpose: 'discuss' });
    await a.createRoom({ name: 'chatter', subject: 'loose' });
    await a.createRoom({ name: 'work-proj-1', subject: 'PROJ-1' }); // repeated: no second record
    const recs = a.sink.list('pending');
    assert.equal(recs.length, 1);
    assert.equal(recs[0].marker, 'ROOM-CREATED');
    assert.equal(recs[0].target.issue, 'PROJ-1');
    assert.ok(recs[0].envelope.refs.includes('room:work-proj-1'));
  });

  it('archives a ticket room when a configured marker closes its subject', async () => {
    const a = R('agent-a', { archive_on_markers: ['MERGED'] });
    await a.createRoom({ name: 'work-proj-1', subject: 'PROJ-1' });
    await a.createRoom({ name: 'work-proj-2', subject: 'PROJ-2' });
    const res = await a.send({ to: 'agent-b', marker: 'MERGED', subject: 'PROJ-1' });
    assert.deepEqual(res.auto_archived, ['work-proj-1']);
    assert.equal(a.state.getRoom('work-proj-1').state, 'archived');
    assert.equal(a.state.getRoom('work-proj-2').state, 'open');
  });

  it('archives every room of a subject on request', async () => {
    const a = R('agent-a');
    await a.createRoom({ name: 'r1', subject: 'PROJ-1' });
    await a.createRoom({ name: 'r2', subject: 'PROJ-1' });
    const out = await a.archiveSubject('PROJ-1');
    assert.deepEqual(out.map((o) => o.ok), [true, true]);
    assert.equal((await a.listRooms({ state: 'open' })).length, 0);
  });

  it('sends a bare "to" that names a room into that room', async () => {
    const a = R('agent-a');
    const b = R('agent-b');
    await a.createRoom({ name: 'r1', private: false });
    await b.join('r1');
    await a.send({ to: 'r1', marker: 'PROGRESS', subject: 'PROJ-1', body: 'hi' });
    const msgs = (await b.receive()).messages.filter((m) => m.envelope.marker === 'PROGRESS');
    assert.equal(msgs[0].envelope.room, 'r1');
    await assert.rejects(a.send({ to: 'agent-q', room: 'r1', marker: 'PROGRESS', subject: 'PROJ-1' }), (e) => e.code === 'not_member');
  });

  it('carries opaque Claim Check room refs, forwards them in show/list/INVITE, and enforces bounds and secret scan', async () => {
    const a = R('agent-a');
    const b = R('agent-b');
    const refs = ['repo:org/repo/AGENTS.md', 'skill:github-issues', 'https://example.test/issues/12'];
    const created = await a.createRoom({ name: 'work-proj-9', purpose: 'coordination', subject: 'PROJ-9', refs });
    assert.equal(created.created, true);
    assert.deepEqual(created.room.refs, refs);

    const listed = await a.listRooms();
    assert.deepEqual(listed.find((r) => r.name === 'work-proj-9').refs, refs);
    const shown = await a.showRoom('work-proj-9');
    assert.deepEqual(shown.refs, refs);

    const recs = a.sink.list('pending');
    assert.equal(recs.length, 1);
    for (const ref of refs) assert.ok(recs[0].envelope.refs.includes(ref));

    await a.invite('work-proj-9', ['agent-b']);
    const invite = (await b.receive()).messages.find((m) => m.envelope.marker === 'INVITE');
    assert.ok(invite);
    assert.equal(invite.envelope.refs[0], 'room:work-proj-9');
    for (const ref of refs) assert.ok(invite.envelope.refs.includes(ref));

    // Update refs by owner works; non-owner is refused.
    await assert.rejects(b.updateRoom({ name: 'work-proj-9', refs: ['skill:other'] }), (e) => e.code === 'forbidden');
    await b.join('work-proj-9');
    await assert.rejects(b.updateRoom({ name: 'work-proj-9', refs: ['skill:other'] }), (e) => e.code === 'forbidden');
    const updated = await a.updateRoom({ name: 'work-proj-9', refs: ['skill:updated'], purpose: 'new purpose' });
    assert.deepEqual(updated.refs, ['skill:updated']);
    assert.equal(updated.purpose, 'new purpose');
    assert.deepEqual((await a.showRoom('work-proj-9')).refs, ['skill:updated']);

    // Validation & security invariants.
    await assert.rejects(a.createRoom({ name: 'bad-refs-ws', refs: ['has space'] }), (e) => e.code === 'bad_room_refs');
    await assert.rejects(a.createRoom({ name: 'bad-refs-len', refs: ['x'.repeat(2049)] }), (e) => e.code === 'bad_room_refs');
    await assert.rejects(a.createRoom({ name: 'bad-refs-count', refs: Array.from({ length: 33 }, (_, i) => `ref:${i}`) }), (e) => e.code === 'bad_room_refs');
    const secret = ['gh', 'p_', 'q'.repeat(36)].join('');
    await assert.rejects(a.createRoom({ name: 'bad-refs-sec', refs: [secret] }), (e) => e.code === 'secret_detected' && !e.message.includes(secret));
    await assert.rejects(a.updateRoom({ name: 'work-proj-9', refs: [secret] }), (e) => e.code === 'secret_detected' && !e.message.includes(secret));

    // Max 32 refs still produces a valid INVITE envelope (capped safely at LIMITS.refs).
    const maxRefs = Array.from({ length: 32 }, (_, i) => `ref:${i}`);
    await a.createRoom({ name: 'work-proj-32', refs: maxRefs });
    const inv32 = await a.invite('work-proj-32', ['agent-b']);
    assert.equal(inv32[0].invite_sent, true);

    // Backwards compatibility with legacy room files lacking `refs`.
    const legacyFile = path.join(dir, 'state', 'rooms', 'legacy-room.json');
    fs.writeFileSync(legacyFile, JSON.stringify({ id: 'legacy-room', name: 'legacy-room', purpose: 'old', subject: null, private: false, owner: 'agent-a', state: 'open', created_at: new Date().toISOString(), archived_at: null, adapters: { fake: { address: 'fake:legacy-room', created: true } } }));
    assert.deepEqual((await a.showRoom('legacy-room')).refs, []);
  });
});
