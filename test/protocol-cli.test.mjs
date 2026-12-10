import assert from 'node:assert/strict';
import {spawn,spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

const plugin=path.resolve(import.meta.dirname,'..');
const cli=path.join(plugin,'scripts','agent-bus');
const hook=path.join(plugin,'hooks','session-start.mjs');
const payload=i=>({schema:1,id:'fixture-policy',title:'Synthetic rollout '+i,
  instructions:'For release '+i+', include a reason when reporting progress.',allow_other_markers:true,
  capabilities:['message-rules-v1','instructions-v1'],fields:{reason:{type:'string'}},rules:{PROGRESS:{required:['fields.reason']}}});

function world(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'bus-protocol-cli-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const shared=path.join(dir,'registry'),identities=path.join(dir,'identities'),workspace=path.join(dir,'work');
  for(const d of [shared,identities,workspace])fs.mkdirSync(d);
  const pub=path.join(dir,'public.pem');
  const profiles={};
  for(const agent of ['admin','reader']) {
    const home=path.join(dir,agent);fs.mkdirSync(home);
    const configFile=path.join(home,'config.json');
    const config={agent,root:path.join(home,'state'),routes:['local'],adapters:{local:{type:'local',root:path.join(dir,'transport')}},
      identity:{directory:identities},registry:{agents:{admin:{may_send:'*'},reader:{may_send:'*'}}},
      protocol:{registry:{type:'filesystem',directory:shared},publishers:['admin'],public_key_file:pub,signing_key_file:path.join(home,'signing.pem')}};
    const env={HOME:home,PATH:process.env.PATH,AGENT_BUS_CONFIG:configFile,AGENT_BUS_HOST:'codex',
      AGENT_BUS_SESSION_ID:agent+'-one',AGENT_BUS_CONNECTION_ID:agent+'-connection',AGENT_BUS_PLUGIN_ROOT:plugin};
    profiles[agent]={config,configFile,env};
  }
  function write(){for(const p of Object.values(profiles))fs.writeFileSync(p.configFile,JSON.stringify(p.config));}
  write();
  function execute(agent,args,input,extra={},entry=cli) {
    const child=spawnSync(process.execPath,[entry,...args],{env:{...profiles[agent].env,...extra},cwd:workspace,input:typeof input==='string'?input:input===undefined?undefined:JSON.stringify(input),
      encoding:'utf8',timeout:15000,maxBuffer:3*1024*1024});
    assert.ifError(child.error);
    return {code:child.status,out:child.stdout.trim(),err:child.stderr.trim()};
  }
  function cmd(agent,args,input,extra) {
    const r=execute(agent,['--json',...args],input,extra);
    try{return {...r,value:JSON.parse(r.out)};}catch{return {...r,value:null};}
  }
  function ok(agent,args,input,extra) {
    const r=cmd(agent,args,input,extra);assert.equal(r.code,0,r.err||r.out);assert.ok(r.value,r.out);return r.value;
  }
  function mcp(agent,name,args={},extra) {
    const body=JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})+'\n';
    const r=execute(agent,['mcp'],body,extra);assert.equal(r.code,0,r.err);
    const response=JSON.parse(r.out);
    if(response.error)return {error:response.error};
    assert.ok(response.result?.content?.length,r.out);
    return {bad:response.result.isError,value:JSON.parse(response.result.content[0].text)};
  }
  function launched(agent,session=agent+'-one'){
    const res=execute(agent,['codex'],{session_id:session,hook_event_name:'SessionStart',cwd:workspace}, {AGENT_BUS_SESSION_ID:session},hook);
    assert.equal(res.code,0,res.err);return JSON.parse(res.out)?.hookSpecificOutput?.additionalContext;
  }
  function trustDevices(){
    for(const agent of Object.keys(profiles)){
      const device=ok(agent,['identity','status']).device;
      for(const p of Object.values(profiles))p.config.registry.agents[agent].identity_devices=[device];
    }
    write();
  }
  return {cmd,ok,mcp,launched,execute,trustDevices,workspace,dir,shared,profiles,write};
}

