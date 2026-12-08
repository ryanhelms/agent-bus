import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, it } from 'node:test';
import { rpc as dispatch } from '../lib/mcp.mjs';

const plugin = path.resolve(import.meta.dirname,'..');
const cli = path.join(plugin,'scripts','agent-bus');
const load = file => JSON.parse(fs.readFileSync(file,'utf8'));
const manifest = load(path.join(plugin,'.mcp.json')).mcpServers['agent-bus'];
const codexPackage = load(path.join(plugin,'.codex-plugin','plugin.json'));
const claudePackage = load(path.join(plugin,'.claude-plugin','plugin.json'));
let home, workspace, env;
beforeEach(() => {
  home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'agent-bus-mcp-')));
  workspace=path.join(home,'project');
  fs.mkdirSync(workspace);
  env={HOME:home,PATH:process.env.PATH,CODEX_HOME:path.join(home,'codex'),
    CLAUDE_CONFIG_DIR:path.join(home,'claude'),AGENT_BUS_CONFIG:path.join(home,'config.json'),AGENT_BUS_ROOT:path.join(home,'bus')};
  fs.writeFileSync(env.AGENT_BUS_CONFIG,JSON.stringify({agent:'sender',registry:{agents:{
    sender:{may_send:['PROGRESS']}, reader:{may_send:['ACK']}, other:{may_send:[]}
  }}}));
  fs.writeFileSync(path.join(workspace,'.agent-bus.json'),JSON.stringify({
    agent:'other', registry:{agents:{other:{may_send:'*'}}}, rooms:{admins:['other'],max_open:4}
  }));
  const cache = path.join(env.CODEX_HOME,'plugins','cache','test-market','agent-bus',codexPackage.version);
  fs.mkdirSync(path.dirname(cache),{recursive:true});
  fs.symlinkSync(plugin,cache,'dir');
});
afterEach(() => fs.rmSync(home,{recursive:true,force:true}));

function cliRun(args,extra={},cwd=workspace) {
  const r=spawnSync(process.execPath,[cli,'--json',...args],{env:{...env,...extra},cwd,encoding:'utf8'});
  return {code:r.status,value:JSON.parse(r.stdout)};
}
const req = (id,method,params={}) => ({jsonrpc:'2.0',id,method,params});
const call = (id,name,args={}) => req(id,'tools/call',{name,arguments:args});
function rpc(requests,extra={},cwd=workspace) {
  const input=requests.map(r=>JSON.stringify(r)).join('\n')+'\n';
  const r=spawnSync(process.execPath,manifest.args,{env:{...env,...extra},cwd,input,encoding:'utf8',timeout:15000});
  assert.equal(r.status,0,r.stderr);
  return r.stdout.trim().split('\n').filter(Boolean).map(s=>JSON.parse(s));
}
const value = r=>JSON.parse(r.result.content[0].text);

it('discovers all tools from both plugin manifests and preserves CLI identity, permissions and idempotency', () => {
  assert.equal(codexPackage.mcpServers,'./.mcp.json');
  assert.equal(claudePackage.mcpServers,'./.mcp.json');
  const init=req(1,'initialize',{protocolVersion:'2025-06-18'});
  const send={to:'reader',marker:'PROGRESS',subject:'PROJ-1',body:'a single delivery',submission_id:'same-call'};
  const direct=cliRun(['send','--submission-id','same-call','reader','PROGRESS','PROJ-1',send.body]);
  assert.equal(direct.code,0);
  assert.equal(direct.value.envelope.from,'sender');
  const expected=['ack','identity_ensure','identity_join','identity_lookup','identity_rename','identity_takeover','inbox','protocol_compile','protocol_export','protocol_init','protocol_publish','protocol_reload','protocol_resume','protocol_rollback','protocol_show','protocol_status','protocol_switch','protocol_validate','protocol_versions','reply','requests','room_archive','room_create','room_invite','room_join','room_leave','room_list','room_members','send','status'];
  for(const environment of [{CLAUDE_PLUGIN_ROOT:plugin},{}]) {
    const [started, catalog, sent, inbox, denied, injection, conflict]=rpc([
      init,req(2,'tools/list'),call(3,'send',send),call(4,'inbox'),
      call(5,'send',{...send,submission_id:'forbidden',marker:'READY'}),
      call(6,'send',{...send,agent:'other'}),call(7,'send',{...send,body:'different'})
    ],environment);
    assert.equal(started.result.protocolVersion,'2025-06-18');
    assert.deepEqual(catalog.result.tools.map(t=>t.name).sort(),expected);
    assert.equal(sent.result.isError,false);
    assert.equal(value(sent).envelope.id,direct.value.envelope.id);
    assert.deepEqual(value(inbox),[]);
    assert.equal(value(denied).code,'not_allowed');
    assert.equal(injection.error.code,-32602);
    assert.equal(value(conflict).code,'submission_conflict');
  }
  const [inbox,ack,after]=rpc([call(8,'inbox'),call(9,'ack',{id:direct.value.envelope.id}),call(10,'inbox')],{AGENT_BUS_AGENT:'reader'});
  assert.deepEqual(value(inbox).map(e=>e.id),[direct.value.envelope.id]);
  assert.deepEqual(value(ack).acked,[direct.value.envelope.id]);
  assert.deepEqual(value(after),[]);
  assert.deepEqual(cliRun(['inbox','--all'],{AGENT_BUS_AGENT:'reader'}).value.map(e=>e.id),[direct.value.envelope.id]);
});

