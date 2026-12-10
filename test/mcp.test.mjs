import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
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
async function rpc(requests, extra = {}, cwd = workspace) {
  const child = spawn(process.execPath, manifest.args, { env: { ...env, ...extra }, cwd, stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => { stderr += d; });
  const lines = [];
  const waiters = [];
  let buf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d) => {
    buf += d;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (waiters.length) waiters.shift()(msg);
      else lines.push(msg);
    }
  });
  const nextLine = () => (lines.length ? Promise.resolve(lines.shift()) : new Promise((r) => waiters.push(r)));
  const out = [];
  try {
    for (const r of requests) {
      child.stdin.write(JSON.stringify(r) + '\n');
      if (r.id !== undefined) out.push(await nextLine());
    }
    child.stdin.end();
    const code = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    assert.equal(code, 0, stderr);
    return out;
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
  }
}
const value = r=>JSON.parse(r.result.content[0].text);

it('discovers all tools from both plugin manifests and preserves CLI identity, permissions and idempotency', async () => {
  assert.equal(codexPackage.mcpServers,'./.mcp.json');
  assert.equal(claudePackage.mcpServers,'./.mcp.json');
  const init=req(1,'initialize',{protocolVersion:'2025-06-18'});
  const send={to:'reader',marker:'PROGRESS',subject:'PROJ-1',body:'a single delivery',submission_id:'same-call'};
  const direct=cliRun(['send','--submission-id','same-call','reader','PROGRESS','PROJ-1',send.body]);
  assert.equal(direct.code,0);
  assert.equal(direct.value.envelope.from,'sender');
  const expected=['ack','doctor','extension_list','extension_pause','extension_resume','extension_status','identity_ensure','identity_join','identity_list','identity_lookup','identity_rename','identity_takeover','inbox','protocol_compile','protocol_export','protocol_init','protocol_publish','protocol_reload','protocol_resume','protocol_rollback','protocol_show','protocol_status','protocol_switch','protocol_validate','protocol_versions','reply','requests','room_archive','room_create','room_invite','room_join','room_leave','room_list','room_members','room_show','room_sync','room_update','send','status','threads','timeouts'];
  for(const environment of [{CLAUDE_PLUGIN_ROOT:plugin},{}]) {
    const [started, catalog, sent, inbox, denied, injection, conflict]=await rpc([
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
  const [inbox,ack,after]=await rpc([call(8,'inbox'),call(9,'ack',{id:direct.value.envelope.id}),call(10,'inbox')],{AGENT_BUS_AGENT:'reader'});
  assert.deepEqual(value(inbox).map(e=>e.id),[direct.value.envelope.id]);
  assert.deepEqual(value(ack).acked,[direct.value.envelope.id]);
  assert.deepEqual(value(after),[]);
  assert.deepEqual(cliRun(['inbox','--all'],{AGENT_BUS_AGENT:'reader'}).value.map(e=>e.id),[direct.value.envelope.id]);
});

it('send needs no submission ID, and reply answers a message by its ID in the same thread', async () => {
  const [sent]=await rpc([call(1,'send',{to:'reader',marker:'PROGRESS',subject:'which route now',body:'tell me'})]);
  assert.equal(sent.result.isError,false);
  const first=value(sent).envelope;
  assert.equal(first.thread,'which-route-now');
  const [replied,after]=await rpc([call(2,'reply',{id:first.id,body:'noted',marker:'ACK'}),call(3,'inbox')],{AGENT_BUS_AGENT:'reader'});
  assert.equal(replied.result.isError,false);
  const answer=value(replied);
  assert.deepEqual([answer.envelope.to,answer.envelope.marker,answer.envelope.subject,answer.envelope.thread,answer.envelope.reply_to],['sender','ACK',first.subject,first.thread,first.id]);
  assert.deepEqual(answer.acked,[first.id]);
  assert.deepEqual(value(after),[]);
  const [back,again]=await rpc([call(4,'inbox'),call(5,'inbox')]);
  assert.deepEqual(value(back).map(m=>[m.marker,m.class,m.closed]),[['ACK','reply',true]]);
  assert.deepEqual(value(again),[],'an answer to your own message is closed once read');
});

it('enforces private room visibility from the CLI-backed MCP entry points', async () => {
  const [created,invited]=await rpc([call(1,'room_create',{room:'work-fixture',private:true}),call(2,'room_invite',{room:'work-fixture',agent:'reader'})]);
  assert.equal(created.result.isError,false);
  assert.equal(invited.result.isError,false);
  const [joined,members]=await rpc([call(3,'room_join',{room:'work-fixture'}),call(4,'room_members',{room:'work-fixture'})],{AGENT_BUS_AGENT:'reader'});
  assert.equal(joined.result.isError,false);
  assert.equal(members.result.isError,false);
  const outsider={AGENT_BUS_AGENT:'other'};
  const [denied,archiveDenied]=await rpc([call(5,'room_join',{room:'work-fixture'}),call(6,'room_archive',{room:'work-fixture'})],outsider);
  assert.equal(denied.result.isError,true);
  assert.equal(value(denied).code,cliRun(['room','join','work-fixture'],outsider).value.code);
  assert.equal(archiveDenied.result.isError,true);
  assert.equal(value(archiveDenied).code,'forbidden');
  const [ownerArchive]=await rpc([call(7,'room_archive',{room:'work-fixture'})]);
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

it('uses only the caller’s exact workspace settings and global registry for read-only MCP status', async () => {
  const child=path.join(workspace,'nested');
  fs.mkdirSync(child);
  fs.writeFileSync(path.join(child,'.agent-bus.json'),JSON.stringify({
    agent:'unregistered',project_scope:'ancestors',rooms:{max_open:2}
  }));
  for (const cwd of [workspace,child]) {
    const [response]=await rpc([call(1,'status')],{},cwd);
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

it('accepts array routes in protocol_switch, validates items, and preserves literal "-" bodies in send and reply', async () => {
  const [initKeys, switched, badArray, badItem] = await rpc([
    call(1, 'protocol_init', {}),
    call(2, 'protocol_switch', { routes: ['local'] }),
    call(3, 'protocol_switch', { routes: 'local' }),
    call(4, 'protocol_switch', { routes: ['Bad Route!'] }),
  ]);
  assert.equal(initKeys.result.isError, false);
  assert.equal(switched.result.isError, false);
  assert.deepEqual(value(switched).bundle?.routes ?? value(switched).routes, ['local']);
  assert.equal(badArray.error.code, -32602);
  assert.equal(badItem.error.code, -32602);

  const [sent] = await rpc([call(5, 'send', { to: 'reader', marker: 'PROGRESS', subject: 'dash body', body: '-' })]);
  assert.equal(sent.result.isError, false);
  assert.equal(value(sent).envelope.body, '-');
  const [replied] = await rpc([call(6, 'reply', { id: value(sent).envelope.id, body: '-', marker: 'ACK' })], { AGENT_BUS_AGENT: 'reader' });
  assert.equal(replied.result.isError, false);
  assert.equal(value(replied).envelope.body, '-');
});

it('handles concurrent MCP requests and notifications/cancelled without head-of-line blocking', async () => {
  const child = spawn(process.execPath, manifest.args, { env, cwd: workspace, stdio: ['pipe', 'pipe', 'pipe'] });
  const received = [];
  let buf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d) => {
    buf += d;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line) received.push(JSON.parse(line));
    }
  });
  try {
    child.stdin.write(JSON.stringify(call(1, 'status')) + '\n');
    child.stdin.write(JSON.stringify(req(2, 'ping')) + '\n');
    child.stdin.write(JSON.stringify(call(3, 'status')) + '\n');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 3 } }) + '\n');
    child.stdin.end();
    const code = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    assert.equal(code, 0);
    // Ping answers before or alongside status; cancelled request 3 produces no reply.
    assert.ok(received.some((m) => m.id === 2 && m.result));
    assert.ok(received.some((m) => m.id === 1 && m.result));
    assert.equal(received.some((m) => m.id === 3), false);
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
  }
});

