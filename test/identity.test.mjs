import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {DEFAULTS} from '../lib/config.mjs';
import {createContext} from '../lib/context.mjs';
import {ensureIdentity,listIdentitySessions,publicIdentity,importIdentityBinding,verifyBusOperation} from '../lib/identity.mjs';
import {identityCommand} from '../lib/identity-command.mjs';
import {launchIdentity,mcpHostEnvironment,identityEnvironment,HARNESS_ADAPTERS,normalizedHost,resolveHarnessAdapter} from '../lib/identity-host.mjs';
import {identityDirectory} from '../lib/identity-directory.mjs';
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

test('generalized AGENT_BUS_HOST, claude-code alias, and ANTIGRAVITY_CONVERSATION_ID auto-detection',async t=>{
  const w=world(t),cfg=w.config('multi');
  const repoDir=path.join(w.base,'repo-alpha');
  fs.mkdirSync(path.join(repoDir,'.git'),{recursive:true});

  // Auto-detect Antigravity via ANTIGRAVITY_CONVERSATION_ID.
  const antiA=await ensureIdentity({config:cfg,cwd:repoDir,env:{HOME:w.base,ANTIGRAVITY_CONVERSATION_ID:'conv-one'}});
  assert.equal(antiA.host,'antigravity');
  assert.equal(antiA.repository,'repo-alpha');
  assert.equal(antiA.alias,'repo-alpha-antigravity');
  assert.equal(publicIdentity(antiA).repository,'repo-alpha');

  // Same conversation ID resumes the same address; different ID allocates a distinct address.
  assert.equal((await ensureIdentity({config:cfg,cwd:repoDir,env:{HOME:w.base,ANTIGRAVITY_CONVERSATION_ID:'conv-one'}})).address,antiA.address);
  const antiB=await ensureIdentity({config:cfg,cwd:repoDir,env:{HOME:w.base,ANTIGRAVITY_CONVERSATION_ID:'conv-two'}});
  assert.notEqual(antiB.address,antiA.address);

  // Explicit AGENT_BUS_HOST supports arbitrary slug-safe hosts and claude-code alias, while rejecting invalid slugs.
  for(const hostName of ['cursor','opencode','gemini','pi']){
    const s=await ensureIdentity({config:cfg,cwd:repoDir,env:{HOME:w.base,AGENT_BUS_HOST:hostName,AGENT_BUS_SESSION_ID:hostName+'-1'}});
    assert.equal(s.host,hostName);
    assert.equal(s.alias,'repo-alpha-'+hostName);
    assert.equal(launchIdentity({config:cfg,cwd:repoDir,env:{HOME:w.base,AGENT_BUS_HOST:hostName}}).standalone,false);
  }
  const claudeAlias=await ensureIdentity({config:cfg,cwd:repoDir,env:{HOME:w.base,AGENT_BUS_HOST:'claude-code',AGENT_BUS_SESSION_ID:'cc-1'}});
  assert.equal(claudeAlias.host,'claude');
  assert.equal(claudeAlias.alias,'repo-alpha-claude');

  // Invalid AGENT_BUS_HOST falls back cleanly instead of poisoning aliases or directories.
  const invalidHost=launchIdentity({config:cfg,cwd:repoDir,env:{HOME:w.base,AGENT_BUS_HOST:'Invalid Host!'}});
  assert.equal(invalidHost.host,'cli');
  assert.equal(launchIdentity({config:cfg,cwd:repoDir,env:{HOME:w.base,AGENT_BUS_HOST:'a'.repeat(33)}}).host,'cli');
  assert.equal(launchIdentity({config:cfg,cwd:repoDir,env:{HOME:w.base,AGENT_BUS_HOST:'cli',ANTIGRAVITY_CONVERSATION_ID:'conv-one'}}).host,'cli');
  assert.equal(mcpHostEnvironment({name:'antigravity-mcp-client'},{}).AGENT_BUS_HOST,'antigravity');

  // Non-git folder and home directory record repository as null.
  const noGitDir=path.join(w.base,'plain-folder');fs.mkdirSync(noGitDir);
  const plain=await ensureIdentity({config:cfg,cwd:noGitDir,env:{HOME:w.base,AGENT_BUS_HOST:'cursor',AGENT_BUS_SESSION_ID:'c-plain'}});
  assert.equal(plain.repository,null);
  const atHome=await ensureIdentity({config:cfg,cwd:w.base,env:{HOME:w.base,AGENT_BUS_HOST:'cursor',AGENT_BUS_SESSION_ID:'c-home'}});
  assert.equal(atHome.repository,null);
});

