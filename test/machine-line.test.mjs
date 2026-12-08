import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { MachineLineError, STATES, formatLine, machineFields, parseLine, withMachineLine } from '../lib/machine-line.mjs';
import { watchLine } from '../lib/cli.mjs';

describe('machine line: fields', () => {
  it('needs nothing when no flag is given', () => {
    assert.equal(machineFields({}), null);
  });

  it('keeps 12 characters of the head, lower case, and the pr as a number', () => {
    assert.deepEqual(machineFields({ key: 'PROJ-314', pr: '378', head: '6FD3ECE939D09919BCF5EE6B160110247738878F', state: 'queued' }),
      { key: 'PROJ-314', pr: 378, head: '6fd3ece939d0', state: 'queued', extra: {} });
  });

  it('refuses a key without a state, a bad key, a bad state, a bad pr and a bad head', () => {
    assert.throws(() => machineFields({ key: 'PROJ-1' }), MachineLineError);
    assert.throws(() => machineFields({ pr: '3', state: 'pass' }), MachineLineError);
    assert.throws(() => machineFields({ key: 'bp-1', state: 'pass' }), /not a ticket key/);
    assert.throws(() => machineFields({ key: 'PROJ-1', state: 'done' }), /use one of queued, running/);
    assert.throws(() => machineFields({ key: 'PROJ-1', state: 'pass', pr: '#3' }), /pull request number/);
    assert.throws(() => machineFields({ key: 'PROJ-1', state: 'pass', head: 'xyz1234' }), /hex digits/);
    assert.throws(() => machineFields({ key: 'PROJ-1', state: 'pass', head: 'abc12' }), /hex digits/);
  });

  it('honours a configured key pattern', () => {
    assert.ok(machineFields({ key: 'abc_1', state: 'pass' }, { keyPattern: '^[a-z]+_[0-9]+$' }));
  });

  it('has a running state between queued and the result', () => {
    assert.deepEqual(STATES, ['queued', 'running', 'pass', 'fail', 'ready', 'merged']);
  });
});

describe('machine line: format and parse', () => {
  const f = { key: 'PROJ-314', pr: 378, head: '7d28c58af162', state: 'running' };

  it('formats the agreed line and reads it back', () => {
    const line = formatLine('coord', 'HV-RESULT', f);
    assert.equal(line, 'coord: HV-RESULT key=PROJ-314 pr=378 head=7d28c58af162 state=running');
    assert.deepEqual(parseLine(`${line}\n\nprose`), { sender: 'coord', marker: 'HV-RESULT', ...f, extra: {} });
  });

  it('leaves out pr and head when they are not given', () => {
    const line = formatLine('worker-a', 'PROGRESS', { key: 'PROJ-119', pr: null, head: null, state: 'ready' });
    assert.equal(line, 'worker-a: PROGRESS key=PROJ-119 state=ready');
    assert.deepEqual(parseLine(line), { sender: 'worker-a', marker: 'PROGRESS', key: 'PROJ-119', pr: null, head: null, state: 'ready', extra: {} });
  });

  it('reads a marker with a space and a CRLF line end', () => {
    assert.equal(parseLine('coord: PROTOCOL CHANGE key=PROJ-108 state=ready\r\nmore').marker, 'PROTOCOL CHANGE');
  });

  it('reads prose after the pairs on the same line, as sent today', () => {
    const l = parseLine("coord: ACK key=PROJ-119 state=ready. Your answers are recorded: items 1,2,3,5 agreed");
    assert.equal(l.state, 'ready');
    assert.equal(l.key, 'PROJ-119');
    assert.deepEqual(l.extra, {});
  });

  it('reads asof, re, jira and turn, keeps an unknown key, and refuses a malformed known one', () => {
    const l = parseLine('coord: HV-RESULT key=PROJ-314 pr=378 state=pass asof=19357 re=19357 jira=19390 turn=worker-a via=host2');
    assert.deepEqual(l.extra, { asof: '19357', re: '19357', jira: '19390', turn: 'worker-a', via: 'host2' });
    assert.equal(parseLine('a: ACK key=PROJ-1 state=ready jira=abc'), null);
    assert.equal(parseLine('a: ACK key=PROJ-1 state=ready pr=x'), null);
    assert.equal(parseLine('a: ACK key=PROJ-1 key=PROJ-2 state=ready'), null);
    assert.equal(parseLine('a: ACK state=ready'), null);
  });

  it('formats the extras after state in a fixed order', () => {
    const fields = machineFields({ key: 'PROJ-1', state: 'ready', turn: 'none', jira: '19390', asof: '19357' });
    assert.equal(formatLine('a', 'ACK', fields), 'a: ACK key=PROJ-1 state=ready asof=19357 jira=19390 turn=none');
    assert.throws(() => machineFields({ key: 'PROJ-1', state: 'ready', re: 'c19357' }), /comment id/);
    assert.throws(() => machineFields({ key: 'PROJ-1', state: 'ready', turn: 'two words' }), /side name/);
    for (const k of ['asof', 're', 'jira']) {
      assert.throws(() => machineFields({ key: 'PROJ-1', state: 'ready', [k]: '5b356d68-f2d2-4b06-a66d-87025182b4f7' }), /Jira comment id.*not a message id.*--reply-to/, `--${k} given a bus message id`);
    }
    assert.throws(() => machineFields({ turn: 'none' }), /go together/);
  });

  it('returns null for prose, an unknown state and a line that is not first', () => {
    assert.equal(parseLine('coord: HV-RESULT pass on 161a2be'), null);
    assert.equal(parseLine('worker-a: ACK key=PROJ-1 state=maybe'), null);
    assert.equal(parseLine('hello\nworker-a: ACK key=PROJ-1 state=ready'), null);
    assert.equal(parseLine(undefined), null);
  });
});

