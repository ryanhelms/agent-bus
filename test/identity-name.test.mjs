import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {DEFAULTS} from '../lib/config.mjs';
import {createContext} from '../lib/context.mjs';
import {ensureIdentity,verifyBusOperation} from '../lib/identity.mjs';
import {identityCommand} from '../lib/identity-command.mjs';
import {identityDirectory} from '../lib/identity-directory.mjs';

// A name reaches its agent: the name policy gives every session of one agent a single mailbox under the agent's name,
// a lookup ignores sessions that ended, dead registrations expire, and the startup hook reports the address the tools use.

const DAY=86_400_000;
function world(t,policy='separate'){
  const base=fs.mkdtempSync(path.join(os.tmpdir(),'bus-name-'));t.after(()=>fs.rmSync(base,{recursive:true,force:true}));
  const dir=path.join(base,'authority');fs.mkdirSync(dir);
  const cwd=path.join(base,'work');fs.mkdirSync(cwd);
  const config=(root,agent=null)=>({...structuredClone(DEFAULTS),root:path.join(base,root),agent,
    identity:{directory:dir,collision_policy:policy},adapters:{local:{type:'local',root:path.join(base,'transport')}},
    record:{...DEFAULTS.record,queue_dir:path.join(base,root,'records')}});
  const opts=(cfg,session,extra={})=>({config:cfg,cwd,principal:cfg.agent,host:'codex',session,
    env:{AGENT_BUS_CONNECTION_ID:'client-one',HOME:path.join(base,'home')},...extra});
  return {base,dir,cwd,config,opts};
}
const sessions=async cfg=>Object.values(await identityDirectory(cfg,{}).list('sessions.'));

test('with the name policy two sessions of one agent on two devices share the mailbox named after the agent',async t=>{
  const w=world(t,'name'),a=w.config('a','bob'),b=w.config('b','bob'),c=w.config('c','alice'),d=w.config('d','bob');
  const one=await ensureIdentity(w.opts(a,'one')),two=await ensureIdentity(w.opts(b,'two')),alice=await ensureIdentity(w.opts(c,'three'));
  const registry={roles:{},agents:{bob:{may_send:'*',identity_devices:[one.device,two.device]},alice:{may_send:'*',identity_devices:[alice.device]}}};
  for (const cfg of [a,b,c,d]) cfg.registry=registry;
  for (const id of [one,two,alice]) await id.refresh();

  assert.equal(one.mailbox,'bob');assert.equal(two.mailbox,'bob');assert.equal(one.collision_policy,'name');
  assert.notEqual(one.address,two.address);assert.notEqual(one.address,'bob');
  assert.equal(alice.lookup('bob').mailbox,'bob','two sessions in use, and the name is still not ambiguous');
  assert.equal(alice.lookup(two.address).mailbox,'bob','a session address leads to the same mailbox');

  const sender=createContext({config:c,identity:alice}).router;
  const first=createContext({config:a,identity:one}).router,second=createContext({config:b,identity:two}).router;
  const sent=await sender.send({to:'bob',marker:'QUESTION',subject:'By name',body:'hello'});
  assert.equal(sent.envelope.to,'bob');assert.equal(sent.envelope.from,'alice');
  const seen=[(await first.receive({unhandled:true})).messages,(await second.receive({unhandled:true})).messages];
  assert.deepEqual(seen.map(m=>m.map(x=>x.envelope.id)),[[sent.envelope.id],[sent.envelope.id]],'either session can read it');

  // One session takes it. The other no longer sees it as open.
  const handled=[],work=async chosen=>{handled.push(...chosen);};
  await Promise.all([one.withAckClaims(seen[0],work),two.withAckClaims(seen[1],work)]);
  assert.equal(handled.length,1);
  assert.deepEqual((await second.receive({unhandled:true})).messages,[]);
  assert.deepEqual((await first.receive({unhandled:true})).messages,[]);

  // The answer comes from the name, and the asker accepts its signature.
  const answer=await first.send({to:'alice',marker:'ANSWER',subject:'By name',body:'hi',reply_to:sent.envelope.id});
  assert.equal(answer.envelope.from,'bob');
  const back=await createContext({config:c,identity:alice}).router.receive({unhandled:true});
  assert.deepEqual(back.messages.map(m=>[m.envelope.from,m.envelope.id]),[['bob',answer.envelope.id]]);
  assert.deepEqual(back.rejected??[],[]);

  // A device the registry does not list for bob can call itself bob, and nobody else believes it.
  const rogue=await ensureIdentity(w.opts(d,'four'));
  await alice.refresh();
  const data={nonce:'n1',reply:'_INBOX.fixture',payload:{address:'bob'}};
  const check=id=>verifyBusOperation({config:c,actor:'bob',endpoint:'bob',action:'history',data,proof:id.signBusOperation('bob','history',data)});
  assert.equal(await check(one),true);
  assert.equal(await check(rogue),false,'the authority refuses the mailbox to an unlisted device');
  const forged=rogue.signEnvelope({...answer.envelope,id:'forged-message-1',session_auth:undefined});
  assert.ok(!alice.verifyEnvelope(forged),'a reader refuses a message the unlisted device signed as bob');
  const unsigned={...answer.envelope,id:'forged-unsigned-1',session_auth:undefined};
  assert.equal(alice.verifyEnvelope(unsigned),false,'a reader refuses an unsigned message claiming a name-policy mailbox');
  assert.equal(alice.verifyEnvelope(answer.envelope),true);
  assert.equal(alice.lookup('bob').mailbox,'bob');
});