test('identity list filters by repo/host/active, handles legacy v2 rows without repository, and enforces open vs closed registry rules',async t=>{
  const w=world(t),cfg=w.config('open');
  const repoA=path.join(w.base,'project-one'),repoB=path.join(w.base,'project-two');
  fs.mkdirSync(path.join(repoA,'.git'),{recursive:true});
  fs.mkdirSync(path.join(repoB,'.git'),{recursive:true});
  let time=Date.now();
  const now=()=>time;

  const sAnti=await ensureIdentity({config:cfg,cwd:repoA,env:{HOME:w.base,ANTIGRAVITY_CONVERSATION_ID:'ag-1'},now});
  const sClaude=await ensureIdentity({config:cfg,cwd:repoA,env:{HOME:w.base,AGENT_BUS_HOST:'claude',AGENT_BUS_SESSION_ID:'cl-1'},now});
  time+=61_000;
  const sCursor=await ensureIdentity({config:cfg,cwd:repoB,env:{HOME:w.base,AGENT_BUS_HOST:'cursor',AGENT_BUS_SESSION_ID:'cu-1'},now});

  // Simulate an older v2 registration row lacking the `repository` property (re-signed with its original payload, or stripped in a copied row? Wait: dir rows are signed, so we verify backwards compatibility via reading a validly signed row without `repository`!).
  const dir=identityDirectory(cfg,{});
  const {createPrivateKey,createPublicKey,generateKeyPairSync,sign}=await import('node:crypto');
  const {hash}=await import('../lib/identity-host.mjs');
  const canonical=(obj)=>Buffer.from(JSON.stringify(obj,(_,v)=>v&&typeof v==='object'&&!Array.isArray(v)?Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])):v));
  const kp=()=>{const{publicKey,privateKey}=generateKeyPairSync('ed25519');return{pub:publicKey.export({type:'spki',format:'der'}).toString('base64'),priv:privateKey.export({type:'pkcs8',format:'der'}).toString('base64')};};
  const sig=(priv,v)=>sign(null,canonical(v),createPrivateKey({key:Buffer.from(priv,'base64'),format:'der',type:'pkcs8'})).toString('base64');
  const dev=kp(),ses=kp(),legacyId=hash(ses.pub),legacyAddr='legacy-codex-'+legacyId.slice(0,10);
  const cert={device:dev.pub,session:ses.pub,principal:null};
  const endorsement=sig(dev.priv,['agent-bus-cert-v1',cert]);
  const legacyData={id:legacyId,address:legacyAddr,alias:'legacy-codex',source:'folder',host:'codex',mailbox:legacyAddr,policy:'separate',needs_name:false,legacy:false,lease:{owner:'old-owner',until:time+60_000}};
  const legacyRow={cert,endorsement,data:legacyData,sig:sig(ses.priv,['agent-bus-dir-row-v1',{cert,endorsement,data:legacyData}])};
  await dir.change('sessions.'+legacyId,()=>legacyRow);

  // All valid unexpired sessions in open mode, sorted by address, with exact fields.
  const all=await listIdentitySessions({config:cfg,env:{HOME:w.base},now});
  assert.deepEqual(all.map(s=>s.address),[sAnti.address,sClaude.address,sCursor.address,legacyAddr].sort());
  const antiEntry=all.find(s=>s.address===sAnti.address);
  assert.deepEqual(Object.keys(antiEntry).sort(),['address','alias','host','lease_active','lease_until','mailbox','metadata','principal','repository']);
  assert.deepEqual(antiEntry.metadata,{});
  assert.equal(antiEntry.host,'antigravity');
  assert.equal(antiEntry.repository,'project-one');
  assert.equal(antiEntry.principal,null);
  assert.equal(antiEntry.lease_active,false);
  assert.equal(Number.isFinite(Date.parse(antiEntry.lease_until)),true);
  const legacyEntry=all.find(s=>s.address===legacyAddr);
  assert.equal(legacyEntry.repository,null);
  assert.deepEqual(legacyEntry.metadata,{});
  assert.equal(legacyEntry.host,'codex');
  assert.equal(legacyEntry.lease_active,true);

  // Filter by --repo, --host (including claude-code alias), and --active.
  assert.deepEqual((await identityCommand({args:['list'],flags:{repo:'project-one'},config:cfg,env:{HOME:w.base},cwd:repoA,now})).map(s=>s.address),[sAnti.address,sClaude.address].sort());
  assert.deepEqual((await identityCommand({args:['list'],flags:{host:'claude-code'},config:cfg,env:{HOME:w.base},cwd:repoA,now})).map(s=>s.address),[sClaude.address]);
  assert.deepEqual((await identityCommand({args:['list'],flags:{host:'cursor',active:true},config:cfg,env:{HOME:w.base},cwd:repoA,now})).map(s=>s.address),[sCursor.address]);
  assert.deepEqual((await identityCommand({args:['list'],flags:{repo:'project-one',active:true},config:cfg,env:{HOME:w.base},cwd:repoA,now})),[]);

  // Running `identity list --host antigravity` as another host does not register a new session or hijack host.
  const countBefore=Object.keys(await dir.list('sessions.')).length;
  const antiList=await identityCommand({args:['list'],flags:{host:'antigravity'},config:cfg,env:{HOME:w.base,AGENT_BUS_HOST:'cli'},cwd:repoA,now});
  assert.deepEqual(antiList.map(s=>s.address),[sAnti.address]);
  assert.equal(Object.keys(await dir.list('sessions.')).length,countBefore);

  // TTL-expired session (>30 days past lease) is excluded.
  time+=31*86_400_000;
  const fresh=await ensureIdentity({config:cfg,cwd:repoA,env:{HOME:w.base,AGENT_BUS_HOST:'gemini',AGENT_BUS_SESSION_ID:'g-1'},now});
  assert.deepEqual((await listIdentitySessions({config:cfg,env:{HOME:w.base},now})).map(s=>s.address),[fresh.address]);

  // Closed registry rules: unenrolled callers see [], enrolled callers see only eligible enrolled sessions.
  const closedA=w.config('closed-a'),closedB=w.config('closed-b'),strangerCfg=w.config('stranger');
  closedA.agent='alice';closedB.agent='bob';strangerCfg.agent='mallory';
  const reg={agents:{alice:{may_send:'*'},bob:{may_send:'*'}},roles:{}};
  for(const c of [closedA,closedB,strangerCfg])c.registry=reg;
  const alice=await ensureIdentity({config:closedA,cwd:repoA,env:{HOME:w.base,ANTIGRAVITY_CONVERSATION_ID:'alice-1'},now});
  const bob=await ensureIdentity({config:closedB,cwd:repoB,env:{HOME:w.base,AGENT_BUS_HOST:'claude',AGENT_BUS_SESSION_ID:'bob-1'},now});
  closedA.registry.agents.alice.identity_devices=[alice.device];
  closedA.registry.agents.bob.identity_devices=[bob.device];
  closedB.registry=closedA.registry;strangerCfg.registry=closedA.registry;
  await ensureIdentity({config:strangerCfg,cwd:repoA,env:{HOME:w.base,AGENT_BUS_HOST:'cursor',AGENT_BUS_SESSION_ID:'mal-1'},now});
  const anonCfg=w.config('anon');anonCfg.registry=closedA.registry;
  assert.deepEqual(await identityCommand({args:['list'],config:anonCfg,env:{HOME:w.base},cwd:repoA,now}),[]);
  assert.deepEqual(await identityCommand({args:['list'],config:strangerCfg,env:{HOME:w.base},cwd:repoA,now}),[]);
  const visibleToAlice=await identityCommand({args:['list'],config:closedA,env:{HOME:w.base},cwd:repoA,now});
  assert.deepEqual(visibleToAlice.map(s=>({address:s.address,principal:s.principal})),[{address:alice.address,principal:'alice'},{address:bob.address,principal:'bob'}].sort((a,b)=>a.address.localeCompare(b.address)));
});