it('exposes identity_list via MCP, forwards ANTIGRAVITY_CONVERSATION_ID, and honors filters and closed-registry visibility', async () => {
  assert.ok(manifest.env_vars.includes('ANTIGRAVITY_CONVERSATION_ID'));
  const openRoot = path.join(home, 'open-bus');
  const openCfg = path.join(home, 'open-config.json');
  fs.writeFileSync(openCfg, JSON.stringify({ agent: null }));
  const repoA = path.join(home, 'repo-alpha');
  const repoB = path.join(home, 'repo-beta');
  fs.mkdirSync(path.join(repoA, '.git'), { recursive: true });
  fs.mkdirSync(path.join(repoB, '.git'), { recursive: true });

  const openEnv = { AGENT_BUS_CONFIG: openCfg, AGENT_BUS_ROOT: openRoot, AGENT_BUS_NO_PROJECT_CONFIG: '1' };
  const [antiEnsure] = await rpc([call(1, 'identity_ensure')], { ...openEnv, ANTIGRAVITY_CONVERSATION_ID: 'ag-mcp-1' }, repoA);
  const [claudeEnsure] = await rpc([call(2, 'identity_ensure')], { ...openEnv, AGENT_BUS_HOST: 'claude', AGENT_BUS_SESSION_ID: 'cl-mcp-1' }, repoA);
  const [cursorEnsure] = await rpc([call(3, 'identity_ensure')], { ...openEnv, AGENT_BUS_HOST: 'cursor', AGENT_BUS_SESSION_ID: 'cu-mcp-1' }, repoB);
  assert.equal(value(antiEnsure).host, 'antigravity');
  assert.equal(value(antiEnsure).repository, 'repo-alpha');

  const [all, byRepo, byHost, badArgs] = await rpc([
    call(4, 'identity_list'),
    call(5, 'identity_list', { repo: 'repo-alpha', active: true }),
    call(6, 'identity_list', { host: 'cursor' }),
    call(7, 'identity_list', { repo: '' }),
  ], openEnv, repoA);
  assert.deepEqual(value(all).map((s) => s.address), [value(antiEnsure).address, value(claudeEnsure).address, value(cursorEnsure).address].sort());
  assert.deepEqual(value(byRepo).map((s) => s.address), [value(antiEnsure).address, value(claudeEnsure).address].sort());
  assert.deepEqual(value(byHost).map((s) => s.address), [value(cursorEnsure).address]);
  assert.equal(badArgs.error.code, -32602);

  // Closed registry: unenrolled session sees [], enrolled session sees enrolled peers.
  const [senderEnsure, deniedList] = await rpc([
    call(8, 'identity_ensure'),
    call(9, 'identity_list'),
  ], { AGENT_BUS_AGENT: 'stranger', AGENT_BUS_HOST: 'antigravity', AGENT_BUS_SESSION_ID: 'stranger-1' });
  assert.equal(value(senderEnsure).enrolled, false);
  assert.deepEqual(value(deniedList), []);

  const [enrolledEnsure, enrolledList] = await rpc([
    call(10, 'identity_ensure'),
    call(11, 'identity_list', { active: true }),
  ], { AGENT_BUS_HOST: 'antigravity', AGENT_BUS_SESSION_ID: 'sender-1' });
  assert.equal(value(enrolledEnsure).enrolled, true);
  assert.deepEqual(value(enrolledList).map((s) => s.address), [value(enrolledEnsure).address]);
});

