import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn,spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {createInterface} from 'node:readline';
import {it} from 'node:test';
import {activeResource} from '../lib/protocol-resource.mjs';
import {inboxResource} from '../lib/inbox-resource.mjs';
import {builtinProtocol} from '../lib/protocol-bundle.mjs';

it('notifies live MCP subscribers and returns the newly signed instructions through its CLI', {timeout:20000}, async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'bus-resource-'));
  const cli=path.resolve(import.meta.dirname,'../scripts/agent-bus');
  const env={PATH:process.env.PATH,HOME:dir,AGENT_BUS_ROOT:path.join(dir,'bus'),AGENT_BUS_CONFIG:path.join(dir,'config.json'),AGENT_BUS_HOST:'cli',AGENT_BUS_AGENT:'owner'};
  fs.writeFileSync(env.AGENT_BUS_CONFIG,JSON.stringify({agent:'owner'}));
  const child=spawn(process.execPath,[cli,'mcp'],{cwd:dir,env,stdio:['pipe','pipe','pipe']});
  const ended=once(child,'close'), lines=createInterface({input:child.stdout});
  let serial=0;
  const waiting=new Map(), early=[];
  const receive=data=>{
    const key=data.id??data.method, receiver=waiting.get(key);
    if(receiver){waiting.delete(key);receiver(data);}
    else early.push(data);
  };
  lines.on('line',s=>receive(JSON.parse(s)));
  function next(key) {
    const index=early.findIndex(x=>(x.id??x.method)===key);
    if(index!==-1)return Promise.resolve(early.splice(index,1)[0]);
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{waiting.delete(key);reject(Error('MCP response timed out for '+key));},6000);
      waiting.set(key,v=>{clearTimeout(timer);resolve(v);});
    });
  }
  function request(method,params={}) {
    const id=++serial,response=next(id);
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n');
    return response;
  }
  function run(args,bundle) {
    const result=spawnSync(process.execPath,[cli,'--json','protocol',...args],{env,cwd:dir,input:bundle && JSON.stringify(bundle),encoding:'utf8'});
    assert.equal(result.status,0,result.stderr||result.stdout);
    return JSON.parse(result.stdout);
  }
  try {
    run(['init']);
    const advertised=await request('initialize',{protocolVersion:'2025-11-25'});
    assert.equal(advertised.result.capabilities.resources.subscribe,true);
    const catalog=await request('resources/list');
    assert.deepEqual(catalog.result.resources,[activeResource,inboxResource]);
    assert.equal((await request('resources/read',{uri:'file:///ignored'})).error.code,-32002);
    const params={uri:activeResource.uri};
    const current=await request('resources/read',params);
    const old=JSON.parse(current.result.contents[0].text);
    assert.deepEqual((await request('resources/subscribe',params)).result,{});
    const notification=next('notifications/resources/updated');
    const active=run(['publish','--expected',old.revision,'--in','-'],{...builtinProtocol,title:'Resource subscription fixture',instructions:'Report the evidence in your reply.'});
    assert.deepEqual((await notification).params,params);
    const read=JSON.parse((await request('resources/read',params)).result.contents[0].text);
    assert.equal(read.revision,active.revision);
    assert.match(read.bundle.instructions,/evidence/);
    const state=run(['status','--agents']);
    assert.ok(state.agents.some(a=>a.revision===active.revision && a.status==='delivered'));
    assert.deepEqual((await request('resources/unsubscribe',params)).result,{});
  }finally {
    child.stdin.end();child.kill();await ended;
    fs.rmSync(dir,{recursive:true,force:true});
  }
});