const REPO_ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');

test('declarative harness adapters support antigravity, claude-code, slug hosts, and reject cli/invalid hosts',t=>{
  assert.ok(HARNESS_ADAPTERS.claude&&HARNESS_ADAPTERS.codex&&HARNESS_ADAPTERS.antigravity);
  assert.equal(resolveHarnessAdapter('claude-code').id,'claude');
  assert.equal(resolveHarnessAdapter('antigravity').id,'antigravity');
  assert.equal(resolveHarnessAdapter('cursor').id,'cursor');
  assert.equal(resolveHarnessAdapter('INVALID HOST!'),null);

  assert.deepEqual(mcpHostEnvironment({name:'antigravity'},{}),{AGENT_BUS_HOST:'antigravity'});
  assert.deepEqual(identityEnvironment({'antigravity/conversation-id':'conv-42'},{}),{
    AGENT_BUS_HOST:'antigravity',
    AGENT_BUS_SESSION_ID:'conv-42',
  });
  assert.deepEqual(identityEnvironment({'antigravity/conversationId':'conv-99'},{}),{
    AGENT_BUS_HOST:'antigravity',
    AGENT_BUS_SESSION_ID:'conv-99',
  });

  const w=world(t),cfg=w.config('ag');
  const launched=launchIdentity({
    config:cfg,
    cwd:w.cwd,
    env:{ANTIGRAVITY_CONVERSATION_ID:'conv-live-1',ANTIGRAVITY_CONVERSATION_TITLE:'Stadium Host',HOME:path.join(w.base,'home')},
  });
  assert.equal(launched.host,'antigravity');
  assert.equal(launched.alias,'stadium-host');
  assert.equal(launched.source,'title');

  const home=path.join(w.base,'hook-home');fs.mkdirSync(home,{recursive:true});
  const cfgFile=path.join(w.base,'hook-cfg.json');
  fs.writeFileSync(cfgFile,JSON.stringify({root:path.join(w.base,'hook-root'),identity:{directory:w.dir}}));
  const runHook=(hostArg,event,extraEnv={})=>spawnSync(process.execPath,[path.join(REPO_ROOT,'hooks','session-start.mjs'),...(hostArg?[hostArg]:[])],{
    input:JSON.stringify(event),
    encoding:'utf8',
    env:{PATH:process.env.PATH,HOME:home,AGENT_BUS_CONFIG:cfgFile,...extraEnv},
  });

  const agRes=runHook('antigravity',{hook_event_name:'SessionStart',conversation_id:'conv-hook-1',conversation_title:'Coordinator AG',cwd:w.cwd});
  assert.equal(agRes.status,0,agRes.stderr);
  assert.match(JSON.parse(agRes.stdout).hookSpecificOutput.additionalContext,/Agent Bus session address: coordinator-ag-/);

  const ccRes=runHook(null,{hook_event_name:'SessionStart',session_id:'cc-hook-1',session_title:'Claude Alias',cwd:w.cwd},{AGENT_BUS_HOST:'claude-code'});
  assert.equal(ccRes.status,0,ccRes.stderr);
  assert.match(JSON.parse(ccRes.stdout).hookSpecificOutput.additionalContext,/Agent Bus session address: claude-alias-/);

  const curRes=runHook('cursor',{hook_event_name:'SessionStart',session_id:'cur-hook-1',session_title:'Cursor Peer',cwd:w.cwd});
  assert.equal(curRes.status,0,curRes.stderr);
  assert.match(JSON.parse(curRes.stdout).hookSpecificOutput.additionalContext,/Agent Bus session address: cursor-peer-/);

  const cliFail=runHook('cli',{hook_event_name:'SessionStart',session_id:'x',cwd:w.cwd});
  assert.equal(cliFail.status,0);
  assert.match(JSON.parse(cliFail.stdout).hookSpecificOutput.additionalContext,/Agent Bus startup failed \(startup_input\)/);

  const badFail=runHook('Bad Host!',{hook_event_name:'SessionStart',session_id:'x',cwd:w.cwd});
  assert.equal(badFail.status,0);
  assert.match(JSON.parse(badFail.stdout).hookSpecificOutput.additionalContext,/Agent Bus startup failed \(startup_input\)/);
});

