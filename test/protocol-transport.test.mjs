import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach,beforeEach,it } from 'node:test';
import { FakeAdapter,FakeHub } from '../lib/adapters/fake.mjs';
import { routerFor } from './helpers/conformance.mjs';
import { createEnvelope,parseText,toText,problems } from '../lib/envelope.mjs';
import { BusError } from '../lib/errors.mjs';
import { LocalAdapter } from '../lib/adapters/local.mjs';
import { builtinProtocol } from '../lib/protocol-bundle.mjs';
import { initProtocolKeys } from '../lib/protocol-keys.mjs';
import { protocolRuntime } from '../lib/protocol-runtime.mjs';

let dir, hub;
const stamp = n => ({id:'workflow',sequence:n,revision:n.toString(16).padStart(64,'0'),digest:(n+10).toString(16).padStart(64,'0')});
const route = agent => routerFor(new FakeAdapter({agent,hub}),{dir});
beforeEach(()=>{dir=fs.mkdtempSync(path.join(os.tmpdir(),'bus-protocol-transport-'));hub=new FakeHub();});
afterEach(()=>fs.rmSync(dir,{recursive:true,force:true}));

it('round trips protocol metadata and structured values independently from the sender build',()=>{
  const fields={passed:false,percent:0,step:'review'};
  const e=createEnvelope({from:'author',to:'reader',marker:'PROGRESS',subject:'PROJ-1',v:'abcdef123456',
    protocol:stamp(4),protocol_fields:fields});
  assert.deepEqual(parseText(toText(e)),e);
  assert.deepEqual(e.protocol_fields,fields);
  assert.deepEqual(e.protocol,stamp(4));
  assert.ok(Object.isFrozen(e.protocol) && Object.isFrozen(e.protocol_fields));
  assert.ok(problems({...e,protocol:{...e.protocol,sequence:-1}}).length);
  assert.ok(problems({...e,protocol_fields:{not_scalar:{text:'nested'}}}).length);
  const custom=createEnvelope({...e,marker:'DESIGN HANDOFF'});
  assert.deepEqual(parseText(toText(custom)),custom);
});

it('prepares a submission before signing and keeps its original revision, ID, and fields on replay',async()=>{
  const sender=route('author');
  let active=2;
  sender.protocol={
    async prepare(e,{original}={}) {
      return {...e,protocol:original?.protocol ?? stamp(active)};
    },
    async accept(){},async admit(){},
  };
  const recorded=[];
  sender.identity={
    refresh(){}, lookup(){return null;}, resolvePrincipals(){return [];}, ownerOf(){return null;}, isEndpoint(){return false;},
    signEnvelope(e){recorded.push(e.protocol?.sequence);return e;},
  };
  const o={to:'reader',marker:'PROGRESS',subject:'PROJ-1',protocol_fields:{step:'review'},submission_id:'fixed'};
  const first=await sender.send(o);
  active=3;
  const second=await sender.retrySubmission('fixed');
  assert.deepEqual(recorded,[2,2]);
  assert.equal(second.envelope.id,first.envelope.id);
  assert.deepEqual(second.envelope.protocol,stamp(2));
  assert.deepEqual(second.envelope.protocol_fields,{step:'review'});
  assert.equal(hub.box('reader').inbox.length,1);
  await assert.rejects(sender.send({...o,protocol_fields:{step:'different'}}),e=>e.code==='submission_conflict');
});

it('retains unknown-revision messages for recovery while rejecting malformed metadata',async()=>{
  const a=route('author'), b=route('reader');
  a.protocol={async prepare(e){return {...e,protocol:stamp(3)};},async admit(){}};
  const result=await a.send({to:'reader',marker:'PROGRESS',subject:'PROJ-1'});
  let ready=false;
  b.protocol={async accept(e){if(!ready) throw new BusError('protocol_not_found','revision unavailable');assert.deepEqual(e.protocol,stamp(3));}};
  const blocked=await b.receive();
  assert.equal(blocked.messages.length,0);
  assert.equal(blocked.rejected.length,0);
  assert.equal(blocked.errors[0].code,'protocol_not_found');
  assert.equal(await b.state.floor('reader','fake'),undefined);
  ready=true;
  assert.deepEqual((await b.receive()).messages.map(m=>m.envelope.id),[result.envelope.id]);
  const forged={...result.envelope,id:'invalid-meta',protocol:{...stamp(3),revision:'not-a-digest'}};
  hub.box('reader').inbox.push({envelope:forged,sender:'author',cursor:'0000000002'});
  assert.equal((await b.receive()).rejected[0].reason,'invalid');
});