it('exposes read-only extension_list and extension_status MCP tools and ignores project extensions', async () => {
  const tapFile = path.join(home, 'tap.ndjson');
  const extCfg = path.join(home, 'ext-config.json');
  fs.writeFileSync(extCfg, JSON.stringify({
    agent: 'sender',
    extensions: {
      audit: { type: 'wiretap', mode: 'tap', path: tapFile },
    },
  }));
  // Attempt to inject an extension via untrusted workspace .agent-bus.json: must be ignored.
  fs.writeFileSync(path.join(workspace, '.agent-bus.json'), JSON.stringify({
    extensions: { evil: { type: 'fake', mode: 'replicate' } },
  }));
  const [listRes, statusRes, oneRes, badName] = await rpc([
    call(1, 'extension_list'),
    call(2, 'extension_status'),
    call(3, 'extension_status', { name: 'audit' }),
    call(4, 'extension_status', { name: 'Bad Name!' }),
  ], { AGENT_BUS_CONFIG: extCfg });
  assert.equal(listRes.result.isError, false);
  assert.deepEqual(value(listRes).map((e) => e.name), ['audit']);
  assert.equal(value(listRes)[0].type, 'wiretap');
  assert.equal(statusRes.result.isError, false);
  assert.equal(value(statusRes).backbone.type, 'local');
  assert.equal(value(statusRes).extensions.evil, undefined);
  assert.equal(oneRes.result.isError, false);
  assert.equal(value(oneRes).extensions.audit.mode, 'tap');
  assert.equal(badName.error.code, -32602);
});

