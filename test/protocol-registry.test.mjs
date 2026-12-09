import assert from 'node:assert/strict';
import {test} from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash,createHmac,randomBytes} from 'node:crypto';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {openProtocolRegistry,initProtocolKeys} from '../lib/protocol-registry.mjs';
import {builtinProtocol as builtin,validateBundle} from '../lib/protocol-bundle.mjs';

function fixture(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'bus-protocol-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const config={root,protocol:{publishers:['admin']}};
  const proofKey=randomBytes(32), mac=d=>createHmac('sha256',proofKey).update(JSON.stringify(d)).digest('hex');
  const identity={address:'session-one',agent:'alice',signProtocolReceipt:mac,verifyProtocolReceipt:(r,p)=>mac(r)===p};
  const open=async (opts={})=>{
    const r=await openProtocolRegistry({config,builtin,validateBundle,identity,...opts});
    t.after(()=>r.close());
    return r;
  };
  return {root,open,config,identity};
}
const bundle=n=>({...builtin,title:'Protocol '+n,instructions:'Follow published revision '+n});
const publish=(r,b,expectedRevision,actor='admin')=>r.publish(b,{expectedRevision,actor});
const until=async fn=>{for(let i=0;i<150;i++){if(await fn())return;await delay(20);}throw Error('timed out waiting for registry');};

test('immutable signed activation CAS, explicit key lifecycle, pinned history and signed rollback',async t=>{
  const {config,open,root}=fixture(t), a=await open(), b=await open();
  const genesis=await a.current();
  assert.equal(genesis.sequence,0);assert.equal(fs.existsSync(path.join(root,'protocol-keys')),false);
  await assert.rejects(publish(a,bundle(1),genesis.revision));
  const keys=initProtocolKeys({config});assert.deepEqual(initProtocolKeys({config}),keys);
  await assert.rejects(publish(b,bundle(1),genesis.revision,'alice'),{code:'protocol_forbidden'});
  const split=await Promise.allSettled([publish(a,bundle(1),genesis.revision),publish(b,bundle(2),genesis.revision)]);
  assert.equal(split.filter(r=>r.status==='fulfilled').length,1);
  assert.equal(split.find(r=>r.status==='rejected').reason.code,'protocol_conflict');
  const head=await a.current();
  assert.equal(head.sequence,1);assert.deepEqual(await b.get(head.revision),head);
  const next=await publish(b,bundle(3),head.revision);
  const back=await a.rollback(head.revision,{actor:'admin',expectedRevision:next.revision});
  assert.equal(back.sequence,3);assert.equal(back.digest,head.digest);assert.notEqual(back.revision,head.revision);
  assert.deepEqual((await a.versions()).map(x=>x.sequence),[3,2,1,0]);
  const cold=await open();assert.equal((await cold.current()).revision,back.revision);
  const file=path.join(root,'protocol-registry','versions','000000000003.json');
  fs.unlinkSync(file);
  await assert.rejects((await open()).current(),{code:'protocol_rewind'});
});

test('watch reload, tamper detection and authenticated persisted per-session delivery receipts',async t=>{
  const {config,open,root,identity}=fixture(t);
  initProtocolKeys({config});
  const reader=await open(), admin=await open(), seen=[], errors=[];
  const w=await reader.watch(s=>{seen.push(s);},{pollMs:35,onError:e=>errors.push(e.code)});
  t.after(()=>w.close());
  await until(()=>seen.length===1);
  const head=await publish(admin,bundle(2),seen[0].revision);
  await until(()=>seen.length===2);
  const data={session:identity.address,agent:identity.agent,revision:head.revision};
  await reader.receipt({...data,status:'delivered'});
  await reader.receipt({...data,status:'loaded'});
  await assert.rejects(reader.receipt({...data,session:'wrong',status:'loaded'}),{code:'protocol_receipt'});
  const fresh=await open();assert.equal((await fresh.receipts())[0].status,'delivered');
  const key=createHash('sha256').update(identity.address).digest('hex');
  const receiptFile=path.join(root,'protocol-registry','receipts',key,'000000000001','000000000001');
  const stored=JSON.parse(fs.readFileSync(receiptFile));
  stored.data.agent='intruder';fs.writeFileSync(receiptFile,JSON.stringify(stored));
  assert.deepEqual(await fresh.receipts(),[]);
  const file=path.join(root,'protocol-registry','versions','000000000001.json');
  const v=JSON.parse(fs.readFileSync(file));v.activation.bundle.instructions='changed';fs.writeFileSync(file,JSON.stringify(v));
  await assert.rejects((await open()).current(),{code:'protocol_invalid'});
  await until(()=>errors.includes('protocol_rewind'));
});

