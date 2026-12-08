import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {test} from 'node:test';
import {NatsProtocolStore} from '../lib/protocol-storage.mjs';
import {binary,startJetStreamServer} from './helpers/nats-server.mjs';

// The broker grants in NATS.md ("JetStream permissions"), checked against a real broker: a reader login
// can read the registry and write only its own session's receipts, and cannot publish a version or stage.

const login=()=>randomBytes(18).toString('hex');
const account=(user,secret,permissions)=>({user,['pass'+'word']:secret,...(permissions&&{permissions})});
const bucket='TEAM_PROTOCOL',mine='a'.repeat(64),theirs='b'.repeat(64);
const seq=n=>String(n).padStart(12,'0');
const readerGrants=[
  '$JS.API.STREAM.INFO.KV_'+bucket,'$JS.API.STREAM.MSG.GET.KV_'+bucket,'$JS.API.DIRECT.GET.KV_'+bucket+'.>',
  '$KV.'+bucket+'.receipts.'+mine+'.*',
];

test('a reader login reads the registry and writes only its own receipts',{skip:!binary,timeout:30000},async t=>{
  const pw={admin:login(),reader:login()};
  const broker=await startJetStreamServer({users:[
    account('admin',pw.admin),
    account('reader',pw.reader,{publish:{allow:readerGrants},subscribe:{allow:['_INBOX.reader.>','$KV.'+bucket+'.versions.*']}}),
  ]});
  const base={servers:broker.servers,bucket,user_env:'U',password_env:'P',timeout_ms:1500};
  const admin=new NatsProtocolStore({config:{...base,provision:true},env:{U:'admin',P:pw.admin}});
  const reader=new NatsProtocolStore({config:{...base,inbox_prefix:'_INBOX.reader'},env:{U:'reader',P:pw.reader}});
  t.after(async()=>{await admin.close();await reader.close();await broker.stop();});

  assert.equal(await admin.create('versions.'+seq(1),{n:1}),true);
  assert.deepEqual(await reader.read('versions.'+seq(1)),{n:1});

  const key='receipts.'+mine+'.'+seq(1);
  assert.deepEqual(await reader.receipt(key,{status:'loaded'},()=>false),{status:'loaded'});
  assert.deepEqual(await reader.receiptKeys(),[key]);

  await assert.rejects(reader.create('versions.'+seq(2),{n:2}),/Permissions Violation/);
  await assert.rejects(reader.create('stages.'+seq(2),{n:2}),/Permissions Violation/);
  await assert.rejects(reader.receipt('receipts.'+theirs+'.'+seq(1),{status:'forged'},()=>false),/Permissions Violation/);
  assert.equal(await admin.read('versions.'+seq(2)),null,'nothing was written');
  assert.equal(await admin.read('receipts.'+theirs+'.'+seq(1)),null,'no receipt was forged');
});

test('without the read grants a reader is refused, so a missing grant is not silent',{skip:!binary,timeout:30000},async t=>{
  const pw={admin:login(),blind:login()};
  const broker=await startJetStreamServer({users:[
    account('admin',pw.admin),
    account('blind',pw.blind,{publish:{allow:['$KV.'+bucket+'.receipts.'+mine+'.*']},subscribe:{allow:['_INBOX.blind.>']}}),
  ]});
  const base={servers:broker.servers,bucket,user_env:'U',password_env:'P',timeout_ms:1500};
  const admin=new NatsProtocolStore({config:{...base,provision:true},env:{U:'admin',P:pw.admin}});
  const blind=new NatsProtocolStore({config:{...base,inbox_prefix:'_INBOX.blind'},env:{U:'blind',P:pw.blind}});
  t.after(async()=>{await admin.close();await blind.close();await broker.stop();});
  await admin.create('versions.'+seq(1),{n:1});
  await assert.rejects(blind.read('versions.'+seq(1)),/Permissions Violation/);
});