test('mcp-launch discovers verified antigravity/gemini plugin roots and rejects tampered copies',t=>{
  const base=fs.mkdtempSync(path.join(os.tmpdir(),'bus-launch-'));
  t.after(()=>fs.rmSync(base,{recursive:true,force:true}));
  const manifest=JSON.parse(fs.readFileSync(path.join(REPO_ROOT,'.mcp.json'),'utf8'));
  const [,,version,pin]=manifest.mcpServers['agent-bus'].args;
  const launchSrc=fs.readFileSync(path.join(REPO_ROOT,'scripts','mcp-launch.cjs'),'utf8');

  const stagePlugin=(dest)=>{
    fs.mkdirSync(path.join(dest,'scripts'),{recursive:true});
    fs.copyFileSync(path.join(REPO_ROOT,'package.json'),path.join(dest,'package.json'));
    fs.copyFileSync(path.join(REPO_ROOT,'scripts','agent-bus'),path.join(dest,'scripts','agent-bus'));
    fs.cpSync(path.join(REPO_ROOT,'lib'),path.join(dest,'lib'),{recursive:true});
  };
  const runLaunch=(extraEnv)=>spawnSync(process.execPath,['-e',launchSrc,version,pin],{
    input:'',
    encoding:'utf8',
    env:{PATH:process.env.PATH,...extraEnv},
  });

  // ~/.gemini/config/plugins/agent-bus
  const defaultHome=path.join(base,'home-default');
  stagePlugin(path.join(defaultHome,'.gemini','config','plugins','agent-bus'));
  const rDefault=runLaunch({HOME:defaultHome});
  assert.equal(rDefault.status,0,rDefault.stderr);

  // $GEMINI_CONFIG_DIR/plugins/agent-bus
  const gDirectHome=path.join(base,'home-empty');fs.mkdirSync(gDirectHome);
  const geminiDirect=path.join(base,'gemini-direct');
  stagePlugin(path.join(geminiDirect,'plugins','agent-bus'));
  const rDirect=runLaunch({HOME:gDirectHome,GEMINI_CONFIG_DIR:geminiDirect});
  assert.equal(rDirect.status,0,rDirect.stderr);

  // $GEMINI_CONFIG_DIR/config/plugins/agent-bus
  const geminiNested=path.join(base,'gemini-nested');
  stagePlugin(path.join(geminiNested,'config','plugins','agent-bus'));
  const rNested=runLaunch({HOME:gDirectHome,GEMINI_CONFIG_DIR:geminiNested});
  assert.equal(rNested.status,0,rNested.stderr);

  // Explicit ANTIGRAVITY_PLUGIN_ROOT
  const explicitDir=path.join(base,'ag-explicit');
  stagePlugin(explicitDir);
  const rExplicit=runLaunch({HOME:gDirectHome,ANTIGRAVITY_PLUGIN_ROOT:explicitDir});
  assert.equal(rExplicit.status,0,rExplicit.stderr);

  // Tampered directory must be rejected
  fs.appendFileSync(path.join(explicitDir,'lib','util.mjs'),'\n// tampered\n');
  const rTampered=runLaunch({HOME:gDirectHome,ANTIGRAVITY_PLUGIN_ROOT:explicitDir});
  assert.notEqual(rTampered.status,0);
  assert.match(rTampered.stderr,/matching Agent Bus plugin/);
});

