import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {DEFAULTS} from '../lib/config.mjs';
import {createContext} from '../lib/context.mjs';
import {ensureIdentity,publicIdentity,importIdentityBinding,verifyBusOperation} from '../lib/identity.mjs';
import {identityCommand} from '../lib/identity-command.mjs';
import {parseText,toText,createEnvelope} from '../lib/envelope.mjs';

function world(t,policy='separate'){
  const base=fs.mkdtempSync(path.join(os.tmpdir(),'bus-id-'));t.after(()=>fs.rmSync(base,{recursive:true,force:true}));
  const dir=path.join(base,'authority');fs.mkdirSync(dir);
  const local=path.join(base,'transport');
  const cwd=path.join(base,'Brand Sketches');fs.mkdirSync(cwd);
  const config=(root)=>({...structuredClone(DEFAULTS),root:path.join(base,root),agent:null,
    identity:{directory:dir,collision_policy:policy},adapters:{local:{type:'local',root:local}},
    record:{...DEFAULTS.record,queue_dir:path.join(base,root,'records')}});
  const opts=(cfg,session,extra={})=>({config:cfg,cwd,principal:cfg.agent,host:'codex',session,
    env:{AGENT_BUS_CONNECTION_ID:'client-one',HOME:path.join(base,'home')},...extra});
  return {base,dir,cwd,config,opts};
}
test('named and untitled sessions, direct CLI, alias ambiguity, stable rename and separate devices',async t=>{
  const w=world(t),a=w.config('a'),b=w.config('b');
  const cli=w.opts(a,null,{host:'cli'});
  const fallback=await ensureIdentity(cli);
  assert.match(fallback.address,/^brand-sketches-cli-[a-f0-9]+$/);
  assert.equal((await ensureIdentity(cli)).address,fallback.address);
  fs.mkdirSync(path.join(w.cwd,'.git'));
  const untitled=await ensureIdentity(w.opts(a,'one'));
  assert.equal(untitled.alias,'brand-sketches-codex');assert.equal(untitled.source,'repository');
  const first=await ensureIdentity(w.opts(a,'two',{title:'Review API changes'}));
  const second=await ensureIdentity(w.opts(b,'two',{title:'Review API changes'}));
  assert.notEqual(first.address,second.address);
  await first.refresh();
  assert.throws(()=>first.lookup('review-api-changes'),{code:'ambiguous_address'});
  assert.equal(first.lookup(second.address).address,second.address);
  const renamed=await ensureIdentity(w.opts(a,'two',{rename:'API captain'}));
  assert.equal(renamed.address,first.address);assert.equal(renamed.mailbox,first.mailbox);
  assert.equal(renamed.lookup('review-api-changes').address,second.address);
  assert.equal((await ensureIdentity(w.opts(a,'two',{title:'Original host title'}))).alias,'api-captain');
  assert.ok(!JSON.stringify(publicIdentity(first)).includes(w.base));
  const proof=first.signProtocolReceipt({session:first.address,agent:first.agent,revision:2});
  assert.equal(second.verifyProtocolReceipt({revision:2,agent:first.agent,session:first.address},proof),true);
  assert.equal(second.verifyProtocolReceipt({revision:3,agent:first.agent,session:first.address},proof),false);
});

