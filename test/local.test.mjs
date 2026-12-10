import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { LocalAdapter } from '../lib/adapters/local.mjs';
import { createEnvelope } from '../lib/envelope.mjs';
import { listSeq } from '../lib/util.mjs';

let root;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bus-local-')); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const lib = (f) => pathToFileURL(path.join(import.meta.dirname, '..', 'lib', f)).href;

/** A separate OS process: only real processes exercise the write race. */
function child(code, args) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ['--input-type=module', '-e', code, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', (c) => (c === 0 ? resolve() : reject(new Error(`child exited ${c}: ${err}`))));
  });
}

const SENDER = `
import { LocalAdapter } from ${JSON.stringify(lib('adapters/local.mjs'))};
import { createEnvelope } from ${JSON.stringify(lib('envelope.mjs'))};
const [root, agent, n] = process.argv.slice(1);
const a = new LocalAdapter({ agent, root });
for (let i = 0; i < Number(n); i++) {
  await a.send(createEnvelope({ from: agent, to: 'agent-c', marker: 'PROGRESS', subject: 'PROJ-1', body: agent + ':' + i }));
}`;

describe('local adapter: two sessions, one machine', () => {
  it('two processes writing to one inbox lose nothing, duplicate nothing, and leave no gap', async () => {
    const N = 40;
    await Promise.all([child(SENDER, [root, 'agent-a', N]), child(SENDER, [root, 'agent-b', N])]);
    const dir = path.join(root, 'agents', 'agent-c', 'inbox');
    const files = listSeq(dir);
    assert.equal(files.length, 2 * N);
    assert.deepEqual(files.map((f) => f.seq), Array.from({ length: 2 * N }, (_, i) => i + 1), 'numbers are 1..80 with no gap');
    const c = new LocalAdapter({ agent: 'agent-c', root });
    const got = await c.history({ address: 'agent-c' });
    assert.equal(new Set(got.map((g) => g.envelope.id)).size, 2 * N);
    for (const who of ['agent-a', 'agent-b']) {
      const mine = got.filter((g) => g.envelope.from === who).map((g) => Number(g.envelope.body.split(':')[1]));
      assert.deepEqual(mine, Array.from({ length: N }, (_, i) => i), `${who} messages arrive in the order sent`);
    }
    assert.ok(!fs.readdirSync(dir).some(n=>n.endsWith('.tmp') || n==='.append.json'), 'no unfinished append left behind');
  });

  it('two processes creating the same room agree on one owner', async () => {
    const code = `
import { LocalAdapter } from ${JSON.stringify(lib('adapters/local.mjs'))};
const [root, agent] = process.argv.slice(1);
const { created } = await new LocalAdapter({ agent, root }).createRoom({ name: 'work-x', private: true });
console.log(created);`;
    const out = [];
    const run = (agent) => new Promise((resolve, reject) => {
      const p = spawn(process.execPath, ['--input-type=module', '-e', code, root, agent]);
      let s = '';
      p.stdout.on('data', (d) => { s += d; });
      p.on('close', (c) => (c === 0 ? resolve(s.trim()) : reject(new Error('child failed'))));
    });
    out.push(...(await Promise.all([run('agent-a'), run('agent-b')])));
    assert.deepEqual(out.sort(), ['false', 'true']);
    const room = (await new LocalAdapter({ agent: 'agent-a', root }).listRooms())[0];
    assert.ok(['agent-a', 'agent-b'].includes(room.owner));
    assert.equal((await new LocalAdapter({ agent: 'agent-a', root }).members('work-x')).length, 1);
  });

  it('ignores scratch files and half-named files, and skips an unreadable message', async () => {
    const a = new LocalAdapter({ agent: 'agent-a', root });
    const b = new LocalAdapter({ agent: 'agent-b', root });
    await a.send(createEnvelope({ from: 'agent-a', to: 'agent-b', marker: 'PROGRESS', subject: 'PROJ-1' }));
    const dir = path.join(root, 'agents', 'agent-b', 'inbox');
    fs.writeFileSync(path.join(dir, '000000000009.json.tmp'), '{');
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'x');
    fs.writeFileSync(path.join(dir, '000000000002.json'), '{not json');
    assert.equal((await b.history({ address: 'agent-b' })).length, 1);
  });

  it('refuses an agent id or address that could leave the root', async () => {
    assert.throws(() => new LocalAdapter({ agent: '../evil', root }), (e) => e.code === 'bad_config');
    const a = new LocalAdapter({ agent: 'agent-a', root });
    await assert.rejects(a.history({ address: '../agent-b' }), (e) => e.code === 'bad_address');
    await assert.rejects(a.createRoom({ name: '../x' }), (e) => e.code === 'bad_room_name');
    await assert.rejects(a.send(createEnvelope({ from: 'agent-a', to: 'agent-b', marker: 'PROGRESS', subject: 'PROJ-1' }), { recipients: ['../x'] }), (e) => e.code === 'bad_address');
    assert.deepEqual(fs.readdirSync(root).sort(), [], 'nothing was written');
  });

  it('keeps files private to the owner', async () => {
    const a = new LocalAdapter({ agent: 'agent-a', root });
    await a.send(createEnvelope({ from: 'agent-a', to: 'agent-b', marker: 'PROGRESS', subject: 'PROJ-1' }));
    const file = path.join(root, 'agents', 'agent-b', 'inbox', '000000000001.json');
    assert.equal(fs.statSync(file).mode & 0o077, 0);
  });
});

