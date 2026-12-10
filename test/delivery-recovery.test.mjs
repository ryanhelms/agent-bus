import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, afterEach, it } from 'node:test';
import { FakeAdapter, FakeHub } from '../lib/adapters/fake.mjs';
import { LocalAdapter } from '../lib/adapters/local.mjs';
import { routerFor } from './helpers/conformance.mjs';
import { createEnvelope } from '../lib/envelope.mjs';
import { BusError } from '../lib/errors.mjs';
import { flushAcks, outstanding, queueAck } from '../lib/requests.mjs';
import { compact } from '../lib/retention.mjs';

let dir;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bus-recovery-')); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const message = fields => createEnvelope({ from: 'sender', to: 'reader', marker: 'PROGRESS', subject: 'PROJ-1', ...fields });
const fake = (agent, hub, name = 'fake') => new FakeAdapter({ agent, hub, name });
const local = (agent, name = 'local') => new LocalAdapter({ agent, name, root: path.join(dir, 'transport') });
const offline = () => { throw new BusError('network', 'fixture temporarily offline'); };
function makeRouter(adapters, { root = dir, overrides, now } = {}) {
  const names = adapters.map(a => a.name);
  const router = routerFor(adapters[0], { dir: root, overrides: { routes: names, ...overrides }, now });
  for (const adapter of adapters) router.adapters.set(adapter.name, adapter);
  return router;
}

it('rechecks historical mail and exposes rejected envelopes as metadata, including legacy rejection markers', async () => {
  const hub = new FakeHub(), transport = fake('sender', hub);
  const reader = makeRouter([fake('reader', hub)]);
  const accepted = message({ body: 'visible after ack' });
  const denied = message({ to: 'other', body: 'must never appear' });
  const legacy = message({ body: 'legacy payload stays hidden' });
  for (const envelope of [accepted, denied, legacy]) await transport.send(envelope, { recipients: ['reader'] });
  reader.state.markHandled('reader', legacy.id, 'rejected:not_allowed');
  const first = await reader.receive();
  assert.deepEqual(first.messages.map(m => m.envelope.id), [accepted.id]);
  await reader.markHandled(first.messages);
  for (const opts of [{ includeHandled: true }, { thread: 'PROJ-1', includeHandled: true }]) {
    const history = await reader.receive(opts);
    assert.deepEqual(history.messages.map(m => m.envelope.id), [accepted.id]);
    assert.deepEqual(history.rejected.map(m => m.reason).sort(), ['not_allowed', 'not_for_me']);
    assert.doesNotMatch(JSON.stringify(history), /must never appear|legacy payload stays hidden/);
  }
});

it('delivers local mail during a remote outage and recovers a temporary room membership lookup', async () => {
  const hub = new FakeHub(), sender = fake('sender', hub), peer = fake('reader', hub);
  const reader = makeRouter([peer, local('reader')]);
  const { room } = await sender.createRoom({ name: 'private-room', private: true });
  await sender.invite(room.name, ['reader']); await peer.join(room.name);
  const remote = message({ room: room.name });
  await sender.send(remote);
  const originalMembers = peer.members.bind(peer), originalHistory = peer.history.bind(peer);
  peer.history = offline;
  const nearby = message({});
  await local('sender').send(nearby);
  const a = await reader.receive();
  assert.deepEqual(a.messages.map(m => m.envelope.id), [nearby.id]);
  assert.equal(a.errors[0].code, 'network');
  await reader.markHandled(a.messages);
  peer.history = originalHistory; peer.members = offline;
  const deferred = await reader.receive();
  assert.equal(deferred.errors[0].code, 'network');
  assert.deepEqual(deferred.rejected, []);
  assert.equal(reader.state.floor('reader', 'fake'), undefined);
  peer.members = originalMembers;
  const delivered = await reader.nextAnnouncements();
  assert.deepEqual(delivered.messages.map(m => m.envelope.id), [remote.id]);
  assert.equal((await reader.nextAnnouncements()).messages.length, 0);
});