test('ask assigns a provisional address, honors first registration, allows explicit rename and rejects an untrusted device',async t=>{
  const w=world(t,'ask'),a=w.config('a'),b=w.config('b');
  const f=await ensureIdentity(w.opts(a,'one',{title:'same'}));
  const dup=await ensureIdentity(w.opts(b,'one',{title:'same'}));
  assert.ok(dup.address);assert.equal(dup.needs_name,true);await assert.rejects(dup.refresh({write:true}),{code:'name_required'});
  assert.equal((await ensureIdentity(w.opts(a,'one',{title:'same'}))).needs_name,false);
  const renamed=await ensureIdentity(w.opts(b,'one',{rename:'Distinct'}));
  assert.equal(renamed.address,dup.address);assert.equal(renamed.writable,true);
  const ctx=createContext({config:a,identity:f});
  ctx.config.registry.agents={admin:{may_send:'*'}};ctx.config.registry.approvers=['admin'];
  const title=await ensureIdentity(w.opts(a,'attacker',{title:'admin'}));
  assert.equal(title.principal,null);assert.equal(createContext({config:a,identity:title}).router.isApprover(),false);
  const attacker=(await ensureIdentity(w.opts(b,'unexpected',{principal:'admin',title:'Made up'})));
  await title.refresh();
  assert.equal(title.ownerOf(attacker.address),null);
  assert.equal(title.lookup(attacker.address),null);
});
test('authorized shared inbox with concurrent single claims and private lease transfer',async t=>{
  const w=world(t,'shared'),a=w.config('a'),b=w.config('b');a.agent=b.agent='owner';
  const ao=w.opts(a,'one',{title:'Coordination'}),bo=w.opts(b,'two',{title:'Other'});
  const first=await ensureIdentity(ao),second=await ensureIdentity(bo);
  for(const c of [a,b])c.registry={roles:{},agents:{owner:{may_send:'*',identity_devices:[first.device,second.device]}}};
  const joined=await ensureIdentity({...bo,join:'Coordination'});
  assert.equal((await ensureIdentity({...bo,join:first.address})).mailbox,first.mailbox);
  const data={nonce:'request-one',reply:'_INBOX.fixture',payload:{address:joined.mailbox}};
  const proof=joined.signBusOperation('owner','history',data);
  const v={config:a,actor:'owner',endpoint:joined.mailbox,action:'history',data,proof};
  assert.equal(await verifyBusOperation(v),true);
  assert.equal(await verifyBusOperation({...v,data:{...data,reply:'other'}}),false);
  assert.equal(await verifyBusOperation({...v,actor:'admin'}),false);
  assert.equal(await verifyBusOperation({...v,endpoint:'someone-else'}),false);
  assert.equal(joined.mailbox,first.mailbox);assert.notEqual(joined.address,first.address);
  await first.refresh();assert.equal(first.lookup('coordination').mailbox,first.mailbox);
  const m=[{envelope:{id:'abcdefgh1234'}}],handled=[];
  const op=async chosen=>{await new Promise(r=>setTimeout(r,2));handled.push(...chosen)};
  await Promise.all([first.withAckClaims(m,op),joined.withAckClaims(m,op)]);
  assert.equal(handled.length,1);assert.equal(await joined.handled(m[0].envelope.id),true);
  const exported=path.join(w.base,'binding');
  first.exportBinding(exported);assert.equal(fs.statSync(exported).mode&0o777,0o600);
  const transferred=w.opts(b,'transfer',{connection:'different-client'});
  importIdentityBinding(transferred,exported);
  const standby=await ensureIdentity(transferred);
  assert.equal(standby.address,first.address);assert.equal(standby.writable,false);
  await assert.rejects(standby.refresh({write:true}),{code:'lease_held'});
  await ensureIdentity({...transferred,takeover:true});
  await assert.rejects(first.refresh({write:true}),{code:'lease_held'});
});
test('title routes to the correct host session and signatures survive text carriage',async t=>{
  const w=world(t),a=w.config('machine'),op=w.opts(a,'alpha',{title:'alpha title'}),other=w.opts(a,'beta',{host:'claude',title:'beta title'});
  const alice=await ensureIdentity(op),bob=await ensureIdentity(other);
  const sender=createContext({config:a,identity:alice}).router,receiver=createContext({config:a,identity:bob}).router;
  const sent=await sender.send({to:'beta-title',marker:'QUESTION',subject:'Review',body:'hello'});
  assert.equal(sent.envelope.to,bob.mailbox);assert.equal(sent.envelope.from,alice.mailbox);
  const msgs=await receiver.receive({unhandled:true});assert.equal(msgs.messages.length,1);
  const wire=parseText(toText(sent.envelope),{markers:a.markers});assert.equal(bob.verifyEnvelope(wire),true);
  assert.equal(bob.verifyEnvelope({...wire,body:'changed'}),false);
  assert.equal(bob.verifyEnvelope(createEnvelope({...wire,session_auth:undefined},{markers:a.markers})),false);
});
test('SessionStart and first-use resolution agree without reading a transcript',async t=>{
  const w=world(t),cfg=w.config('worker');
  const configfile=path.join(w.base,'global.json');fs.writeFileSync(configfile,JSON.stringify(cfg));
  const script=fileURLToPath(new URL('../hooks/session-start.mjs',import.meta.url));
  for(const host of ['codex','claude']){
    const session=host+'-1';
    const env={...process.env,AGENT_BUS_CONFIG:configfile,AGENT_BUS_ROOT:cfg.root,AGENT_BUS_CONNECTION_ID:'test',AGENT_BUS_HOST:host,AGENT_BUS_SESSION_ID:session};
    const res=spawnSync(process.execPath,[script,host],{env,encoding:'utf8',input:JSON.stringify({hook_event_name:'SessionStart',session_id:session,session_title:'Quick review',cwd:w.cwd,transcript_path:'/must-not-be-read'})});
    assert.equal(res.status,0);
    const info=await identityCommand({args:['ensure'],config:cfg,env,cwd:w.cwd});
    assert.equal(info.alias,'quick-review');
    const context=JSON.parse(res.stdout).hookSpecificOutput.additionalContext;
    assert.ok(context.includes(info.address));
    assert.ok(/^[0-9a-f]{64}$/.test(info.protocol_revision));
    assert.ok(context.includes(info.protocol_revision));
    assert.equal(info.writable,true);
  }
});

