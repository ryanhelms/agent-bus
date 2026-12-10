import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomBytes} from 'node:crypto';
import {test} from 'node:test';
import {mk} from './helpers/conformance.mjs';
import {agentToken} from '../lib/adapters/nats-subjects.mjs';
import {createMailbox,mailboxBuckets} from '../lib/mailbox.mjs';
import {openJetStream} from '../lib/nats-client.mjs';
import {DEFAULTS} from '../lib/config.mjs';
import {identityDirectory} from '../lib/identity-directory.mjs';
import {mailboxGrants,directoryGrants,authorityGrants,extensionGrants,messagingGrants,protocolPublisherGrants,protocolReaderGrants} from '../lib/nats-grants.mjs';
import {NatsProtocolStore} from '../lib/protocol-storage.mjs';
import {binary,natsFixture,startJetStreamServer} from './helpers/nats-server.mjs';

// The broker grants in NATS.md, checked against a real broker with restricted logins.
// A wrong grant shows up as a "Permissions Violation" or a hang, so each role is exercised through the code that uses it.

const login=()=>randomBytes(18).toString('hex');
const account=(user,secret,permissions)=>({user,['pass'+'word']:secret,...(permissions&&{permissions})});
const base='TEAM_MAILBOX';

function mailboxFor(broker,user,secret,agent,extra={}){
  const config=structuredClone(DEFAULTS);
  config.agent=agent;
  config.root=fs.mkdtempSync(path.join(os.tmpdir(),'agent-bus-grants-'));
  config.record.queue_dir=path.join(config.root,'records');
  config.mailbox={type:'nats',servers:broker.servers,bucket:base,provision:false,inbox_prefix:'_INBOX.'+agent,user_env:'U',password_env:'P',timeout_ms:1500,...extra};
  const box=createMailbox({config,agent,env:{U:user,P:secret}});
  return {box,config,done:async()=>{await box.close();fs.rmSync(config.root,{recursive:true,force:true});}};
}

test('a mailbox owner keeps state in its own bucket and is refused another agent\'s',{skip:!binary,timeout:30000},async t=>{
  const pw={ops:login(),alice:login()};
  const broker=await startJetStreamServer({users:[
    account('ops',pw.ops),
    account('alice',pw.alice,mailboxGrants({bucket:base,agent:'alice'})),
  ]});
  const ops=await openJetStream({servers:broker.servers,user_env:'U',password_env:'P',timeout_ms:1500},{env:{U:'ops',P:pw.ops}});
  const names={alice:mailboxBuckets({bucket:base},'alice'),bob:mailboxBuckets({bucket:base},'bob')};
  for(const n of [names.alice.mailbox,names.bob.mailbox]) await ops.kv(n,{create:true});
  const alice=mailboxFor(broker,'alice',pw.alice,'alice');
  t.after(async()=>{await alice.done();await ops.close();await broker.stop();});

  assert.equal(await alice.box.state.isHandled('alice','m1'),false);
  await alice.box.state.markHandled('alice','m1','ack');
  assert.equal(await alice.box.state.isHandled('alice','m1'),true);

  // Another agent's mailbox bucket is out of reach: reading it, and writing to it.
  const other=mailboxFor(broker,'alice',pw.alice,'bob');
  t.after(other.done);
  await assert.rejects(other.box.state.markHandled('bob','m1','ack'),/Permissions Violation/);
});

function directoryFor(broker,user,secret,bucket){
  const config={...structuredClone(DEFAULTS),identity:{directory:{type:'nats',servers:broker.servers,bucket,provision:false,inbox_prefix:'_INBOX.session',user_env:'U',password_env:'P',timeout_ms:1500}}};
  return identityDirectory(config,{U:user,P:secret});
}

test('the identity directory: a session login reads and records, a read-only login cannot record, a blind login is refused',{skip:!binary,timeout:30000},async t=>{
  const bucket='TEAM_IDENTITIES';
  const pw={ops:login(),session:login(),reader:login(),blind:login()};
  const broker=await startJetStreamServer({users:[
    account('ops',pw.ops),
    account('session',pw.session,directoryGrants({bucket})),
    account('reader',pw.reader,directoryGrants({bucket,write:false})),
    // An empty allow list means "no restriction" to the broker, so a login with no grants still needs one unrelated subject.
    account('blind',pw.blind,{publish:{allow:['unrelated.subject']},subscribe:{allow:['_INBOX.session.>']}}),
  ]});
  const ops=await openJetStream({servers:broker.servers,user_env:'U',password_env:'P',timeout_ms:1500},{env:{U:'ops',P:pw.ops}});
  await ops.kv(bucket,{create:true});
  t.after(async()=>{await ops.close();await broker.stop();});

  const session=directoryFor(broker,'session',pw.session,bucket);
  assert.equal(await session.read('registrations'),null);
  assert.deepEqual(await session.change('registrations',()=>({rows:[1]})),{rows:[1]});
  assert.deepEqual(await session.change('registrations',v=>({rows:[...v.rows,2]})),{rows:[1,2]});
  assert.deepEqual(await session.read('registrations'),{rows:[1,2]});

  const reader=directoryFor(broker,'reader',pw.reader,bucket);
  assert.deepEqual(await reader.read('registrations'),{rows:[1,2]});
  await assert.rejects(reader.change('registrations',v=>({rows:[...v.rows,3]})),e=>e.code==='identity_unavailable'||/unavailable/i.test(e.message));
  assert.deepEqual(await session.read('registrations'),{rows:[1,2]},'the refused write changed nothing');

  await assert.rejects(directoryFor(broker,'blind',pw.blind,bucket).read('registrations'),e=>/unavailable/i.test(e.message));
});