it('authorizes room membership before creating a record and preserves authorized records during an outage', async () => {
  const hub = new FakeHub(), ownerAdapter = fake('sender', hub);
  const owner = makeRouter([ownerAdapter]), stranger = makeRouter([fake('outsider', hub)]);
  await owner.createRoom({ name: 'work-tickets', private: true });
  const opts = { to: 'work-tickets', room: 'work-tickets', marker: 'HANDOFF', subject: 'PROJ-1', submission_id: 'room-case' };
  await assert.rejects(stranger.send(opts), e => e.code === 'not_member');
  assert.equal(owner.sink.list().length, 0);
  const original = ownerAdapter.send.bind(ownerAdapter);
  ownerAdapter.send = offline;
  await assert.rejects(owner.send(opts), e => e.code === 'network');
  const [ticket] = owner.sink.list();
  assert.ok(ticket);
  ownerAdapter.send = original;
  const result = await owner.retrySubmission('room-case');
  assert.equal(result.envelope.id, ticket.id);
  assert.equal(owner.sink.list().length, 1);
});

it('retries only outstanding routes after restart using the original envelope and ticket', async () => {
  const hub = new FakeHub(), sender = fake('sender', hub), disk = local('sender');
  sender.send = offline;
  const first = await makeRouter([disk, sender]).send({
    to: 'reader', marker: 'HANDOFF', subject: 'PROJ-1', submission_id: 'client-42'
  });
  assert.equal(first.failed.length, 1);
  const reopenedDisk = local('sender');
  reopenedDisk.send = () => assert.fail('a confirmed transport must be skipped');
  const restarted = makeRouter([reopenedDisk, fake('sender', hub)]);
  const retried = await restarted.retrySubmission('client-42');
  assert.equal(retried.envelope.id, first.envelope.id);
  assert.equal(retried.delivered.length, 2);
  assert.equal(restarted.sink.list().length, 1);
  assert.equal(hub.box('reader').inbox.length, 1);
  await assert.rejects(restarted.send({ to:'reader', marker:'HANDOFF', subject:'other', submission_id:'client-42' }), e => e.code === 'submission_conflict');
});

it('repairs partial room creation and discovers an invited private room on a different machine', async () => {
  const left = new FakeHub(), right = new FakeHub();
  const one = fake('sender', left, 'one'), two = fake('sender', right, 'two');
  const create = two.createRoom.bind(two); two.createRoom = offline;
  const owner = makeRouter([one, two]);
  const spec = { name: 'work-review', private: true };
  assert.deepEqual(Object.keys((await owner.createRoom(spec)).room.adapters), ['one']);
  two.createRoom = create;
  const repaired = await owner.createRoom(spec);
  assert.equal(repaired.created, false);
  assert.deepEqual(Object.keys(repaired.room.adapters).sort(), ['one', 'two']);
  await owner.invite(spec.name, ['reader']);
  const peer = makeRouter([fake('reader', left, 'one'), fake('reader', right, 'two')], {root:path.join(dir, 'other-machine')});
  assert.equal(peer.state.getRoom(spec.name), null);
  assert.equal((await peer.join(spec.name)).owner, 'sender');
  assert.deepEqual(Object.keys(peer.state.getRoom(spec.name).adapters).sort(), ['one','two']);
  const outsider = makeRouter([fake('outsider', left, 'one')], {root:path.join(dir,'third-machine')});
  assert.deepEqual((await outsider.syncRooms()).merged, []);
});

it('advances both mirrored cursors across contiguous prefixes and rejects a stale compare-and-set', async () => {
  const left = new FakeHub(), right = new FakeHub();
  const reader = makeRouter([fake('reader', left, 'one'), fake('reader', right, 'two')]);
  const one = fake('sender', left, 'one'), two = fake('sender', right, 'two');
  const first = message({}), second = message({});
  for (const transport of [one, two]) { await transport.send(first); await transport.send(second); }
  const { messages } = await reader.receive();
  assert.equal(messages.length, 2);
  await reader.markHandled(messages.filter(m => m.envelope.id === second.id));
  for (const name of ['one','two']) assert.equal(reader.state.floor('reader', name), undefined);
  await reader.markHandled(messages.filter(m => m.envelope.id === first.id));
  for (const name of ['one','two']) {
    reader.state.advanceFloor('reader', name, undefined, '000000000001');
    assert.equal(reader.state.floor('reader', name), '000000000002');
  }
});