test('JetStream coordinates independent devices and recovers disconnected bindings',{skip:!process.env.AGENT_BUS_NATS_SERVER},async t=>{
  const {spawn}=await import('node:child_process');
  const {once}=await import('node:events');
  const w=world(t,'shared'),ports=path.join(w.base,'ports');fs.mkdirSync(ports);
  const server=spawn(process.env.AGENT_BUS_NATS_SERVER,['-js','-a','127.0.0.1','-p','-1','--ports_file_dir',ports,'-sd',path.join(w.base,'store')],{stdio:'ignore'});
  const stopped=once(server,'exit');t.after(async()=>{server.kill();await stopped;});
  let port;
  for(let i=0;i<100;i++){
    const name=fs.readdirSync(ports)[0];
    if(name){port=new URL(JSON.parse(fs.readFileSync(path.join(ports,name),'utf8')).nats[0]).port;break;}
    await new Promise(r=>setTimeout(r,20));
  }
  assert.ok(port,'test broker did not publish a port');
  const a=w.config('a'),b=w.config('b');
  for(const c of [a,b]){c.identity.directory={type:'nats',servers:['nats://127.0.0.1:'+port],bucket:'AGENT_BUS_TEST_IDENTITIES',provision:true,timeout_ms:1000};c.agent='owner';}
  const optA=w.opts(a,'one',{title:'Shared'}),optB=w.opts(b,'two',{title:'Peer'});
  const [me,peer]=await Promise.all([ensureIdentity(optA),ensureIdentity(optB)]);
  assert.ok(me.online&&peer.online);
  for(const c of [a,b])c.registry={roles:{},agents:{owner:{may_send:'*',identity_devices:[me.device,peer.device]}}};
  const joined=await ensureIdentity({...optB,join:'Shared'});assert.equal(joined.mailbox,me.mailbox);
  const ids=[];
  const work=async msgs=>ids.push(...msgs.map(m=>m.envelope.id));
  const messages=[{envelope:{id:'stable-test-delivery'}}];
  await Promise.all([me.withAckClaims(messages,work),joined.withAckClaims(messages,work)]);
  assert.deepEqual(ids,['stable-test-delivery']);
  server.kill();await stopped;
  const offline=await ensureIdentity(optA);
  assert.equal(offline.address,me.address);assert.equal(offline.online,false);assert.equal(offline.writable,false);
  await assert.rejects(offline.withAckClaims(messages,work),{code:'directory_offline'});
});

test('plain CLI keeps its established static box and gives the next directory an independent endpoint',async t=>{
  const w=world(t),config=w.config('main');
  config.agent='operator';config.registry={agents:{operator:{may_send:'*'}},roles:{}};
  const other=path.join(w.base,'another');fs.mkdirSync(other);
  const opts=w.opts(config,null,{host:'cli'});
  const first=await ensureIdentity(opts),second=await ensureIdentity({...opts,cwd:other});
  assert.equal(first.legacy,true);
  assert.equal(second.legacy,false);
  assert.equal(second.lookup('operator').address,first.address);
  const a=createContext({config,identity:first}),b=createContext({config,identity:second});
  assert.equal(a.router.self,'operator');assert.equal(b.router.self,second.address);
  await a.state.markHandled(a.router.self,'message-one','ack');
  assert.equal(await b.state.isHandled(b.router.self,'message-one'),false);
  assert.equal((await ensureIdentity(opts)).address,first.address);
});

test('coverage excludes untrusted principal declarations, name collisions and expired active leases',async t=>{
  const w=world(t,'ask'),a=w.config('a'),b=w.config('b');a.agent='operator';
  a.registry={agents:{operator:{may_send:'*'}},roles:{}};
  let time=Date.now();
  const now=()=>time;
  const main=await ensureIdentity(w.opts(a,'one',{title:'Visible',now}));
  await ensureIdentity(w.opts(a,'two',{title:'Visible',now}));
  await ensureIdentity(w.opts(b,'three',{principal:'operator',title:'Lookalike',now}));
  assert.deepEqual(await main.visibleSessions(),[{address:main.address,agent:'operator',lease_active:true}]);
  time+=61_000;
  assert.deepEqual(await main.visibleSessions(),[{address:main.address,agent:'operator',lease_active:false}]);
});