test('signed CLI rollout updates independent sessions, blocks stale prose, reports receipts and rolls back',t=>{
  const w=world(t);w.trustDevices();
  w.ok('admin',['protocol','init']);
  const genesis=w.ok('reader',['protocol','show']);
  assert.equal(genesis.sequence,0);
  assert.match(genesis.revision,/^[a-f0-9]{64}$/);
  assert.ok(w.launched('reader').includes(genesis.revision));
  const address=w.ok('reader',['identity','status']).address;
  const draft=payload(1);
  w.ok('admin',['protocol','validate','--in','-'],draft);
  assert.notEqual(w.cmd('admin',['protocol','validate','--in','-'],{...draft,schema:-1}).code,0);
  const active=w.ok('admin',['protocol','publish','--expected',genesis.revision,'--in','-'],draft);
  assert.equal(active.sequence,1);assert.equal(active.bundle.instructions,draft.instructions);
  assert.equal(w.cmd('admin',['protocol','publish','--expected',genesis.revision,'--in','-'],payload(2)).value.code,'protocol_conflict');
  const awaiting=w.ok('admin',['protocol','status','--agents']).coverage.find(r=>r.session===address);
  assert.equal(awaiting.status,'pending');
  assert.equal(awaiting.last_revision,genesis.revision);
  assert.equal(typeof awaiting.lease_active,'boolean');
  const blocked=w.cmd('reader',['send',address,'PROGRESS','update','hello','--fields','{"reason":"review"}']);
  assert.equal(blocked.value.code,'protocol_context_required',blocked.err || blocked.out);
  const loaded=w.ok('reader',['protocol','reload']);assert.equal(loaded.revision,active.revision);
  assert.equal(w.cmd('reader',['send',address,'PROGRESS','update','hello']).value.code,'protocol_rule');
  const delivered=w.ok('reader',['send',address,'PROGRESS','update','hello','--fields','{"reason":"review"}']);
  assert.equal(delivered.envelope.protocol.revision,active.revision);
  assert.ok(w.launched('reader','reader-fresh').includes(draft.instructions));
  const coverage=w.ok('admin',['protocol','status','--agents']);
  assert.ok(JSON.stringify(coverage).includes(address),'missing cross-profile session receipt');
  assert.ok(JSON.stringify(coverage).includes('delivered'));
  assert.ok(coverage.agents.some(row=>row.session===address&&row.revision===active.revision&&row.status==='delivered'));
  const applied=coverage.coverage.find(r=>r.session===address);
  assert.equal(applied.status,'delivered');assert.equal(applied.last_revision,active.revision);
  const history=w.ok('admin',['protocol','versions']);
  assert.deepEqual(history.map(h=>h.revision),[active.revision,genesis.revision]);
  const back=w.ok('admin',['protocol','rollback',genesis.revision,'--expected',active.revision]);
  assert.equal(back.digest,genesis.digest);assert.equal(back.sequence,2);
  assert.ok(w.launched('reader').includes(back.revision));
});

test('MCP sends structured drafts to the CLI, reports conflicts and refuses client-selected identity or key paths',t=>{
  const w=world(t);w.trustDevices();w.ok('admin',['protocol','init']);
  const head=w.mcp('admin','protocol_show');
  assert.equal(head.bad,false);
  const draft=payload(3);draft.instructions+='\n'+'Text from the synthetic fixture.\n'.repeat(2200);
  const result=w.mcp('admin','protocol_publish',{bundle:draft,expected_revision:head.value.revision});
  assert.equal(result.bad,false,JSON.stringify(result));
  const activated=result.value;
  assert.equal(activated.bundle.instructions,draft.instructions);
  const loaded=w.mcp('reader','protocol_reload');
  assert.equal(loaded.bad,false);assert.equal(loaded.value.revision,activated.revision);
  const oversized=w.mcp('admin','protocol_publish',{bundle:{...draft,instructions:'x'.repeat(270*1024)},expected_revision:activated.revision});
  assert.equal(oversized.bad,true);assert.equal(oversized.value.code,'invalid_protocol');
  assert.equal(w.ok('admin',['protocol','show']).revision,activated.revision);
  const status=w.mcp('admin','protocol_status',{agents:true});
  assert.equal(status.bad,false,JSON.stringify(status));
  const denied=w.mcp('reader','protocol_publish',{bundle:payload(4),expected_revision:activated.revision});
  assert.equal(denied.bad,true);assert.equal(denied.value.code,'protocol_forbidden');
  const conflict=w.mcp('admin','protocol_publish',{bundle:payload(4),expected_revision:head.value.revision});
  assert.equal(conflict.bad,true);assert.equal(conflict.value.code,'protocol_conflict');
  for(const injected of [{agent:'admin'},{signing_key_file:'/rejected'}]){
    const refused=w.mcp('reader','protocol_publish',{bundle:draft,expected_revision:activated.revision,...injected});
    assert.equal(refused.error?.code,-32602);
  }
});

