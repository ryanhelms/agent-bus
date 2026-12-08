import assert from 'node:assert/strict';
import {it} from 'node:test';
import {builtinProtocol,validateBundle,enforceBundle,checkCapabilities} from '../lib/protocol-bundle.mjs';

const fixture={...builtinProtocol,id:'handoffs',fields:{verified:{type:'boolean'},count:{type:'integer'}},rules:{HANDOFF:{required:['fields.verified','fields.count','machine.key'],states:['ready'],needs:'ack'}}};

it('binds a required machine line to the envelope sender and marker, and accepts false and zero as typed values',()=>{
  const bundle=validateBundle(fixture);
  const message={from:'dev',marker:'HANDOFF',body:'dev: HANDOFF key=PROJ-1 state=ready',protocol_fields:{verified:false,count:0},needs:'ack'};
  assert.doesNotThrow(()=>enforceBundle(bundle,message));
  for(const patch of [{body:'other: HANDOFF key=PROJ-1 state=ready'},{body:'dev: READY key=PROJ-1 state=ready'},
    {body:'dev: HANDOFF key=PROJ-1 state=fail'},{protocol_fields:{verified:true}},{needs:'none'}]) {
    assert.throws(()=>enforceBundle(bundle,{...message,...patch}),{code:'protocol_rule'});
  }
});

it('rejects invalid declarations and separates unimplemented capabilities from malformed rules',()=>{
  for(const patch of [{id:true},{rules:{INVITE:{}}},{rules:{HANDOFF:{required:['fields.missing']}}},{rules:{HANDOFF:{states:[]}}},
    {fields:{x:{type:'integer',enum:[1,1]}}},{source:{page_id:'abc',page_version:0,title:'bad'}}]) {
    assert.throws(()=>validateBundle({...fixture,...patch}),{code:'invalid_protocol'});
  }
  const unsupported=validateBundle({...fixture,capabilities:['future-grammar']});
  assert.throws(()=>checkCapabilities(unsupported),{code:'unsupported_protocol'});
});