test('an abandoned shared ACK reuses the wire ID and original timestamp across a new claimant',async t=>{
  const w=world(t,'shared'),config=w.config('a');config.agent='operator';
  let time=Date.now();
  const opts={title:'common',now:()=>time};
  const first=await ensureIdentity(w.opts(config,'one',opts)),other=await ensureIdentity(w.opts(config,'two',opts));
  const message={envelope:{id:'message-one'}};
  let ack,wire;
  const input={from:first.mailbox,to:'other',marker:'ACK',subject:'Queued',reply_to:message.envelope.id};
  await assert.rejects(first.withAckClaims([message],async()=>{
    ack=await first.ackEnvelopeFields(message.envelope.id);
    wire=await first.bindAckProof(message.envelope.id,first.signEnvelope(createEnvelope({...input,...ack})));
    throw Error('simulated process exit');
  }),/simulated/);
  time+=121_000;
  await other.withAckClaims([message],async picked=>{
    assert.equal(picked.length,1);
    const fields=await other.ackEnvelopeFields(message.envelope.id);
    assert.equal(fields.id,ack.id);assert.equal(fields.ts,ack.ts);
    const retried=await other.bindAckProof(message.envelope.id,other.signEnvelope(createEnvelope({...input,...fields})));
    assert.deepEqual(retried,wire);
  });
  assert.equal(await first.handled(message.envelope.id),true);
});

test('a startup key failure gives a bounded diagnostic without injecting unverified instructions',t=>{
  const w=world(t),cfg=w.config('broken');
  cfg.protocol={directory:w.dir}; // A shared authority requires a pinned verifier.
  const file=path.join(w.base,'config.json');fs.writeFileSync(file,JSON.stringify(cfg));
  const script=fileURLToPath(new URL('../hooks/session-start.mjs',import.meta.url));
  const res=spawnSync(process.execPath,[script,'claude'],{encoding:'utf8',env:{...process.env,AGENT_BUS_CONFIG:file,AGENT_BUS_NO_PROJECT_CONFIG:'1',AGENT_BUS_ROOT:cfg.root},input:JSON.stringify({hook_event_name:'SessionStart',session_id:'bad',cwd:w.cwd})});
  const msg=JSON.parse(res.stdout).hookSpecificOutput.additionalContext;
  assert.match(msg,/startup failed \((?:protocol_keys|bad_config)\)/);
  assert.match(msg,/identity ensure/);
  assert.ok(!msg.includes(w.base));assert.ok(!msg.includes('protocol revision:'));
});

test('Codex title metadata uses the newest exact native ID and never follows a title-index symlink',async t=>{
  const w=world(t),c=w.config('machine');
  const who='aaaaaaaa-1234-5678-90ab-cccccccccccc';
  const home=path.join(w.base,'codex');fs.mkdirSync(home);
  const opts=w.opts(c,who,{env:{CODEX_HOME:home,HOME:w.base}});
  const file=path.join(home,'session_index.jsonl');
  const names=[{id:who,thread_name:'First name'},{id:who,thread_name:'Reviewed branch'},{id:who.slice(0,-1)+'d',thread_name:'Other session'}];
  fs.writeFileSync(file,names.map(x=>JSON.stringify(x)).join('\n'));
  const named=await ensureIdentity(opts);
  assert.equal(named.alias,'reviewed-branch');assert.equal(named.source,'title');
  fs.renameSync(file,file+'.saved');fs.symlinkSync(file+'.saved',file);
  const fresh=await ensureIdentity({...opts,config:w.config('other')});
  assert.equal(fresh.source,'folder');
});

test('a directory writer cannot forge or move a shared delivery claim',async t=>{
  const {hash}=await import('../lib/identity-host.mjs');
  const {identityDirectory}=await import('../lib/identity-directory.mjs');
  const w=world(t,'shared'),c=w.config('machine');
  const session=await ensureIdentity(w.opts(c,'one',{title:'Shared'})),dir=identityDirectory(c,{});
  await session.withAckClaims([{envelope:{id:'one'}}],async()=>{});
  assert.equal(await session.handled('one'),true);
  const key=id=>'ack-'+hash(session.mailbox+'\0'+id);
  const original=await dir.read(key('one'));
  await dir.change(key('two'),()=>original);
  await assert.rejects(session.handled('two'),{code:'claim_invalid'});
  await dir.change(key('one'),()=>({...original,done:false}));
  await assert.rejects(session.handled('one'),{code:'claim_invalid'});
});