test('a verified unsupported activation can be reported and later rolled back',async t=>{
  const {config,open,identity}=fixture(t);initProtocolKeys({config});
  const admin=await open(), first=await admin.current(), next=await publish(admin,bundle(2),first.revision);
  const old=await open({validateBundle:v=>{if(v.title==='Protocol 2')throw Object.assign(Error('unsupported'),{code:'unsupported_protocol'});return validateBundle(v);}});
  await assert.rejects(old.current(),e=>e.code==='unsupported_protocol' && e.details.revision===next.revision);
  await old.receipt({session:identity.address,agent:identity.agent,revision:next.revision,status:'unsupported'});
  assert.equal((await old.receipts())[0].status,'unsupported');
  await admin.rollback(first.revision,{expectedRevision:next.revision,actor:'admin'});
  assert.equal((await old.current()).digest,first.digest);
});

test('NATS receives an authenticated publish live, CAS survives broker restart and old revisions stay readable',
  {skip:!process.env.AGENT_BUS_NATS_SERVER,timeout:25000},async t=>{
  const {root,config,identity,open}=fixture(t);
  const store=path.join(root,'broker');fs.mkdirSync(store);
  const bucket='PROTOCOL_TEST', stream='KV_'+bucket, prefix='protocol.reply.reader';
  const adminEnv={PC_USER:'admin',PC_PASS:randomBytes(24).toString('hex')};
  const readerEnv={PC_USER:'reader',PC_PASS:randomBytes(24).toString('hex')};
  const brokerUser=({PC_USER:user,PC_PASS:password})=>({user,password});
  const own=createHash('sha256').update(identity.address).digest('hex');
  const conf=path.join(store,'server.conf');
  fs.writeFileSync(conf,JSON.stringify({host:'127.0.0.1',port:-1,ports_file_dir:store,jetstream:{store_dir:path.join(store,'data')},
    authorization:{users:[brokerUser(adminEnv),{...brokerUser(readerEnv),permissions:{
      publish:{allow:['$JS.API.STREAM.INFO.'+stream,'$JS.API.STREAM.MSG.GET.'+stream,'$JS.API.DIRECT.GET.'+stream+'.>','$KV.'+bucket+'.receipts.'+own+'.*']},
      subscribe:{allow:[prefix+'.>','$KV.'+bucket+'.versions.*']}}}]}}),{mode:0o600});
  let proc,exited;
  async function start(){
    proc=spawn(process.env.AGENT_BUS_NATS_SERVER,['-c',conf],{stdio:'ignore'});
    exited=once(proc,'exit');
    let f;await until(()=>f=fs.readdirSync(store).find(n=>n.endsWith('_'+proc.pid+'.ports')));
    return JSON.parse(fs.readFileSync(path.join(store,f))).nats[0];
  }
  async function stop(){if(proc&&proc.exitCode===null){proc.kill('SIGTERM');await exited;}proc=null;}
  t.after(stop);
  config.protocol.registry={type:'nats',bucket,servers:[await start()],provision:true,timeout_ms:600,user_env:'PC_USER',password_env:'PC_PASS'};
  const {public_key_file}=initProtocolKeys({config});config.protocol.public_key_file=public_key_file;
  const admin=await open({env:adminEnv}),old=await admin.current(),changes=[];
  const limited=structuredClone(config);
  limited.protocol.registry.provision=false;limited.protocol.registry.inbox_prefix=prefix;
  const reader=await open({config:limited,env:readerEnv});
  await assert.rejects(publish(reader,bundle(4),old.revision)); // broker rejects authority writes even if given the signing key
  assert.equal(await admin.staged(),null);
  const w=await reader.watch(v=>changes.push(v),{pollMs:30000});await until(()=>changes.length===1);
  const next=await publish(admin,bundle(3),old.revision);
  await until(()=>changes.length===2);
  assert.equal(changes[1].revision,next.revision);
  await reader.receipt({session:identity.address,agent:identity.agent,revision:next.revision,status:'delivered'});
  w.close();await admin.close();await reader.close();await stop();
  config.protocol.registry.servers=[await start()];config.protocol.registry.provision=false;
  const replay=await open({env:adminEnv});
  assert.equal((await replay.current()).revision,next.revision);
  assert.equal((await replay.receipts())[0].status,'delivered');
  await assert.rejects(publish(replay,bundle(4),old.revision),{code:'protocol_conflict'});
});

