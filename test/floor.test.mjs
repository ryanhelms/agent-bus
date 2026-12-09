import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { FakeAdapter, FakeHub } from '../lib/adapters/fake.mjs';
import { routerFor } from './helpers/conformance.mjs';
import { FLOOR_EPOCH, FileState } from '../lib/state.mjs';

let dir;
let hub;
const R = (agent) => routerFor(new FakeAdapter({ agent, hub }), { dir });
const floorFile = (agent) => path.join(dir, 'state', 'floors', agent, 'fake');

beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bus-floor-')); hub = new FakeHub(); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('the floor: a cursor below which every message was seen and handled', () => {
  it('a floor written by an older reader is not trusted: a message that reader could not decode is found once the reader can', async () => {
    // Why: before the human-channel change a Slack reader returned null for a person's plain text, so the
    // message was never listed, never handled, and the floor moved past it. The reader that can decode it
    // now starts below the floor. The floor records which decoding it was written under.
    const a = R('agent-a'); const b = R('agent-b');
    await a.send({ to: 'agent-b', marker: 'PROGRESS', subject: 'PROJ-1', body: 'older, never handled' });
    const sent2 = await a.send({ to: 'agent-b', marker: 'PROGRESS', subject: 'PROJ-2', body: 'newer, handled' });
    const [m1, m2] = (await b.receive()).messages;
    await b.markHandled([m2]); // handled out of order: the floor stays below m1
    fs.mkdirSync(path.dirname(floorFile('agent-b')), { recursive: true });
    fs.writeFileSync(floorFile('agent-b'), `${m2.cursor}\n`); // an old-format floor: a cursor, no epoch
    assert.equal(new FileState(path.join(dir, 'state')).floor('agent-b', 'fake'), undefined, 'an old-format floor is ignored');
    const again = (await b.receive()).messages;
    assert.deepEqual(again.map((m) => m.envelope.id), [m1.envelope.id], 'the unhandled message below the old floor is delivered');
    assert.ok(sent2.envelope);
  });

  it('after the next ack the floor carries the epoch and works as before', async () => {
    const a = R('agent-a'); const b = R('agent-b');
    await a.send({ to: 'agent-b', marker: 'PROGRESS', subject: 'PROJ-1', body: '1' });
    const [m1] = (await b.receive()).messages;
    await b.markHandled([m1]);
    assert.match(fs.readFileSync(floorFile('agent-b'), 'utf8'), new RegExp(`^${m1.cursor}\\nepoch=${FLOOR_EPOCH}\\n$`));
    assert.equal(new FileState(path.join(dir, 'state')).floor('agent-b', 'fake'), m1.cursor);
    await a.send({ to: 'agent-b', marker: 'PROGRESS', subject: 'PROJ-2', body: '2' });
    assert.equal((await b.receive()).messages.length, 1, 'only the new message');
  });

  it('a floor from a newer epoch is not trusted either', () => {
    const s = new FileState(path.join(dir, 'state'));
    fs.mkdirSync(path.dirname(floorFile('agent-b')), { recursive: true });
    fs.writeFileSync(floorFile('agent-b'), `0000000009\nepoch=${FLOOR_EPOCH + 1}\n`);
    assert.equal(s.floor('agent-b', 'fake'), undefined);
  });
});