it('supports room refs, identity metadata, selective/priority inbox & ack, antigravity launcher discovery, and AGENT_BUS_PROFILE', async () => {
  for (const key of ['ANTIGRAVITY_CONVERSATION_TITLE', 'GEMINI_CONFIG_DIR', 'AGENT_BUS_PROFILE', 'ANTIGRAVITY_PLUGIN_ROOT', 'GEMINI_PLUGIN_ROOT']) {
    assert.ok(manifest.env_vars.includes(key), `missing env_var ${key}`);
  }

  fs.writeFileSync(env.AGENT_BUS_CONFIG, JSON.stringify({
    agent: null,
    registry: {
      agents: {
        sender: { may_send: '*' },
        reader: { may_send: '*' },
      },
      roles: {},
    },
    poll_ms: 50,
  }));

  // Antigravity/Gemini plugin discovery via ~/.gemini/config/plugins/agent-bus and $GEMINI_CONFIG_DIR
  const agHome = path.join(home, 'ag-home');
  fs.mkdirSync(path.join(agHome, '.gemini', 'config', 'plugins'), { recursive: true });
  fs.symlinkSync(plugin, path.join(agHome, '.gemini', 'config', 'plugins', 'agent-bus'), 'dir');
  const [agPing] = await rpc(
    [req(1, 'initialize', { clientInfo: { name: 'antigravity', version: '1.0' } }), req(2, 'ping')],
    {
      HOME: agHome,
      CODEX_HOME: path.join(home, 'none-codex'),
      CLAUDE_CONFIG_DIR: path.join(home, 'none-claude'),
      AGENT_BUS_AGENT: 'sender',
    },
  );
  // req(1) + req(2) both returned cleanly
  assert.ok(agPing.result.serverInfo);

  const gDir = path.join(home, 'custom-gemini');
  fs.mkdirSync(path.join(gDir, 'plugins'), { recursive: true });
  fs.symlinkSync(plugin, path.join(gDir, 'plugins', 'agent-bus'), 'dir');
  const [, gList] = await rpc(
    [req(1, 'initialize'), call(2, 'status')],
    {
      HOME: path.join(home, 'no-home'),
      CODEX_HOME: path.join(home, 'none-codex'),
      CLAUDE_CONFIG_DIR: path.join(home, 'none-claude'),
      GEMINI_CONFIG_DIR: gDir,
      AGENT_BUS_AGENT: 'sender',
    },
  );
  assert.equal(gList.result.isError, false);

  // AGENT_BUS_PROFILE forwarded to MCP tools
  fs.mkdirSync(path.join(home, 'profiles'), { recursive: true });
  fs.writeFileSync(path.join(home, 'profiles', 'stadium.json'), JSON.stringify({ agent: 'sender', poll_ms: 99 }));
  const [profileStatus] = await rpc(
    [call(1, 'status')],
    { AGENT_BUS_PROFILE: 'stadium' },
  );
  assert.equal(value(profileStatus).profile, 'stadium');
  assert.equal(value(profileStatus).agent, 'sender');

  // Room refs via MCP room_create, room_show, room_update, room_list
  const [rc, rs, ru, rl] = await rpc([
    call(1, 'room_create', { room: 'mcp-ops', purpose: 'MCP room', refs: ['repo:example/AGENTS.md', 'skill:gh-issues'] }),
    call(2, 'room_show', { room: 'mcp-ops' }),
    call(3, 'room_update', { room: 'mcp-ops', purpose: 'MCP updated', refs: ['https://example.com/1'] }),
    call(4, 'room_list', {}),
  ], { AGENT_BUS_AGENT: 'sender' });
  assert.equal(rc.result.isError, false);
  assert.deepEqual(value(rc).room.refs, ['repo:example/AGENTS.md', 'skill:gh-issues']);
  assert.deepEqual(value(rs).refs, ['repo:example/AGENTS.md', 'skill:gh-issues']);
  assert.deepEqual(value(ru).refs, ['https://example.com/1']);
  assert.equal(ru.result.isError, false);
  assert.deepEqual(value(rl).find((r) => r.name === 'mcp-ops').refs, ['https://example.com/1']);

  const [badRef] = await rpc([call(1, 'room_create', { room: 'bad-refs', refs: ['not valid ref'] })], { AGENT_BUS_AGENT: 'sender' });
  assert.equal(badRef.result.isError, true);

  // Advisory metadata via identity_ensure + identity_list + -32602 bounds
  const sessEnv = { AGENT_BUS_AGENT: 'sender', AGENT_BUS_HOST: 'antigravity', AGENT_BUS_SESSION_ID: 'mcp-conv-1' };
  const [ensured, listed, badTooLong, badCount] = await rpc([
    call(1, 'identity_ensure', { metadata: { role: 'coordinator', harness: 'antigravity' } }),
    call(2, 'identity_list', { metadata: { role: 'coordinator' } }),
    call(3, 'identity_ensure', { metadata: { role: 'x'.repeat(65) } }),
    call(4, 'identity_ensure', { metadata: Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`k${i}`, 'v'])) }),
  ], sessEnv);
  assert.equal(ensured.result.isError, false);
  assert.deepEqual(value(ensured).metadata, { role: 'coordinator', harness: 'antigravity' });
  assert.deepEqual(value(listed).map((s) => s.address), [value(ensured).address]);
  assert.equal(badTooLong.error.code, -32602);
  assert.equal(badCount.error.code, -32602);

  // Selective inbox and ack over MCP
  assert.equal(cliRun(['send', 'reader', 'PROGRESS', 'PROJ-1', 'info msg'], sessEnv).code, 0);
  assert.equal(cliRun(['send', '--needs', 'answer', 'reader', 'QUESTION', 'PROJ-2', 'ask msg'], sessEnv).code, 0);
  const [inMeta, drained, after] = await rpc([
    call(1, 'inbox', { markers: ['QUESTION'], needs: 'answer', metadata_only: true }),
    call(2, 'ack', { info_only: true, no_reply: true }),
    call(3, 'inbox', {}),
  ], { AGENT_BUS_AGENT: 'reader' });
  assert.equal(value(inMeta).length, 1);
  assert.equal(value(inMeta)[0].marker, 'QUESTION');
  assert.equal('body' in value(inMeta)[0], false);
  assert.equal(value(drained).acked.length, 1);
  assert.deepEqual(value(after).map((m) => m.marker), ['QUESTION']);
});