test('an offline receipt is retained per session and synchronized after reconnect',async t=>{
  const {config,open,root,identity}=fixture(t);
  const keys=initProtocolKeys({config}), share=path.join(root,'mount'), away=share+'-offline';
  fs.mkdirSync(share);
  config.protocol.public_key_file=keys.public_key_file;
  config.protocol.registry={type:'filesystem',directory:share};
  initProtocolKeys({config});
  const r=await open(), head=await r.current(), next=await publish(r,bundle(2),head.revision);
  fs.renameSync(share,away);
  const data={session:identity.address,agent:identity.agent,revision:next.revision,status:'loaded'};
  assert.equal((await r.receipt(data)).synced,false);
  fs.renameSync(away,share);
  const replacement=await open();
  assert.equal((await replacement.receipts())[0].revision,next.revision);
});

test('staged activation survives a publisher crash between authority fences and activation',async t=>{
  const {config,open}=fixture(t);initProtocolKeys({config});
  config.adapters={one:{type:'nats',namespace:'one'},two:{type:'nats',namespace:'two'}};
  const first=new Map(),seen=[];
  const broken=await open({beforeActivate:async ({previous,next})=>{
    first.set('one',next.revision);seen.push(previous.revision);throw Error('publisher interrupted');
  }});
  const head=await broken.current();
  await assert.rejects(publish(broken,bundle(2),head.revision),/interrupted/);
  assert.equal((await broken.current()).revision,head.revision);
  const frozen=await broken.staged();
  assert.equal(frozen.revision,first.get('one'));
  const wrong=await open({config:{...config,adapters:{}}});
  await assert.rejects(wrong.resume({actor:'admin',expectedRevision:head.revision}),{code:'protocol_staged'});
  const replacement=await open({beforeActivate:async({previous,next,staged})=>{
    assert.equal(previous.revision,head.revision);
    assert.equal(next.revision,first.get('one'));
    assert.equal(staged.signature,(await replacement.stagedProof()).signature);
    first.set('two',next.revision);
  }});
  await assert.rejects(publish(replacement,bundle(3),head.revision),{code:'protocol_staged'});
  const ready=await replacement.resume({actor:'admin',expectedRevision:head.revision});
  assert.equal(ready.revision,frozen.revision);
  assert.equal(ready.revision,first.get('two'));
  assert.equal((await broken.current()).revision,ready.revision);
  assert.equal(await replacement.staged(),null);
});

test('shared POSIX registry separates publisher and receipt permissions; local records stay private', {skip:process.platform==='win32'}, async t=>{
  const {root,config,open,identity}=fixture(t);
  const shared=path.join(root,'share');
  fs.mkdirSync(shared,{mode:0o750});
  config.protocol.public_key_file=path.join(root,'keys','public.pem');
  config.protocol.registry={type:'filesystem',directory:shared};
  initProtocolKeys({config});
  const read=await open(), first=await read.current(), next=await publish(read,bundle(2),first.revision);
  const mode=file=>fs.statSync(file).mode&0o777;
  for(const d of ['versions','stages','receipts'])assert.equal(mode(path.join(shared,d)),0o750);
  assert.equal(mode(path.join(shared,'versions','000000000001.json')),0o640);
  assert.equal(mode(path.join(shared,'stages','000000000001.json')),0o640);
  await read.receipt({session:identity.address,agent:identity.agent,revision:next.revision,status:'loaded'});
  const hash=createHash('sha256').update(identity.address).digest('hex');
  assert.equal(mode(path.join(shared,'receipts',hash,'000000000001','000000000001')),0o640);
  config.protocol.publishers=[];
  await assert.rejects(publish(read,bundle(3),next.revision),{code:'protocol_forbidden'});
  const local=fixture(t);initProtocolKeys({config:local.config});const plain=await local.open();
  await publish(plain,bundle(1),(await plain.current()).revision);
  assert.equal(mode(path.join(local.root,'protocol-registry','versions','000000000001.json')),0o600);
});