test('CLI resume completes the exact staged change after an interrupted publication',t=>{
  const w=world(t);w.trustDevices();w.ok('admin',['protocol','init']);
  const genesis=w.ok('admin',['protocol','show']);
  // Terminate the actual publisher after the stage becomes durable and just
  // before the next activation would be committed. No timing race is involved.
  const fault=path.join(w.dir,'interrupt.cjs');
  fs.writeFileSync(fault,"const fs=require('node:fs');const link=fs.linkSync;fs.linkSync=(a,b)=>{if(String(b).endsWith('000000000001.json')&&require('node:path').basename(require('node:path').dirname(b))==='versions')process.exit(72);return link(a,b);};");
  const attempted=w.execute('admin',['--json','protocol','publish','--in','-','--expected',genesis.revision],payload(5),{NODE_OPTIONS:'--require='+fault});
  assert.equal(attempted.code,72,attempted.err);
  assert.equal(w.ok('reader',['protocol','show']).revision,genesis.revision);
  const frozen=JSON.parse(fs.readFileSync(path.join(w.shared,'stages','000000000001.json'),'utf8'));
  const resumed=w.ok('admin',['protocol','resume','--expected',genesis.revision]);
  assert.equal(resumed.at,frozen.activation.at);assert.equal(resumed.bundle.instructions,payload(5).instructions);
  assert.equal(w.ok('reader',['protocol','show']).revision,resumed.revision);
});

test('CLI abort clears a stuck staged publication so a fresh publish can proceed', t => {
  const w = world(t);
  w.trustDevices();
  w.ok('admin', ['protocol', 'init']);
  const genesis = w.ok('admin', ['protocol', 'show']);
  const fault = path.join(w.dir, 'interrupt-abort.cjs');
  fs.writeFileSync(fault, "const fs=require('node:fs');const link=fs.linkSync;fs.linkSync=(a,b)=>{if(String(b).endsWith('000000000001.json')&&require('node:path').basename(require('node:path').dirname(b))==='versions')process.exit(73);return link(a,b);};");
  const attempted = w.execute('admin', ['--json', 'protocol', 'publish', '--in', '-', '--expected', genesis.revision], payload(9), { NODE_OPTIONS: '--require=' + fault });
  assert.equal(attempted.code, 73, attempted.err);
  assert.ok(w.ok('admin', ['protocol', 'status']).staged, 'stuck stage exists');

  const aborted = w.ok('admin', ['protocol', 'abort', '--expected', genesis.revision, '--reason', 'abandon bad draft']);
  assert.equal(aborted.sequence, 1);
  assert.equal(aborted.reason, 'abandon bad draft');
  assert.equal(w.ok('admin', ['protocol', 'status']).staged, null);

  const fresh = w.ok('admin', ['protocol', 'publish', '--expected', genesis.revision, '--in', '-'], payload(10));
  assert.equal(fresh.sequence, 1);
  assert.equal(fresh.bundle.instructions, payload(10).instructions);
});