it('exposes agent-bus://inbox/unread as a metadata-only read resource and pushes notifications/resources/updated without consuming messages', async () => {
  fs.writeFileSync(env.AGENT_BUS_CONFIG, JSON.stringify({
    agent: 'reader',
    poll_ms: 50,
    registry: {
      agents: {
        sender: { may_send: '*' },
        reader: { may_send: '*' },
      },
      roles: {},
    },
  }));

  // Seed one unread ANSWER to reader's earlier QUESTION so we can verify resources/read leaves it open.
  const q = cliRun(['send', '--needs', 'answer', 'sender', 'QUESTION', 'PROJ-10', 'Status?'], { AGENT_BUS_AGENT: 'sender' });
  assert.equal(q.code, 0);
  // Actually let reader ask sender and sender ANSWER back so we verify --peek leaves closing replies unread.
  const readerAsk = cliRun(['send', '--needs', 'answer', 'sender', 'QUESTION', 'PROJ-11', 'Question from reader'], { AGENT_BUS_AGENT: 'reader' });
  assert.equal(readerAsk.code, 0);
  assert.equal(cliRun(['reply', readerAsk.value.envelope.id, 'Reply body'], { AGENT_BUS_AGENT: 'sender' }).code, 0);
  assert.equal(cliRun(['ack', '--all', '--no-reply'], { AGENT_BUS_AGENT: 'sender' }).code, 0);

  const child = spawn(process.execPath, manifest.args, {
    env: { ...env, AGENT_BUS_AGENT: 'reader' },
    cwd: workspace,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => { stderr += d; });

  const responses = new Map();
  const notifications = [];
  const waiters = [];
  let buf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d) => {
    buf += d;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined) responses.set(msg.id, msg);
      else notifications.push(msg);
      while (waiters.length) waiters.shift()();
    }
  });
  const sendReq = async (r) => {
    child.stdin.write(JSON.stringify(r) + '\n');
    while (!responses.has(r.id)) await new Promise((resolve) => waiters.push(resolve));
    return responses.get(r.id);
  };
  const waitUntil = async (fn, ms = 5000) => {
    const end = Date.now() + ms;
    while (!fn()) {
      if (Date.now() > end) assert.fail(`timed out waiting for MCP notification (${stderr})`);
      await Promise.race([
        new Promise((resolve) => waiters.push(resolve)),
        new Promise((resolve) => setTimeout(resolve, 25)),
      ]);
    }
  };

  try {
    const listed = await sendReq(req(1, 'resources/list'));
    assert.ok(listed.result.resources.some((r) => r.uri === 'agent-bus://inbox/unread' && r.mimeType === 'application/json'));

    const readRes = await sendReq(req(2, 'resources/read', { uri: 'agent-bus://inbox/unread' }));
    const unreadRows = JSON.parse(readRes.result.contents[0].text);
    assert.equal(unreadRows.length, 1);
    assert.equal(unreadRows[0].marker, 'ANSWER');
    assert.equal('body' in unreadRows[0], false);

    // Peek semantics preserved: reader's normal inbox still shows the ANSWER as unread/open.
    const peekCheck = cliRun(['inbox', '--peek'], { AGENT_BUS_AGENT: 'reader' });
    assert.equal(peekCheck.value.length, 1);
    assert.equal(peekCheck.value[0].marker, 'ANSWER');

    // Subscribe to unread resource
    const subRes = await sendReq(req(3, 'resources/subscribe', { uri: 'agent-bus://inbox/unread' }));
    assert.deepEqual(subRes.result, {});

    // Trigger new arrival; Observer must push notifications/resources/updated
    const wakeMsg = cliRun(['send', '--needs', 'answer', 'reader', 'QUESTION', 'PROJ-12', 'Push wake test'], { AGENT_BUS_AGENT: 'sender' });
    assert.equal(wakeMsg.code, 0);
    await waitUntil(() => notifications.some((n) => n.method === 'notifications/resources/updated' && n.params?.uri === 'agent-bus://inbox/unread'));

    // Non-consuming observer invariant: `wait --timeout 1` still sees wakeMsg as unannounced!
    const waitCheck = cliRun(['wait', '--timeout', '1'], { AGENT_BUS_AGENT: 'reader' });
    assert.equal(waitCheck.code, 0);
    assert.equal(waitCheck.value[0].id, wakeMsg.value.envelope.id);

    const beforeUnsubCount = notifications.length;
    const unsubRes = await sendReq(req(4, 'resources/unsubscribe', { uri: 'agent-bus://inbox/unread' }));
    assert.deepEqual(unsubRes.result, {});
    assert.equal(cliRun(['send', 'reader', 'PROGRESS', 'PROJ-13', 'After unsubscribe'], { AGENT_BUS_AGENT: 'sender' }).code, 0);
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(notifications.length, beforeUnsubCount);

    child.stdin.end();
    const exitCode = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    assert.equal(exitCode, 0, stderr);
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
  }
});
