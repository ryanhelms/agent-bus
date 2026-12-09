import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {BusError} from '../lib/errors.mjs';
import {ProtocolStore,checkProtocolStore} from '../lib/protocol-store.mjs';
import {ProtocolSource,checkProtocolSource} from '../lib/protocol-source.mjs';
import {FileProtocolStore,NatsProtocolStore,PROTOCOL_STORE_TYPES,createProtocolStore,initSharedProtocolDirectory} from '../lib/protocol-storage.mjs';
import {MemoryProtocolStore} from '../lib/protocol-store-memory.mjs';
import {PROTOCOL_SOURCE_TYPES,createProtocolSource} from '../lib/protocol-sources.mjs';
import {ConfluenceProtocolSource} from '../lib/protocol-confluence.mjs';
import {protocolStoreConformance,protocolSourceConformance} from './helpers/protocol-conformance.mjs';
import {fakeJetStream} from './helpers/fake-jetstream.mjs';
import {binary,startJetStreamServer} from './helpers/nats-server.mjs';

const tempDir=()=>fs.mkdtempSync(path.join(os.tmpdir(),'bus-protocol-store-'));
const remove=dir=>fs.rmSync(dir,{recursive:true,force:true});

protocolStoreConformance('memory',()=>{
  const state=new MemoryProtocolStore().state;
  return {open:()=>new MemoryProtocolStore({state}),cleanup:()=>{}};
});
protocolStoreConformance('filesystem, private directory',()=>{
  const dir=tempDir();
  return {open:()=>new FileProtocolStore({directory:dir}),cleanup:()=>remove(dir)};
});
protocolStoreConformance('filesystem, shared directory',()=>{
  const dir=tempDir();
  initSharedProtocolDirectory(dir);
  return {open:()=>new FileProtocolStore({directory:dir,shared:true}),cleanup:()=>remove(dir)};
});
protocolStoreConformance('nats, against an in-process JetStream',()=>{
  const server=fakeJetStream();
  return {open:()=>new NatsProtocolStore({config:{bucket:'CONTRACT',provision:true},env:{},open:server.open}),cleanup:()=>{}};
});

if(binary) {
  // The same suite against a real broker. A fresh bucket per test keeps the runs independent.
  let counter=0;
  protocolStoreConformance('nats, against a real JetStream broker',async()=>{
    const broker=await startJetStreamServer();
    const bucket='CONTRACT_'+process.pid+'_'+(++counter);
    return {open:()=>new NatsProtocolStore({config:{servers:broker.servers,bucket,provision:true},env:{}}),cleanup:()=>broker.stop()};
  });
}

const url='https://wiki.example.test/wiki/spaces/BP/pages/42/Team+rules';
protocolSourceConformance('confluence',{
  source:new ConfluenceProtocolSource(),
  sample:{input:{address:url,version:3,title:'Team rules',content:'Be kind.\n\n## Agent Bus rules\n\n```json\n{"rules":{"BLOCKED":{"required":["body"]}}}\n```\n'},
    expectedSource:{page_id:'42',page_version:3,title:'Team rules'}},
  bad:[
    {address:'http://wiki.example.test/wiki/spaces/BP/pages/42/X',version:3,title:'T',content:'x'},
    {address:url,version:0,title:'T',content:'x'},
    {address:url,version:3,title:'',content:'x'},
    {address:url,version:3,title:'T',content:'## Agent Bus rules\n\n```json\n{nope\n```\n'},
  ],
});

test('a store that skips the contract is refused, and the base class never passes',()=>{
  class Empty extends ProtocolStore {get type() {return 'empty';}}
  class Partial extends Empty {async read() {return null;}}
  class Unnamed extends ProtocolStore {async read() {} async create() {} async receipt() {} async receiptKeys() {} async subscribe() {}}
  for(const bad of [new ProtocolStore(),new Empty(),new Partial(),new Unnamed(),{read(){},create(){},receipt(){},receiptKeys(){},subscribe(){}},null]) {
    assert.throws(()=>checkProtocolStore(bad),e=>e instanceof BusError && e.code==='bad_store');
  }
  assert.throws(()=>checkProtocolStore(new Partial()),/does not implement create, receipt, receiptKeys, subscribe/);
  assert.equal(checkProtocolStore(new MemoryProtocolStore()).type,'memory');
});

test('a source that skips the contract is refused',()=>{
  class Unnamed extends ProtocolSource {compile() {}}
  class Silent extends ProtocolSource {get type() {return 'silent';}}
  class OneWay extends ProtocolSource {get type() {return 'one-way';} compile() {}}
  for(const bad of [new ProtocolSource(),new Unnamed(),new Silent(),new OneWay(),{type:'x',compile(){},render(){}},undefined]) {
    assert.throws(()=>checkProtocolSource(bad),e=>e instanceof BusError && e.code==='bad_source');
  }
  assert.throws(()=>checkProtocolSource(new OneWay()),/does not implement render/);
});

test('the factories build only the fixed types and check the contract',()=>{
  assert.deepEqual(Object.keys(PROTOCOL_STORE_TYPES),['filesystem','nats']);
  assert.ok(createProtocolStore({},{directory:'/unused'}) instanceof FileProtocolStore);
  assert.ok(createProtocolStore({type:'nats',bucket:'B'},{env:{}}) instanceof NatsProtocolStore);
  for(const type of ['ftp','constructor','__proto__','toString']) {
    assert.throws(()=>createProtocolStore({type},{}),e=>e.code==='bad_config' && /known: filesystem, nats/.test(e.message));
  }
  assert.deepEqual(Object.keys(PROTOCOL_SOURCE_TYPES),['confluence']);
  assert.ok(createProtocolSource() instanceof ConfluenceProtocolSource);
  for(const type of ['notion','constructor','__proto__']) {
    assert.throws(()=>createProtocolSource(type),e=>e.code==='usage' && /known: confluence/.test(e.message));
  }
});