test('the name policy needs an agent, and a session leaves the name mailbox when the policy is changed back',async t=>{
  const w=world(t,'name'),cfg=w.config('a','bob'),plain=w.config('b');
  const named=await ensureIdentity(w.opts(cfg,'one'));
  assert.equal(named.mailbox,'bob');
  const anonymous=await ensureIdentity(w.opts(plain,'two'));
  assert.equal(anonymous.mailbox,anonymous.address);assert.equal(anonymous.collision_policy,'separate');
  cfg.identity.collision_policy='separate';
  const back=await ensureIdentity(w.opts(cfg,'one'));
  assert.equal(back.address,named.address);assert.equal(back.mailbox,named.address);assert.equal(back.collision_policy,'separate');
});

test('a name with several separate sessions reaches the one in use, then the one used last',async t=>{
  const w=world(t),cfg=w.config('a','bob');
  cfg.registry={roles:{},agents:{bob:{may_send:'*'}}};
  let time=Date.now();
  const now=()=>time;
  const one=await ensureIdentity(w.opts(cfg,'one',{now})),two=await ensureIdentity(w.opts(cfg,'two',{now}));
  await one.refresh();
  assert.throws(()=>one.lookup('bob'),{code:'ambiguous_address'},'two sessions in use at once are still ambiguous');
  time+=61_000;
  await ensureIdentity(w.opts(cfg,'two',{now}));
  await one.refresh();
  assert.equal(one.lookup('bob').address,two.address,'only the second is in use');
  time+=3_600_000;
  assert.equal(one.lookup('bob').address,two.address,'neither is in use: the one used last');
});

test('a registration expires 30 days after its lease, a returning session keeps its address, and a shared mailbox keeps its first row',async t=>{
  const w=world(t),cfg=w.config('a');
  let time=Date.now();
  const now=()=>time;
  const old=await ensureIdentity(w.opts(cfg,'old',{now}));
  time+=29*DAY;
  await ensureIdentity(w.opts(cfg,'new',{now}));
  assert.equal((await sessions(cfg)).length,2,'29 days: kept');
  time+=31*DAY;
  await ensureIdentity(w.opts(cfg,'new',{now}));
  assert.deepEqual((await sessions(cfg)).map(r=>r.data.address).includes(old.address),false,'dropped');
  assert.equal((await ensureIdentity(w.opts(cfg,'old',{now}))).address,old.address);
  assert.equal((await sessions(cfg)).length,2);

  const keep=world(t),all=keep.config('a');all.identity.session_ttl_days=0;
  await ensureIdentity(keep.opts(all,'old',{now}));
  time+=400*DAY;
  await ensureIdentity(keep.opts(all,'new',{now}));
  assert.equal((await sessions(all)).length,2,'0 keeps every registration');

  const s=world(t,'shared'),pool=s.config('a','bob');
  const first=await ensureIdentity(s.opts(pool,'one',{title:'common',now})),second=await ensureIdentity(s.opts(pool,'two',{title:'common',now}));
  assert.equal(second.mailbox,first.address);
  time+=31*DAY;
  const again=await ensureIdentity(s.opts(pool,'two',{title:'common',now}));
  assert.equal(again.mailbox,first.address);
  assert.equal((await sessions(pool)).length,2,'the row that names the shared mailbox stays while a member uses it');
  assert.equal(again.lookup('common').mailbox,first.address);
});