describe('machine line: in front of a body', () => {
  const fields = { key: 'PROJ-314', pr: 378, head: '6fd3ece939d0', state: 'queued', extra: {} };

  it('adds the line, a blank line, then the body; an empty body is the line alone', () => {
    assert.equal(withMachineLine('text', { sender: 'worker-a', marker: 'HV-REQUEST', fields }),
      'worker-a: HV-REQUEST key=PROJ-314 pr=378 head=6fd3ece939d0 state=queued\n\ntext');
    assert.equal(withMachineLine('', { sender: 'worker-a', marker: 'ACK', fields }), formatLine('worker-a', 'ACK', fields));
  });

  it('keeps a body that already starts with the same line, and refuses one that disagrees', () => {
    const body = 'worker-a: HV-REQUEST key=PROJ-314 pr=378 head=6fd3ece939d0 state=queued\n\ntext';
    assert.equal(withMachineLine(body, { sender: 'worker-a', marker: 'HV-REQUEST', fields }), body);
    assert.throws(() => withMachineLine(body, { sender: 'worker-a', marker: 'HV-REQUEST', fields: { ...fields, state: 'pass' } }), /different machine line/);
    assert.throws(() => withMachineLine(body, { sender: 'worker-a', marker: 'EVIDENCE', fields }), /different machine line/);
    assert.throws(() => withMachineLine(body, { sender: 'worker-a', marker: 'HV-REQUEST', fields: { ...fields, head: '7d28c58af162' } }), /different machine line/);
    assert.throws(() => withMachineLine(body, { sender: 'worker-a', marker: 'HV-REQUEST', fields: { ...fields, extra: { jira: '1' } } }), /different machine line/);
  });
});

describe('machine line: the CLI', () => {
  const BIN = path.join(import.meta.dirname, '..', 'scripts', 'agent-bus');
  let dir;
  beforeEach(() => { dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bus-ml-'))); fs.mkdirSync(path.join(dir, 'work')); });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
  const as = (agent) => (args, opts = {}) => {
    const env = { PATH: process.env.PATH, HOME: dir, AGENT_BUS_CONFIG: path.join(dir, 'config.json'), AGENT_BUS_ROOT: path.join(dir, 'root'), AGENT_BUS_NO_PROJECT_CONFIG: '1', AGENT_BUS_AGENT: agent };
    const r = spawnSync(process.execPath, [BIN, ...args], { env, cwd: path.join(dir, 'work'), input: opts.input, encoding: 'utf8' });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };

  it('send --key --pr --head --state puts the line first; inbox --json parses it', () => {
    const s = as('worker-a')(['send', 'coord', 'evidence', 'PROJ-314 pr=378', '-', '--key', 'PROJ-314', '--pr', '378', '--head', '6fd3ece939d09919bcf5ee6b160110247738878f', '--state', 'queued'], { input: 'please run --all' });
    assert.equal(s.code, 0, s.err);
    const [m] = JSON.parse(as('coord')(['inbox', '--json']).out);
    assert.equal(m.body, 'worker-a: EVIDENCE key=PROJ-314 pr=378 head=6fd3ece939d0 state=queued\n\nplease run --all');
    assert.deepEqual(m.line, { sender: 'worker-a', marker: 'EVIDENCE', key: 'PROJ-314', pr: 378, head: '6fd3ece939d0', state: 'queued', extra: {} });
  });

  it('inbox --json gives line null for a body without one', () => {
    as('a')(['send', 'b', 'PROGRESS', 'PROJ-1', 'just prose']);
    assert.equal(JSON.parse(as('b')(['inbox', '--json']).out)[0].line, null);
  });

  it('send --asof --jira --turn adds the extras', () => {
    assert.equal(as('a')(['send', 'b', 'ACK', 'PROJ-1', 'ok', '--key', 'PROJ-1', '--state', 'ready', '--re', '19357', '--turn', 'none']).code, 0);
    const [m] = JSON.parse(as('b')(['inbox', '--json']).out);
    assert.equal(m.body, 'a: ACK key=PROJ-1 state=ready re=19357 turn=none\n\nok');
    assert.deepEqual(m.line.extra, { re: '19357', turn: 'none' });
  });

  it('a bad flag is a usage error (exit 2) and sends nothing', () => {
    const r = as('a')(['send', 'b', 'PROGRESS', 'PROJ-1', 'x', '--key', 'PROJ-1', '--state', 'done']);
    assert.equal(r.code, 2);
    assert.match(r.err, /use one of queued, running/);
    const r2 = as('a')(['send', 'b', 'PROGRESS', 'PROJ-1', 'a: PROGRESS key=PROJ-2 state=ready', '--key', 'PROJ-1', '--state', 'ready']);
    assert.equal(r2.code, 2);
    assert.match(r2.err, /different machine line/);
    assert.match(as('b')(['inbox']).out, /no new messages/);
  });

  it('watch lines carry the parsed fields', () => {
    const msg = { envelope: { from: 'coord', marker: 'HV-RESULT', subject: 'PROJ-314', thread: 'PROJ-314', room: null, id: '509ee18b-0000', body: 'coord: HV-RESULT key=PROJ-314 pr=378 head=7d28c58af162 state=running\n\nstarted 04:21Z' } };
    assert.equal(watchLine(msg), 'coord: HV-RESULT PROJ-314 | thread=PROJ-314 id=509ee18b key=PROJ-314 pr=378 head=7d28c58af162 state=running');
    assert.equal(watchLine({ envelope: { ...msg.envelope, body: 'prose' } }), 'coord: HV-RESULT PROJ-314 | thread=PROJ-314 id=509ee18b');
  });
});
