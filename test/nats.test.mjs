import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { describe,it } from 'node:test';
import { conformanceSuite,routerConformance,mk } from './helpers/conformance.mjs';
import { NatsAdapter } from '../lib/adapters/nats.mjs';
import { agentToken } from '../lib/adapters/nats-subjects.mjs';
import { binary,natsFixture } from './helpers/nats-server.mjs';

const suite=(label,fn)=>describe(label,{skip:!binary && 'set AGENT_BUS_NATS_SERVER to a real nats-server binary'},fn);
conformanceSuite('NATS JetStream with separate broker logins',natsFixture,{describe:suite,it,reconnect:true});
routerConformance('NATS JetStream',natsFixture,{describe:suite,it});

suite('NATS private rooms, replay, and scoped accounts',()=>{
  async function fixture(fn) {const f=await natsFixture();try {await fn(f);}finally {await f.cleanup();}}
  const rejectsCode=(p,code)=>assert.rejects(p,e=>e.code===code);

  it('enforces authority access when a client supplies its own request arguments',()=>fixture(async({adapters:{a,b,c}})=>{
    await a.createRoom({name:'private-chat',purpose:'restricted details',private:true});
    assert.deepEqual(await c.listRooms(),[]);
    await rejectsCode(c.members('private-chat'),'no_room');
    await rejectsCode(c.archive('private-chat'),'forbidden');
    await rejectsCode(c.createRoom({name:'private-chat'}),'name_unavailable');
    await rejectsCode(c.rpc('history',{address:'agent-a'}),'forbidden');
    await rejectsCode(c.rpc('send',{envelope:mk(),recipients:['agent-b']}),'identity');
    await a.invite('private-chat',['agent-b']);
    await b.join('private-chat');
    await rejectsCode(b.rpc('send',{envelope:mk({from:'agent-b',room:'private-chat',to:'private-chat'}),recipients:['agent-c'],system:true}),'not_member');
    await rejectsCode(c.rpc('send',{envelope:mk({from:'agent-c',room:'private-chat',to:'private-chat'}),recipients:['agent-a'],system:true}),'not_member');
    assert.deepEqual(await c.history(),[]);
  }));

  it('serializes concurrent creates and invitations; preserves completed history through broker and authority restart',()=>fixture(async f=>{
    const {a,b,c}=f.adapters;
    await f.addReplica();
    const made=await Promise.all([a.createRoom({name:'project',private:false}),b.createRoom({name:'project',private:false})]);
    assert.equal(made.filter(x=>x.created).length,1);
    const owner=made[0].room.owner==='agent-a'?a:b;
    const other=owner===a?b:a;
    await Promise.all([owner.invite('project',[other.agent]),owner.invite('project',[c.agent])]);
    await Promise.all([other.join('project'),c.join('project')]);
    const env=mk({from:owner.agent,to:'project',room:'project'});
    let receipt=await owner.send(env,{recipients:[other.agent,c.agent]});
    assert.equal(receipt.duplicate,false);
    const original=(await other.history())[0];
    await f.stopAuthority();await f.stopBroker();await f.startBroker();await f.startAuthority();
    receipt=await owner.send(env,{recipients:[other.agent,c.agent]});
    assert.ok(receipt.duplicate);
    assert.deepEqual(await other.history({room:'project'},original.cursor),[]);
    assert.deepEqual((await other.history({room:'project'})).map(m=>m.envelope.id),[env.id]);
    assert.equal((await owner.members('project')).length,3);
    await rejectsCode(owner.send({...env,body:'changed'},{recipients:[other.agent]}),'submission_conflict');
    const admin=f.make('agent-d');
    await admin.archive('project');
    assert.equal((await other.listRooms({state:'archived'})).length,1);
  }));

  it('paginates durable history, restricts broker subjects by identity and catches up an offline invite',()=>fixture(async f=>{
    const {a,b,c}=f.adapters;
    await a.createRoom({name:'office',private:true});
    await a.invite('office',[b.agent]);
    const invitation=mk({marker:'INVITE',room:'office',to:b.agent});
    await a.send(invitation,{recipients:[b.agent],system:true});
    const messages=Array.from({length:70},(_,i)=>mk({to:b.agent,thread:'PROJ-1',body:String(i)}));
    for (const e of messages) await a.send(e);
    const after=f.reopen(b);
    const all=await after.history();
    assert.equal(all[0].envelope.id,invitation.id);
    assert.deepEqual(all.slice(1).map(x=>x.envelope.id),messages.map(x=>x.id));
    assert.deepEqual((await after.history({thread:'PROJ-1',limit:3},all.at(-4).cursor)).map(x=>x.envelope.id),messages.slice(-3).map(x=>x.id));
    // A healthy application credential may not subscribe to the authority's journal or another recipient's replies.
    const {nc}=await c.connect();
    const denied=async subject=>{
      const rejection=new Promise((resolve,reject)=>{
        const timer=setTimeout(()=>reject(Error('broker did not reject unauthorized subscription')),2000);
        const sub=nc.subscribe(subject,{callback:err=>{
          clearTimeout(timer);sub.unsubscribe();
          if (err) resolve();else reject(Error('unexpected subject delivery'));
        }});
      });
      await rejection;
    };
    await denied('testbus.events');
    await denied('testbus.reply.'+agentToken('agent-b')+'.*');
  }));

  it('provides all seven room commands across independent CLI profiles, including reauthorization of stale shared caches',()=>fixture(async f=>{
    const {DEFAULTS}=await import('../lib/config.mjs');
    const cli = path.join(import.meta.dirname,'../scripts/agent-bus');
    const directory = path.join(f.root,'identities');
    fs.mkdirSync(directory,{mode:0o700});
    const run = async (actor,args,sharedRoot) => {
      const home = path.join(f.root, 'profile-'+actor);
      fs.mkdirSync(home,{recursive:true});
      const config = path.join(home,'config.json');
      if (!fs.existsSync(config)) fs.writeFileSync(config,JSON.stringify({
        agent:actor,routes:['nats'],adapters:{nats:{...f.configs,type:'nats'}},
        identity:{directory,collision_policy:'separate'},
        rooms:{adapters:['nats'],private_by_default:true,admins:['agent-d']},
      }));
      const opts={cwd:home,env:{...process.env,...f.envFor(actor),HOME:home,AGENT_BUS_HOST:'cli',AGENT_BUS_SESSION_ID:'',AGENT_BUS_CONFIG:config,AGENT_BUS_ROOT:sharedRoot ?? path.join(home,'state')}};
      try {return JSON.parse((await promisify(execFile)(process.execPath,[cli,'--json',...args],opts)).stdout);}
      catch(e) {const failure=JSON.parse(e.stdout);throw Object.assign(Error(failure.message),{code:failure.code});}
    };
    const [a,b,c] = ['agent-a','agent-b','agent-c'];
    const devices={};
    for (const actor of [a,b,c]) devices[actor]=(await run(actor,['identity','ensure'])).device;
    const service={...structuredClone(DEFAULTS),root:path.join(f.root,'authority'),routes:['nats'],adapters:{nats:{...f.configs,type:'nats'}},
      identity:{directory,collision_policy:'separate'},
      registry:{agents:{[a]:{may_send:'*',identity_devices:[devices[a]]},[b]:{may_send:'*',identity_devices:[devices[b]]},[c]:{may_send:'*',identity_devices:[devices[c],devices[a]]}},roles:{}}};
    await f.stopAuthority();
    await f.startAuthority(service);
    const room='restricted';
    const created=await run(a,['room','create',room,'--purpose','members-only details','--private']);
    assert.equal(created.room.owner,a);
    const oldRoot=path.join(f.root,'profile-'+a,'state');
    assert.deepEqual(await run(c,['room','list'],oldRoot),[]);
    await rejectsCode(run(c,['room','members',room],oldRoot),'no_room');
    await rejectsCode(run(c,['room','create',room],oldRoot),'name_unavailable');
    assert.equal((await run(a,['room','invite',room,b]))[0].invite_sent,true);
    assert.equal((await run(b,['room','list']))[0].name,room);
    assert.equal((await run(b,['room','members',room])).find(x=>x.agent===b).status,'invited');
    assert.equal((await run(b,['room','join',room])).name,room);
    assert.equal((await run(b,['room','leave',room])).name,room);
    assert.deepEqual(await run(b,['room','list']),[]);
    await run(a,['room','invite',room,b]);
    await run(b,['room','join',room]);
    assert.equal((await run(a,['room','archive',room])).state,'archived');
    assert.deepEqual((await run(b,['room','list','--state','archived'])).map(x=>x.name),[room]);
    await rejectsCode(run(b,['room','join',room]),'room_archived');
  }));

  it('returns only the enrolled agent’s pre-provisioned login',()=>fixture(async f=>{
    const staging=path.join(f.root,'grants');
    fs.mkdirSync(staging,{mode:0o700});
    const password = 'issued';
    fs.writeFileSync(path.join(staging,agentToken('agent-b')+'.json'),JSON.stringify({user:'agent-b', password}),{mode:0o600});
    const issuer=new NatsAdapter({agent:'agent-a',config:{...f.configs,enrollment_credentials_dir:staging},env:f.envFor('agent-a')});
    const grant=await issuer.issue({agent:'agent-b'});
    assert.deepEqual(grant.credentials,{});
    const {credentials}=await issuer.mint({agent:'agent-b'});
    assert.deepEqual(credentials,{AGENT_BUS_NATS_USER:'agent-b',AGENT_BUS_NATS_PASSWORD:password});
    await rejectsCode(issuer.mint({agent:'agent-c'}),'credential_missing');
    await rejectsCode(issuer.onEnroll({agent:'agent-b',config:{servers:['tls://other.example.test:4222']},credentials:Object.keys(credentials)}),'untrusted_endpoint');
    const remote={servers:['tls://broker.example.test:4222']};
    assert.deepEqual((await issuer.onEnroll({agent:'agent-b',config:remote,localConfig:remote,credentials:Object.keys(credentials)})).config.servers,remote.servers);
    const enrolled=await issuer.onEnroll({agent:'agent-b',config:{...grant.config,provision:true,admins:['agent-b'],token_env:'OTHER_TOKEN'},credentials:Object.keys(credentials)});
    assert.deepEqual(enrolled.config,{servers:f.configs.servers,namespace:f.configs.namespace,provision:false,user_env:'AGENT_BUS_NATS_USER',password_env:'AGENT_BUS_NATS_PASSWORD'});
  }));

  it('persists and updates room refs in NATS authority and prioritizes INVITE/actionable messages over paginated PROGRESS backlogs',()=>fixture(async f=>{
    const {a,b}=f.adapters;
    const {routerFor}=await import('./helpers/conformance.mjs');
    const os=await import('node:os');
    const dir=fs.mkdtempSync(path.join(os.default.tmpdir(),'agent-bus-nats-prio-'));
    try {
      const ra=routerFor(a,{dir});
      const rb=routerFor(b,{dir});
      const refs=['repo:org/repo/AGENTS.md','skill:github-issues'];
      const made=await ra.createRoom({name:'nats-refs',purpose:'room refs',subject:'PROJ-1',private:true,refs});
      assert.deepEqual(made.room.refs,refs);
      assert.deepEqual((await a.listRooms())[0].refs,refs);
      await rejectsCode(b.updateRoom({name:'nats-refs',refs:['skill:nope']}),'no_room');
      await ra.invite('nats-refs',[b.agent]);
      await rb.join('nats-refs');
      await rb.markHandled((await rb.receive()).messages);
      await rejectsCode(b.updateRoom({name:'nats-refs',refs:['skill:nope']}),'forbidden');
      await rejectsCode(a.updateRoom({name:'nats-refs',refs:['bad ref']}),'bad_room');
      const updated=await ra.updateRoom({name:'nats-refs',refs:['https://example.test/issues/42'],purpose:'updated'});
      assert.deepEqual(updated.refs,['https://example.test/issues/42']);
      assert.deepEqual((await rb.listRooms())[0].refs,['https://example.test/issues/42']);

      // Flood > PAGE_SIZE informational PROGRESS messages before an INVITE and a needs=answer QUESTION.
      for(let i=0;i<70;i++) {
        await ra.send({to:b.agent,marker:'PROGRESS',subject:'PROJ-1',body:'noise-'+i});
      }
      await ra.createRoom({name:'urgent-room',purpose:'join now',refs:['skill:urgent']});
      await ra.invite('urgent-room',[b.agent]);
      const q=await ra.send({to:b.agent,marker:'QUESTION',subject:'PROJ-1',body:'answer me',needs:'answer'});

      const top=(await rb.receive({limit:3})).messages;
      assert.equal(top.length,3);
      assert.equal(top[0].envelope.marker,'INVITE');
      assert.ok(top[0].envelope.refs.includes('skill:urgent'));
      assert.equal(top[1].envelope.id,q.envelope.id);
      assert.equal(top[2].envelope.marker,'PROGRESS');
    } finally {fs.rmSync(dir,{recursive:true,force:true});}
  }));
});