test('a claim signed by an expired registration counts as no claim instead of breaking the inbox',async t=>{
  const w=world(t,'name'),cfg=w.config('a','bob');
  let time=Date.now();
  const now=()=>time;
  const message={envelope:{id:'message-one'}};
  const first=await ensureIdentity(w.opts(cfg,'one',{now}));
  await first.withAckClaims([message],async()=>{});
  assert.equal(await first.handled('message-one'),true);
  time+=31*DAY;
  const later=await ensureIdentity(w.opts(cfg,'two',{now}));
  assert.equal((await sessions(cfg)).length,1);
  assert.equal(await later.handled('message-one'),false);
  let taken=0;
  await later.withAckClaims([message],async chosen=>{taken=chosen.length;});
  assert.equal(taken,1);assert.equal(await later.handled('message-one'),true);
});

test('the startup hook registers the session the environment pins, so the model is told the address its tools use',async t=>{
  const w=world(t,'name'),cfg=w.config('worker','bob');
  const configfile=path.join(w.base,'global.json');fs.writeFileSync(configfile,JSON.stringify(cfg));
  const script=fileURLToPath(new URL('../hooks/session-start.mjs',import.meta.url));
  const env={...process.env,AGENT_BUS_CONFIG:configfile,AGENT_BUS_ROOT:cfg.root,AGENT_BUS_CONNECTION_ID:'test',AGENT_BUS_HOST:'codex',AGENT_BUS_SESSION_ID:'pinned-one'};
  const addresses=[];
  for (const run of ['run-1','run-2']) {
    const res=spawnSync(process.execPath,[script,'claude'],{env,encoding:'utf8',input:JSON.stringify({hook_event_name:'SessionStart',session_id:run,cwd:w.cwd})});
    assert.equal(res.status,0);
    const context=JSON.parse(res.stdout).hookSpecificOutput.additionalContext;
    const info=await identityCommand({args:['ensure'],config:cfg,env,cwd:w.cwd});
    assert.ok(context.includes('Agent Bus session address: '+info.address+'.'),context.slice(0,160));
    assert.ok(context.includes('You are bob on the bus'));
    addresses.push(info.address);
  }
  assert.equal(addresses[0],addresses[1]);
  assert.equal((await sessions(cfg)).length,1,'two runs, one registration');
});

test('corrupt session rows are quarantined, identity_devices overrides local device trust, and withAckClaims passes AbortSignal',async t=>{
  const w=world(t,'name'),a=w.config('a','bob'),b=w.config('b','alice');
  const bob=await ensureIdentity(w.opts(a,'one'));
  const alice=await ensureIdentity(w.opts(b,'two'));
  b.registry={roles:{},agents:{bob:{may_send:'*',identity_devices:[bob.device]},alice:{may_send:'*',identity_devices:[alice.device]}}};
  // Inject a corrupt session entry directly into the directory.
  const corruptDir=path.join(w.dir,'sessions.'+'f'.repeat(64));
  fs.mkdirSync(corruptDir,{recursive:true});
  fs.writeFileSync(path.join(corruptDir,'0000000000000001.json'),'{not valid json');
  await alice.refresh();
  assert.equal(alice.lookup(bob.address).mailbox,'bob','a corrupt peer row does not break directory reads');

  // When identity_devices is configured for bob, even bob's local host cannot claim bob if its device is not listed.
  const otherDevice='0'.repeat(64);
  a.registry={roles:{},agents:{bob:{may_send:'*',identity_devices:[otherDevice]}}};
  await bob.refresh();
  assert.equal(bob.ownerOf(bob.address),null,'configured identity_devices overrides local.device');

  // withAckClaims supplies an AbortSignal to work().
  let seenSignal=null;
  await alice.withAckClaims([{envelope:{id:'sig-test-1'}}],async(_msgs,signal)=>{seenSignal=signal;});
  assert.ok(seenSignal instanceof AbortSignal);
  assert.equal(seenSignal.aborted,false);
});