it('uses a verified local UID mapping and file time for native intake and keeps forged known references out of the inbox',async()=>{
  const root=path.join(dir,'local');
  const write=id=>new LocalAdapter({root,agent:id});
  const agent={may_send:'*'};
  const config={adapters:{},registry:{agents:{reader:agent,author:agent,human:{kind:'person',...agent,identities:{local:['uid:'+os.userInfo().uid]}}},roles:{}}};
  const reader=routerFor(write('reader'),{dir,overrides:config});
  initProtocolKeys({config:reader.config});
  const now=Date.now()-10_000;
  const rt=await protocolRuntime({config:reader.config,now:()=>now});
  reader.protocol=rt;
  try {
    const head=await rt.registry.current();
    const current=await rt.registry.publish({...builtinProtocol,id:'new-rules'},{expectedRevision:head.revision,actor:'admin'});
    const base={to:'reader',subject:'Test',body:'work',marker:'QUESTION',ts:'2000-01-01T00:00:00Z'};
    await write('human').send(createEnvelope({...base,from:'human',id:'user-note'}));
    await write('author').send(createEnvelope({...base,from:'author',id:'old-claim'}));
    const ref={id:current.bundle.id,sequence:current.sequence,revision:current.revision,digest:'f'.repeat(64)};
    await write('author').send(createEnvelope({...base,from:'author',id:'wrong-digest',protocol:ref}));
    const received=await reader.receive();
    assert.deepEqual(received.messages.map(m=>[m.envelope.id,m.kind,m.envelope.protocol.revision,m.protocol_source]),[['user-note','person',current.revision,'provider']]);
    assert.deepEqual(received.errors,[]);
    assert.deepEqual(received.rejected.map(e=>[e.id,e.reason]),[['old-claim','protocol_unversioned'],['wrong-digest','protocol_revision']]);
    assert.equal(await reader.state.floor('reader','local'),undefined);
    await reader.markHandled(received.messages);
    assert.ok(await reader.state.floor('reader','local'),'permanent protocol_unversioned rejection does not pin the floor forever');
  } finally {await rt.close();}
});

it('reconciles prepare() and admit() for outbox retries across a protocol bump and does not swallow protocol_rewind in routeState()',async()=>{
  const a=route('author');
  initProtocolKeys({config:a.config});
  const rt=await protocolRuntime({config:a.config});
  a.protocol=rt;
  try {
    const g=await rt.registry.current();
    const v1=await rt.registry.publish({...builtinProtocol,id:'bump-v1'},{expectedRevision:g.revision,actor:'admin'});
    const draft=await rt.prepare(createEnvelope({from:'author',to:'reader',marker:'PROGRESS',subject:'retry-bump',body:'hello'}));
    assert.equal(draft.protocol.revision,v1.revision);
    // Advance protocol to v2 before retrying.
    await rt.registry.publish({...builtinProtocol,id:'bump-v2'},{expectedRevision:v1.revision,actor:'admin'});
    // A brand-new submission using v1 is refused by admit(), while a retry of an existing v1 envelope is admitted consistently with prepare().
    await assert.rejects(rt.admit(draft),{code:'protocol_stale'});
    const admitted=await rt.admit(draft,{retry:true});
    assert.equal(admitted.revision,v1.revision);

    // Deleting v2 triggers protocol_rewind which routeState() must surface, not swallow.
    fs.rmSync(path.join(a.config.root,'protocol-registry','versions','000000000002.json'));
    await assert.rejects(a.routeState(),{code:'protocol_rewind'});
  } finally {await rt.close();}
});