async function useJetStream(w,t,bucket) {
  const server=path.join(w.dir,'nats');
  fs.mkdirSync(server);
  const p=spawn(process.env.AGENT_BUS_NATS_SERVER,['-js','-a','127.0.0.1','-p','-1','--ports_file_dir',server,'-sd',path.join(server,'data')],{stdio:'ignore'});
  const exited=once(p,'exit');t.after(async()=>{if(p.exitCode===null){p.kill('SIGTERM');await exited;}});
  let portFile;
  for(let i=0;i<150&&!portFile;i++){portFile=fs.readdirSync(server).find(f=>f.endsWith('_'+p.pid+'.ports'));if(!portFile)await delay(20);}
  assert.ok(portFile,'broker did not publish its test address');
  const servers=[JSON.parse(fs.readFileSync(path.join(server,portFile))).nats[0]];
  for(const [id,profile] of Object.entries(w.profiles)){
    profile.config.protocol.registry={type:'nats',bucket,servers,provision:id==='admin'};
    profile.config.identity.directory={type:'nats',bucket:bucket+'_IDENTITIES',servers,provision:id==='admin'};
    profile.config.protocol.public_key_file=path.join(profile.env.HOME,'public.pem');
    // Each device has its own filesystem; only NATS and the public trust root
    // are shared. The local transport is unused in this protocol exchange.
    profile.config.adapters.local.root=path.join(profile.env.HOME,'transport');
  }
  w.write();w.trustDevices();
  w.ok('admin',['protocol','init']);
  fs.copyFileSync(w.profiles.admin.config.protocol.public_key_file,w.profiles.reader.config.protocol.public_key_file);
}

test('independent device profiles receive the protocol over real JetStream on next launch', {skip:!process.env.AGENT_BUS_NATS_SERVER,timeout:30000}, async t=>{
  const w=world(t);
  await useJetStream(w,t,'ROLL_OUT');
  const old=w.ok('admin',['protocol','show']), a=w.mcp('admin','protocol_publish',{bundle:payload(6),expected_revision:old.revision});
  assert.equal(a.bad,false,JSON.stringify(a));
  const relaunched=w.launched('reader','reader-remote');
  assert.ok(relaunched.includes(a.value.revision)&&relaunched.includes(payload(6).instructions));
  const observer=w.mcp('admin','protocol_status',{agents:true});
  assert.equal(observer.bad,false);
  assert.ok(observer.value.agents.some(r=>r.revision===a.value.revision&&r.agent==='reader'&&r.status==='delivered'));
});

test('a wiki page compiled to a bundle is published over real JetStream and its rules bind the reader', {skip:!process.env.AGENT_BUS_NATS_SERVER,timeout:30000}, async t=>{
  const w=world(t);
  await useJetStream(w,t,'FROM_PAGE');
  const page=['Hand work off with a reason.','','## Agent Bus rules','','```json',
    '{"fields":{"reviewer":{"type":"string"}},"rules":{"HANDOFF":{"required":["body","fields.reviewer"],"needs":"ack"}}}','```'].join('\n');
  const compiled=w.ok('admin',['protocol','compile','--url','https://wiki.example.test/wiki/spaces/TEAM/pages/42/Rules','--page-version','5','--title','Team rules','--in','-'],page);
  assert.equal(compiled.bundle.source.page_version,5);
  const old=w.ok('admin',['protocol','show']);
  const active=w.ok('admin',['protocol','publish','--expected',old.revision,'--in','-'],compiled.bundle);
  assert.equal(active.bundle.source.page_id,'42','the published revision records the page it came from');
  assert.equal(w.ok('reader',['protocol','reload']).revision,active.revision);
  const address=w.ok('reader',['identity','status']).address;
  const refuse=args=>w.cmd('reader',['send',...args]).value?.code;
  assert.equal(refuse([address,'HANDOFF','PROJ-1','check the build']),'protocol_rule','a handoff with no reviewer or ack is refused');
  assert.equal(refuse(['--needs','ack',address,'HANDOFF','PROJ-1','check the build']),'protocol_rule','still no reviewer');
  const sent=w.ok('reader',['send','--needs','ack','--fields','{"reviewer":"review-team"}',address,'HANDOFF','PROJ-1','check the build']);
  assert.equal(sent.envelope.protocol.revision,active.revision);
  assert.equal(w.cmd('reader',['protocol','publish','--expected',active.revision,'--in','-'],compiled.bundle).value.code,'protocol_forbidden');
});