it('emits one digest for 100 updates and immediately reports an urgent message', async () => {
  const hub = new FakeHub(), sender = fake('sender', hub);
  const start = Date.parse('2026-12-08T09:00:01Z');
  let time = start;
  const reader = makeRouter([fake('reader', hub)], {
    now: () => new Date(time), overrides: {digest: {markers: ['PROGRESS','BLOCKED'],interval_minutes:1}}
  });
  for (let n=0; n<100; n++) await sender.send(message({ts:new Date(start+n).toISOString()}));
  const urgent = message({marker:'BLOCKED',ts:new Date(start+100).toISOString()});
  await sender.send(urgent);
  const initial = await reader.nextAnnouncements();
  assert.deepEqual(initial.messages.map(m => m.envelope.id), [urgent.id]);
  time = initial.next_wake;
  const ready = await reader.nextAnnouncements();
  assert.equal(ready.messages.length, 1);
  assert.equal(ready.messages[0].digest.count, 100);
  assert.equal(new Set(ready.messages[0].digest.ids).size, 100);
  assert.equal((await reader.receive({thread:'PROJ-1'})).messages.length, 101);
  assert.deepEqual((await reader.nextAnnouncements()).messages, []);
});

it('retries a failed ACK after restart, and only a matching answer resolves an answer request', async () => {
  const hub = new FakeHub(), replyTransport = fake('reader',hub);
  const sender = makeRouter([fake('sender',hub)]), reader = makeRouter([replyTransport]);
  const req = { to:'reader', marker:'QUESTION', subject:'PROJ-1', needs:'ack', submission_id:'ack-test' };
  const original = (await sender.send(req)).envelope;
  const answerRequest = (await sender.send({...req,needs:'answer',submission_id:'answer-test'})).envelope;
  queueAck(reader, original);
  replyTransport.send = offline;
  assert.equal((await flushAcks(reader)).failed.length, 1);
  await reader.markHandled((await reader.receive()).messages);
  const restarted = makeRouter([fake('reader',hub)]);
  assert.equal((await flushAcks(restarted)).sent.length, 1);
  assert.equal((await flushAcks(restarted)).sent.length, 0);
  assert.deepEqual((await outstanding(sender)).pending.map(p=>p.id),[answerRequest.id]);
  const reply = { to:'sender', marker:'ANSWER', subject:'PROJ-1',reply_to:answerRequest.id };
  await restarted.send({...reply,thread:'other-thread'});
  assert.equal((await outstanding(sender)).pending.length,1);
  await restarted.send(reply);
  assert.deepEqual((await outstanding(sender)).pending, []);
  assert.equal(hub.box('sender').inbox.filter(i=>i.envelope.reply_to===original.id).length,1);
});

it('previews and applies retention without dropping unread mail, unresolved records or protected replay IDs', async () => {
  const transport = local('sender'), receiveAdapter = local('reader');
  const now = new Date('2026-12-08T09:00:00Z');
  const reader = makeRouter([receiveAdapter], { now:()=>now });
  const ctx = {router:reader,sink:reader.sink,adapters:reader.adapters};
  const old = {ts:'2026-01-01T00:00:00Z'};
  const seen = message(old), unread=message(old), queued=message({...old,marker:'HANDOFF'});
  for(const e of [seen,unread,queued]) await transport.send(e);
  reader.sink.write(queued);
  const {messages} = await reader.receive();
  await reader.markHandled(messages.filter(m=>m.envelope.id!==unread.id));
  const before=await receiveAdapter.history();
  const preview = await compact(ctx, { days: 30, replayDays: 30 });
  assert.equal(preview.by_kind.inbox, 1);
  assert.ok(preview.bytes > 0);
  assert.deepEqual(await receiveAdapter.history(), before);
  const report = await compact(ctx, { days: 30, replayDays: 30, apply: true });
  assert.equal(report.bytes,preview.bytes);
  assert.deepEqual(new Set((await receiveAdapter.history()).map(m=>m.envelope.id)),new Set([unread.id,queued.id]));
  assert.equal((await transport.send(seen)).duplicate,true);
  assert.equal(reader.sink.list()[0].id,queued.id);
});