it('deduplicates two concurrent processes and recovers a published envelope with an unfinished append', async () => {
  const e = createEnvelope({ id:'same-message', from:'agent-a', to:'agent-b', marker:'PROGRESS', subject:'PROJ-1' });
  const entry = lib('adapters/local.mjs');
  const code = "const {LocalAdapter}=await import(process.argv[1]); const [root, e]=process.argv.slice(2); await new LocalAdapter({agent:'agent-a',root}).send(JSON.parse(e));";
  const args = [entry,root,JSON.stringify(e)];
  await Promise.all(Array.from({length:4}, () => child(code,args)));
  const inbox = path.join(root,'agents','agent-b','inbox');
  assert.equal(listSeq(inbox).length,1);
  const file = path.join(inbox,'000000000001.json');
  const record = JSON.parse(fs.readFileSync(file));
  fs.unlinkSync(path.join(inbox,'.ids',e.id));
  fs.writeFileSync(path.join(inbox,'.index.json'),JSON.stringify({first:1,last:0}));
  fs.writeFileSync(path.join(inbox,'.append.json'),JSON.stringify({seq:1,id:e.id,record}));
  await child(code,args);
  assert.deepEqual(listSeq(inbox).map(f=>f.seq),[1]);
  assert.ok(fs.existsSync(path.join(inbox,'.ids',e.id)));
  assert.equal(fs.existsSync(path.join(inbox,'.append.json')),false);
});

it('migrates a noncontiguous pre-index mailbox and performs constant-work caught-up and small reads', async t => {
  const to = new LocalAdapter({agent:'agent-b',root});
  const inbox = path.join(root,'agents','agent-b','inbox');
  fs.mkdirSync(inbox,{recursive:true});
  const base = {from:'agent-a',to:'agent-b',marker:'PROGRESS',subject:'PROJ-1'};
  for(const seq of [1,3,4]) {
    const envelope = createEnvelope({...base,id:'legacy-'+seq});
    fs.writeFileSync(path.join(inbox,String(seq).padStart(12,'0')+'.json'),JSON.stringify({envelope}));
  }
  assert.deepEqual((await to.history({})).map(m=>m.cursor),['000000000001','000000000003','000000000004']);
  const sender = new LocalAdapter({agent:'agent-a',root});
  assert.equal((await sender.send(createEnvelope({...base,id:'legacy-3'}))).duplicate,true);
  const readdir = fs.readdirSync, read = fs.readFileSync;
  let payloadReads=0;
  t.mock.method(fs,'readdirSync',(dir,...rest)=>{
    assert.notEqual(path.resolve(dir),inbox,'an indexed reader should never list the mailbox');
    return readdir(dir,...rest);
  });
  t.mock.method(fs,'readFileSync',(file,...rest)=>{
    if(path.dirname(file)===inbox && /^\d{12}\.json$/.test(path.basename(file))) payloadReads++;
    return read(file,...rest);
  });
  assert.deepEqual(await to.history({},'000000000004'),[]);
  assert.equal(payloadReads,0);
  assert.equal((await to.history({limit:1})).length,1);
  assert.equal(payloadReads,1);
});

it('persists and updates room refs and normalizes legacy room files without refs', async () => {
  const a = new LocalAdapter({ agent: 'agent-a', root });
  const b = new LocalAdapter({ agent: 'agent-b', root });
  const refs = ['repo:org/repo/AGENTS.md', 'skill:github-issues'];
  const created = await a.createRoom({ name: 'work-refs', purpose: 'p', subject: 'PROJ-1', private: false, refs });
  assert.equal(created.created, true);
  assert.deepEqual(created.room.refs, refs);
  assert.deepEqual((await b.listRooms())[0].refs, refs);

  await assert.rejects(b.updateRoom({ name: 'work-refs', refs: ['skill:hijack'] }), (e) => e.code === 'forbidden');
  const updated = await a.updateRoom({ name: 'work-refs', refs: ['https://example.test/issues/9'], purpose: 'p2' });
  assert.deepEqual(updated.refs, ['https://example.test/issues/9']);
  assert.equal(updated.purpose, 'p2');

  const legacyDir = path.join(root, 'rooms', 'legacy-room');
  fs.mkdirSync(legacyDir, { recursive: true });
  fs.writeFileSync(path.join(legacyDir, 'room.json'), JSON.stringify({
    id: 'legacy-room', name: 'legacy-room', purpose: 'old', subject: null, private: false,
    owner: 'agent-a', state: 'open', created_at: new Date().toISOString(), archived_at: null, address: 'local:legacy-room',
  }));
  assert.deepEqual((await b.listRooms()).find((r) => r.name === 'legacy-room').refs, []);
});