test('a new plugin default preserves previously published history and pre-activation message revisions',async t=>{
  const {config,open}=fixture(t);initProtocolKeys({config});
  const old=await open(), original=await old.current(), first=await publish(old,bundle(2),original.revision);
  const replacement=await open({builtin:bundle(9)});
  assert.deepEqual(await replacement.current(),first);
  const before=await replacement.get(original.revision);
  assert.deepEqual(before,original);
  assert.ok((await replacement.versions()).every(row=>!('bundle' in row)&&!('baseline' in row)));
  const reverted=await replacement.rollback(original.revision,{expectedRevision:first.revision,actor:'admin'});
  assert.deepEqual(reverted.bundle,original.bundle);
});

test('even a correctly signed first activation cannot introduce a malformed baseline', async t=>{
  const {root,config,open}=fixture(t), keys=initProtocolKeys({config});
  const reg=await open(), genesis=await reg.current();
  await publish(reg,bundle(3),genesis.revision);
  const {canonical,hash}=await import('../lib/protocol-keys.mjs');
  const {sign}=await import('node:crypto');
  const file=path.join(root,'protocol-registry','versions','000000000001.json');
  const row=JSON.parse(fs.readFileSync(file));
  row.activation.baseline={unexpected:'unrecognized policy'};
  row.activation.previous=hash(canonical(['agent-bus-protocol-builtin-v1',hash(canonical(row.activation.baseline))]));
  row.signature=sign(null,Buffer.from(canonical(['agent-bus-protocol-activation-v1',row.activation])),
    fs.readFileSync(keys.signing_key_file)).toString('base64');
  fs.writeFileSync(file,JSON.stringify(row));
  await assert.rejects((await open()).current(),{code:'protocol_invalid'});
});

test('signed abortStage unbricks a stuck stage, public.pem has mode 0644, anchor uses pubkey hash, and readers enforce publishers',async t=>{
  const {root,config,open}=fixture(t);
  const keys=initProtocolKeys({config});
  assert.equal(fs.statSync(keys.public_key_file).mode & 0o777, 0o644);
  assert.equal(fs.statSync(keys.signing_key_file).mode & 0o777, 0o600);

  // Stuck stage aborted via signed abortStage(), allowing a fresh publish to succeed.
  const stuck=await open({beforeActivate:async()=>{throw Error('fence unreachable');}});
  const genesis=await stuck.current();
  await assert.rejects(publish(stuck,bundle(2),genesis.revision),/fence unreachable/);
  assert.ok(await stuck.staged());
  const aborted=await stuck.abortStage({actor:'admin',expectedRevision:genesis.revision,reason:'bad fence'});
  assert.equal(aborted.sequence,1);
  assert.equal(await stuck.staged(),null);
  const clean=await open();
  const v1=await publish(clean,bundle(3),genesis.revision);
  assert.equal(v1.sequence,1);
  assert.equal(v1.bundle.title,bundle(3).title);

  // Anchor directory is keyed by public key SHA-256 fingerprint, so copying/moving public_key_file still detects rewind.
  const copiedPub=path.join(root,'moved-public.pem');
  fs.copyFileSync(keys.public_key_file,copiedPub);
  fs.rmSync(path.join(root,'protocol-registry','versions','000000000001.json'));
  const readerMoved=await open({config:{...config,protocol:{...config.protocol,public_key_file:copiedPub}}});
  await assert.rejects(readerMoved.current(),{code:'protocol_rewind'});

  // Readers enforce configured protocol.publishers.
  const f2=fixture(t);
  initProtocolKeys({config:f2.config});
  const pubReg=await f2.open();
  const g2=await pubReg.current();
  await publish(pubReg,bundle(4),g2.revision,'admin');
  const strictReader=await f2.open({config:{...f2.config,protocol:{...f2.config.protocol,publishers:['other-admin']}}});
  await assert.rejects(strictReader.current(),{code:'protocol_invalid'});
});