test('the messaging authority runs on its restricted login: messages, private rooms and a restart all work',{skip:!binary,timeout:60000},async t=>{
  const f=await natsFixture({strictAuthority:true});
  t.after(()=>f.cleanup());
  const {a,b}=f.adapters;
  await a.createRoom({name:'office',private:true});
  await a.invite('office',[b.agent]);
  // A refused core publish is dropped without an error, so a missing wake grant would pass silently. Listen for the wake itself.
  const {nc}=await b.connect();
  const woken=new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(Error('no wake-up arrived: the authority may lack the wake grant')),3000);
    nc.subscribe('testbus.wake.'+agentToken(b.agent),{max:1,callback:()=>{clearTimeout(timer);resolve();}});
  });
  await nc.flush();
  const first=mk({to:b.agent,body:'hello'});
  await a.send(first);
  await woken;
  assert.deepEqual((await f.reopen(b).history()).map(x=>x.envelope.id).slice(-1),[first.id]);
  await f.stopAuthority();
  await f.startAuthority();
  const second=mk({to:b.agent,body:'after restart'});
  await a.send(second);
  assert.deepEqual((await f.reopen(b).history()).map(x=>x.envelope.id).slice(-2),[first.id,second.id]);
});

test('the protocol publisher writes versions and stages, a reader writes only its own receipts',{skip:!binary,timeout:30000},async t=>{
  const bucket='TEAM_PROTOCOL',session='a'.repeat(64),seq=n=>String(n).padStart(12,'0');
  const pw={ops:login(),publisher:login(),reader:login()};
  const broker=await startJetStreamServer({users:[
    account('ops',pw.ops),
    account('publisher',pw.publisher,protocolPublisherGrants({bucket})),
    account('reader',pw.reader,protocolReaderGrants({bucket,session})),
  ]});
  const base={servers:broker.servers,bucket,user_env:'U',password_env:'P',timeout_ms:1500};
  const ops=new NatsProtocolStore({config:{...base,provision:true},env:{U:'ops',P:pw.ops}});
  const publisher=new NatsProtocolStore({config:{...base,inbox_prefix:'_INBOX.publisher'},env:{U:'publisher',P:pw.publisher}});
  const reader=new NatsProtocolStore({config:{...base,inbox_prefix:'_INBOX.session'},env:{U:'reader',P:pw.reader}});
  t.after(async()=>{await ops.close();await publisher.close();await reader.close();await broker.stop();});
  await ops.create('versions.'+seq(0),{n:0});

  assert.equal(await publisher.create('stages.'+seq(1),{n:1}),true);
  assert.equal(await publisher.create('versions.'+seq(1),{n:1}),true);
  assert.deepEqual(await reader.read('versions.'+seq(1)),{n:1});
  await assert.rejects(reader.create('versions.'+seq(2),{n:2}),/Permissions Violation/);
  await assert.rejects(reader.create('stages.'+seq(2),{n:2}),/Permissions Violation/);
  assert.deepEqual(await publisher.receipt('receipts.'+session+'.'+seq(1),{status:'loaded'},()=>false),{status:'loaded'},'a publisher session records its own receipt too');
});