it('send needs no submission ID, and reply answers a message by its ID in the same thread', () => {
  const [sent]=rpc([call(1,'send',{to:'reader',marker:'PROGRESS',subject:'which route now',body:'tell me'})]);
  assert.equal(sent.result.isError,false);
  const first=value(sent).envelope;
  assert.equal(first.thread,'which-route-now');
  const [replied,after]=rpc([call(2,'reply',{id:first.id,body:'noted',marker:'ACK'}),call(3,'inbox')],{AGENT_BUS_AGENT:'reader'});
  assert.equal(replied.result.isError,false);
  const answer=value(replied);
  assert.deepEqual([answer.envelope.to,answer.envelope.marker,answer.envelope.subject,answer.envelope.thread,answer.envelope.reply_to],['sender','ACK',first.subject,first.thread,first.id]);
  assert.deepEqual(answer.acked,[first.id]);
  assert.deepEqual(value(after),[]);
  const [back,again]=rpc([call(4,'inbox'),call(5,'inbox')]);
  assert.deepEqual(value(back).map(m=>[m.marker,m.class,m.closed]),[['ACK','reply',true]]);
  assert.deepEqual(value(again),[],'an answer to your own message is closed once read');
});

it('enforces private room visibility from the CLI-backed MCP entry points', () => {
  const [created,invited]=rpc([call(1,'room_create',{room:'work-fixture',private:true}),call(2,'room_invite',{room:'work-fixture',agent:'reader'})]);
  assert.equal(created.result.isError,false);
  assert.equal(invited.result.isError,false);
  const [joined,members]=rpc([call(3,'room_join',{room:'work-fixture'}),call(4,'room_members',{room:'work-fixture'})],{AGENT_BUS_AGENT:'reader'});
  assert.equal(joined.result.isError,false);
  assert.equal(members.result.isError,false);
  const outsider={AGENT_BUS_AGENT:'other'};
  const [denied,archiveDenied]=rpc([call(5,'room_join',{room:'work-fixture'}),call(6,'room_archive',{room:'work-fixture'})],outsider);
  assert.equal(denied.result.isError,true);
  assert.equal(value(denied).code,cliRun(['room','join','work-fixture'],outsider).value.code);
  assert.equal(archiveDenied.result.isError,true);
  assert.equal(value(archiveDenied).code,'forbidden');
  const [ownerArchive]=rpc([call(7,'room_archive',{room:'work-fixture'})]);
  assert.equal(ownerArchive.result.isError,false);
});


it('forwards read-only requests to the CLI and rejects attempts to override the caller identity or cwd', async () => {
  const commands = [];
  const answer = {content:[{type:'text',text:'{}'}],isError:false};
  const invoke = async args => { commands.push(args); return answer; };
  for (const request of [call(1,'status'),call(2,'requests'),call(3,'room_list'),call(4,'inbox',{thread:'PROJ-1',limit:2})]) {
    const response = await dispatch(request,invoke);
    assert.deepEqual(response.result,answer);
  }
  for (const params of [{cwd:home},{agent:'sender'},{scope:'ancestors'}]) {
    assert.equal((await dispatch(call(5,'status',params),invoke)).error.code,-32602);
  }
  assert.deepEqual(commands,[['status'],['requests'],['room','list'],['inbox','--thread','PROJ-1','--limit','2']]);
});

it('uses only the caller’s exact workspace settings and global registry for read-only MCP status', () => {
  const child=path.join(workspace,'nested');
  fs.mkdirSync(child);
  fs.writeFileSync(path.join(child,'.agent-bus.json'),JSON.stringify({
    agent:'unregistered',project_scope:'ancestors',rooms:{max_open:2}
  }));
  for (const cwd of [workspace,child]) {
    const [response]=rpc([call(1,'status')],{},cwd);
    assert.equal(response.result.isError,false);
    const status=value(response);
    const direct=cliRun(['status'],{},cwd);
    assert.equal(direct.code,0);
    assert.equal(status.agent,'sender');
    assert.deepEqual(status.registry.agents.sort(),['other','reader','sender']);
    assert.deepEqual(status.config_files,[env.AGENT_BUS_CONFIG,path.join(cwd,'.agent-bus.json')]);
    assert.deepEqual(status.config_files,direct.value.config_files);
    assert.deepEqual(status.rooms,{open:0,archived:0});
  }
});