it('compacts expired rejection markers stored via state.rejection while preserving recent ones', async () => {
  const receiveAdapter = local('reader');
  const now = new Date('2026-12-08T09:00:00Z');
  const reader = makeRouter([receiveAdapter], { now: () => now });
  const ctx = { router: reader, sink: reader.sink, adapters: reader.adapters };

  reader.state.rejection('reader', receiveAdapter.name, '0000000000000001', 'not_allowed');
  reader.state.rejection('reader', receiveAdapter.name, '0000000000000002', 'not_allowed');
  assert.equal(reader.state.rejection('reader', receiveAdapter.name, '0000000000000001'), 'not_allowed');
  assert.equal(reader.state.rejection('reader', receiveAdapter.name, '0000000000000002'), 'not_allowed');

  const rejDir = path.join(reader.state.dir, 'rejections', 'reader', receiveAdapter.name);
  const files = fs.readdirSync(rejDir).sort();
  assert.equal(files.length, 2);

  // Determine which hash corresponds to cursor 1 vs cursor 2 by matching SHA-256 or reading/testing both.
  const { createHash } = await import('node:crypto');
  const oldKey = createHash('sha256').update('0000000000000001').digest('hex');
  const freshKey = createHash('sha256').update('0000000000000002').digest('hex');
  const oldTime = new Date('2026-01-01T00:00:00Z');
  fs.utimesSync(path.join(rejDir, oldKey), oldTime, oldTime);
  fs.utimesSync(path.join(rejDir, freshKey), now, now);

  const preview = await compact(ctx, { days: 30, replayDays: 30 });
  assert.equal(preview.by_kind.rejections, 1);
  assert.equal(reader.state.rejection('reader', receiveAdapter.name, '0000000000000001'), 'not_allowed');

  const report = await compact(ctx, { days: 30, replayDays: 30, apply: true });
  assert.equal(report.by_kind.rejections, 1);
  assert.equal(reader.state.rejection('reader', receiveAdapter.name, '0000000000000001'), undefined);
  assert.equal(reader.state.rejection('reader', receiveAdapter.name, '0000000000000002'), 'not_allowed');
});

it('does not repeatedly drain a healthy idle inbox and still wakes exactly for scheduled delivery', async () => {
  const {watchInbox}=await import('../lib/watch.mjs');
  const peer=local('reader'), reader=makeRouter([peer]);
  let calls=0;
  reader.nextAnnouncements=async () => {
    calls++;
    return {messages:calls===2?[{scheduled:true}]:[],errors:[],rejected:[],next_wake:calls===1?Date.now()+80:null};
  };
  const out=[];
  const emitted=await watchInbox(reader,{limit:1,reconcileMs:5,deadline:Date.now()+2000,
    onBatch:m=>out.push(...m),onError:message=>assert.fail(message)});
  assert.equal(emitted,1);
  assert.deepEqual(out,[{scheduled:true}]);
  assert.equal(calls,2);
});

it('retries only an originally unresolved role member when its address becomes available', async () => {
  const hub=new FakeHub();
  const transport=new FakeAdapter({agent:'sender',hub,capabilities:{agent_id_addresses:false}});
  const registry={roles:{review:['first','second']},agents:{
    sender:{may_send:'*',addresses:{fake:'sender'}},first:{addresses:{fake:'old-address'}},second:{},later:{addresses:{fake:'new-member'}}
  }};
  const initial=makeRouter([transport],{overrides:{registry}});
  const posted=await initial.send({to:'review',marker:'PROGRESS',subject:'PROJ-1',submission_id:'partial-role'});
  assert.deepEqual(posted.missing.map(m=>m.agent),['second']);
  registry.agents.second.addresses={fake:'resolved-address'};
  registry.roles.review.push('later');
  const retried=makeRouter([transport.reopen()],{overrides:{registry}});
  const sentTo=[], adapter=retried.adapters.get('fake'), send=adapter.send.bind(adapter);
  adapter.send=(e,opts)=>{sentTo.push(...opts.recipients);return send(e,opts);};
  const result=await retried.retrySubmission('partial-role');
  assert.equal(result.envelope.id,posted.envelope.id);
  assert.deepEqual(result.missing,[]);
  assert.deepEqual(sentTo,['resolved-address']);
  assert.equal(hub.box('old-address').inbox.length,1);
  assert.equal(hub.box('resolved-address').inbox.length,1);
  assert.equal(hub.box('new-member').inbox.length,0);
});