test('the authority\'s grants cover its nonce stream and nothing beyond its own namespace',{skip:!binary,timeout:30000},async t=>{
  const namespace='testbus',stream='ABNONCE_'+namespace,pw={ops:login(),authority:login()};
  const broker=await startJetStreamServer({users:[
    account('ops',pw.ops),
    account('authority',pw.authority,authorityGrants({namespace})),
  ]});
  const cfg={servers:broker.servers,user_env:'U',password_env:'P',timeout_ms:1500};
  const ops=await openJetStream(cfg,{env:{U:'ops',P:pw.ops}});
  await ops.jsm.streams.add({name:stream,subjects:[namespace+'.nonces.*'],storage:'file',max_age:90_000_000_000,retention:'limits',discard:'new',deny_delete:true,deny_purge:true});
  const authority=await openJetStream({...cfg,inbox_prefix:'_INBOX.authority'},{env:{U:'authority',P:pw.authority}});
  t.after(async()=>{await authority.close();await ops.close();await broker.stop();});

  assert.equal((await authority.jsm.streams.info(stream)).config.name,stream);
  await authority.js.publish(namespace+'.nonces.one',new Uint8Array(),{expect:{streamName:stream,lastSubjectSequence:0}});
  await assert.rejects(authority.js.publish(namespace+'.nonces.one',new Uint8Array(),{expect:{streamName:stream,lastSubjectSequence:0}}),e=>/wrong last sequence/i.test(e.message),'the second use of a nonce is refused by the stream, not the grants');
  await assert.rejects(authority.jsm.streams.add({name:'ABUS_other',subjects:['other.events']}),/Permissions Violation/);
  await assert.rejects(authority.jsm.streams.delete(stream),/Permissions Violation/);
});

test('extensionGrants enforces read-only tap vs bridge RPC permissions on a real broker', { skip: !binary, timeout: 30000 }, async (t) => {
  const ns = 'extbridge';
  const pw = { ops: login(), authority: login(), tap: login(), bridge: login(), alice: login() };
  const broker = await startJetStreamServer({
    users: [
      account('ops', pw.ops),
      account('authority', pw.authority, authorityGrants({ namespace: ns })),
      account('tapext', pw.tap, extensionGrants({ namespace: ns, inboxPrefix: '_INBOX.tapext' })),
      account('bridgeext', pw.bridge, extensionGrants({ namespace: ns, inboxPrefix: '_INBOX.bridgeext', bridge: true, agents: ['bob'] })),
      account('alice', pw.alice, messagingGrants({ namespace: ns, agent: 'alice' })),
    ],
  });
  const baseCfg = { servers: broker.servers, namespace: ns, user_env: 'U', password_env: 'P', poll_ms: 50, rpc_timeout_ms: 2500 };
  const { provisionNatsStreams, serveNatsAuthority } = await import('../lib/adapters/nats-authority.mjs');
  const { NatsAdapter } = await import('../lib/adapters/nats.mjs');
  await provisionNatsStreams({ config: { ...baseCfg, provision: true }, env: { U: 'ops', P: pw.ops } });

  const controller = new AbortController();
  let ready;
  const started = new Promise((r) => { ready = r; });
  const running = serveNatsAuthority({
    config: { ...baseCfg, provision: false, inbox_prefix: '_INBOX.authority' },
    env: { U: 'authority', P: pw.authority },
    signal: controller.signal,
    onReady: ready,
  });
  await started;

  const alice = new NatsAdapter({ agent: 'alice', config: baseCfg, env: { U: 'alice', P: pw.alice } });
  const bridgedBob = new NatsAdapter({ agent: 'bob', config: { ...baseCfg, inbox_prefix: '_INBOX.bridgeext' }, env: { U: 'bridgeext', P: pw.bridge } });
  const tapConn = await openJetStream({ ...baseCfg, inbox_prefix: '_INBOX.tapext' }, { env: { U: 'tapext', P: pw.tap } });
  const bridgeConn = await openJetStream({ ...baseCfg, inbox_prefix: '_INBOX.bridgeext' }, { env: { U: 'bridgeext', P: pw.bridge } });
  t.after(async () => {
    await Promise.allSettled([alice.close(), bridgedBob.close(), tapConn.close(), bridgeConn.close()]);
    controller.abort();
    await running.catch(() => {});
    await broker.stop();
  });

  // Bridge login can submit messages via authority RPC for its granted agent 'bob' and read the event stream.
  const msg = mk({ from: 'bob', to: 'alice', body: 'bridged over extensionGrants' });
  await bridgedBob.send(msg);
  assert.deepEqual((await alice.history()).map((m) => m.envelope.id), [msg.id]);
  assert.equal((await tapConn.jsm.streams.info('ABUS_' + ns)).state.messages, 1);
  assert.equal((await bridgeConn.jsm.streams.info('ABUS_' + ns)).state.messages, 1);

  // Neither tap nor bridge login can directly publish onto the raw event journal or create streams.
  await assert.rejects(tapConn.js.publish(`${ns}.events`, new Uint8Array()), /Permissions Violation/);
  await assert.rejects(bridgeConn.js.publish(`${ns}.events`, new Uint8Array()), /Permissions Violation/);
  await assert.rejects(tapConn.jsm.streams.add({ name: 'ABUS_evil', subjects: ['evil.events'] }), /Permissions Violation/);
});