test('advisory session metadata persists, filters, validates bounds/secrets, and grants zero authority',async t=>{
  const w=world(t),cfg=w.config('a'),other=w.config('b'),now=()=>1700000000000;
  const alpha=await ensureIdentity(w.opts(cfg,'s-alpha',{title:'Alpha',now,metadata:{role:'architect',harness:'claude'}}));
  assert.deepEqual(publicIdentity(alpha).metadata,{role:'architect',harness:'claude'});

  // Preserved across re-ensure without repeating metadata
  const reensured=await ensureIdentity(w.opts(cfg,'s-alpha',{title:'Alpha',now}));
  assert.deepEqual(publicIdentity(reensured).metadata,{role:'architect',harness:'claude'});

  const beta=await ensureIdentity(w.opts(other,'s-beta',{title:'Beta',now,metadata:{role:'backend',harness:'codex'}}));
  assert.deepEqual(publicIdentity(beta).metadata,{role:'backend',harness:'codex'});

  const archList=await listIdentitySessions({config:cfg,cwd:w.cwd,env:{HOME:path.join(w.base,'home')},now,meta:{role:'architect'}});
  assert.deepEqual(archList.map(s=>s.address),[alpha.address]);

  const codexList=await listIdentitySessions({config:cfg,cwd:w.cwd,env:{HOME:path.join(w.base,'home')},now,meta:{harness:'codex'}});
  assert.deepEqual(codexList.map(s=>s.address),[beta.address]);

  const cleared=await ensureIdentity(w.opts(cfg,'s-alpha',{title:'Alpha',now,clearMeta:true}));
  assert.deepEqual(publicIdentity(cleared).metadata,{});

  // Bounds & unsafe key validation
  const tooMany=Object.fromEntries(Array.from({length:9},(_,i)=>[`k${i}`,'v']));
  await assert.rejects(ensureIdentity(w.opts(cfg,'s-alpha',{metadata:tooMany})),{code:'bad_metadata'});
  await assert.rejects(ensureIdentity(w.opts(cfg,'s-alpha',{metadata:{role:'x'.repeat(65)}})),{code:'bad_metadata'});
  await assert.rejects(ensureIdentity(w.opts(cfg,'s-alpha',{metadata:{role:'has space'}})),{code:'bad_metadata'});
  await assert.rejects(ensureIdentity(w.opts(cfg,'s-alpha',{metadata:JSON.parse('{"__proto__":"bad"}')})),{code:'bad_metadata'});

  // Secret scanning on metadata values
  const fakeSecret=['gh','p_','a'.repeat(34)].join('');
  await assert.rejects(
    ensureIdentity(w.opts(cfg,'s-alpha',{metadata:{note:fakeSecret}})),
    (err)=>err.code==='secret_detected'&&!err.message.includes(fakeSecret),
  );

  // Zero-authority invariant: claiming role/principal in metadata confers zero lookup/registry/approver rights
  const closedCfg=w.config('closed');
  closedCfg.registry={roles:{},agents:{alice:{may_send:'*'}},approvers:['alice']};
  const legitCfg=w.config('legit','alice');
  legitCfg.registry=closedCfg.registry;
  const alice=await ensureIdentity(w.opts(legitCfg,'legit-alice',{title:'Legit',now}));
  const imposter=await ensureIdentity(w.opts(closedCfg,'imposter',{title:'Imposter',now,metadata:{role:'coordinator',principal:'alice'}}));
  assert.equal(imposter.principal,null);
  assert.equal(createContext({config:closedCfg,identity:imposter}).router.isApprover(),false);
  await alice.refresh();
  assert.equal(alice.ownerOf(imposter.address),null);
  assert.equal(alice.lookup(imposter.address),null);
  assert.deepEqual(await listIdentitySessions({config:closedCfg,cwd:w.cwd,env:{HOME:path.join(w.base,'home')},now}),[]);
});

test('normalizedHost resolves aliases dynamically from HARNESS_ADAPTERS', () => {
  for (const adapter of Object.values(HARNESS_ADAPTERS)) {
    assert.equal(normalizedHost(adapter.id), adapter.id);
    for (const alias of adapter.aliases) {
      assert.equal(normalizedHost(alias), adapter.id);
      assert.equal(resolveHarnessAdapter(alias)?.id, adapter.id);
    }
  }
  assert.equal(normalizedHost('claude-code'), 'claude');
  assert.equal(normalizedHost('custom-harness'), 'custom-harness');
  assert.equal(normalizedHost('Invalid Host!'), null);
  assert.equal(normalizedHost(null), null);
});
