import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { createEnvelope } from '../lib/envelope.mjs';
import { RecordSink } from '../lib/records.mjs';

let dir;
let sink;
const env = (over = {}) => createEnvelope({ from: 'agent-a', to: 'agent-b', marker: 'EVIDENCE', subject: 'PROJ-1', body: 'ran the checks', ...over });
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bus-rec-')); sink = new RecordSink({ dir }); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('record sink', () => {
  it('queues a pending JSON record with the comment text and the ticket target', () => {
    const e = env();
    const r = sink.write(e);
    assert.equal(r.queued, true);
    assert.deepEqual(r.target, { issue: 'PROJ-1', from: 'thread' });
    const [rec] = sink.list('pending');
    assert.equal(rec.id, e.id);
    assert.ok(rec.text.startsWith('agent-a: EVIDENCE PROJ-1\nran the checks'));
    assert.ok(rec.text.endsWith(`bus-id: ${e.id}`));
  });

  it('writes an envelope id once, in any state', () => {
    const e = env();
    assert.equal(sink.write(e).queued, true);
    assert.deepEqual(sink.write(e), { queued: false, duplicate: true, state: 'pending', id: e.id });
    sink.claim();
    assert.equal(sink.write(e).state, 'claimed');
    sink.done(e.id, { ref: 'comment-1' });
    assert.equal(sink.write(e).state, 'done');
    assert.equal(sink.list('pending').length, 0);
  });

  it('has no target when neither thread nor subject is a ticket key', () => {
    assert.equal(sink.write(env({ subject: 'plain words', thread: 'misc' })).target, null);
  });

  it('takes the ticket from the machine line first, then thread, whole subject, subject first word', () => {
    const line = 'agent-a: EVIDENCE key=PROJ-288 head=0123456789ab state=queued\n\nran it';
    assert.deepEqual(sink.write(env({ subject: 'PROJ-288 evidence', thread: 'queue', body: line })).target, { issue: 'PROJ-288', from: 'line' });
    assert.deepEqual(sink.write(env({ subject: 'PROJ-288 evidence', thread: 'queue' })).target, { issue: 'PROJ-288', from: 'subject-word' });
    assert.deepEqual(sink.write(env({ subject: 'PROJ-7', thread: 'PROJ-9' })).target, { issue: 'PROJ-9', from: 'thread' });
    assert.deepEqual(sink.write(env({ subject: 'PROJ-7', thread: 'PROJ-9', body: 'a: ACK key=PROJ-5 state=ready' })).target, { issue: 'PROJ-5', from: 'line' });
    // a machine line whose key is not a ticket key falls through to the next source
    assert.deepEqual(sink.write(env({ subject: 'PROJ-7 x', thread: 'misc', body: 'a: ACK key=notakey state=ready' })).target, { issue: 'PROJ-7', from: 'subject-word' });
    assert.equal(sink.write(env({ subject: 'evidence for PROJ-7', thread: 'misc' })).target, null);
  });

  it('claims each record once, and finishing needs a claim', () => {
    const e = env();
    sink.write(e);
    assert.equal(sink.claim().length, 1);
    assert.equal(sink.claim().length, 0);
    assert.throws(() => sink.done('nope'), (x) => x.code === 'not_claimed');
    const done = sink.done(e.id, { ref: 'c1' });
    assert.equal(done.ref, 'c1');
    assert.equal(sink.done(e.id).status, 'done', 'finishing twice is harmless');
  });

  it('fail returns the record to the queue, then gives up after five attempts', () => {
    const e = env();
    sink.write(e);
    for (let i = 1; i <= 4; i++) { assert.equal(sink.claim().length, 1); sink.fail(e.id, 'jira down'); assert.equal(sink.list('pending').length, 1); }
    sink.claim();
    sink.fail(e.id, 'still down');
    assert.equal(sink.list('failed').length, 1);
    assert.equal(sink.list('pending').length, 0);
  });

  it('next takes one record with a lease and gives exactly what a session posts: id, issue, body', () => {
    let t = Date.parse('2026-12-08T10:00:00Z');
    const s = new RecordSink({ dir, now: () => new Date(t) });
    const e1 = env({ body: 'first' });
    const e2 = env({ body: 'second', subject: 'PROJ-2' });
    s.write(e1);
    t += 1000;
    s.write(e2);
    const n = s.next();
    assert.deepEqual(Object.keys(n).sort(), ['attempts', 'body', 'id', 'issue', 'lease', 'lease_until', 'marker']);
    assert.equal(n.id, e1.id, 'oldest first');
    assert.equal(n.issue, 'PROJ-1');
    assert.ok(n.body.startsWith('agent-a: EVIDENCE PROJ-1\nfirst') && n.body.endsWith(`bus-id: ${e1.id}`), 'the body is the exact comment text');
    assert.equal(n.lease_until, '2026-12-08T10:15:01.000Z');
    assert.equal(s.next().id, e2.id, 'a leased record is not handed out again');
    assert.equal(s.next(), null, 'nothing left');
    t += 16 * 60_000;
    assert.equal(s.next().id, e1.id, 'an expired lease is handed out again');
    assert.equal(s.done(e1.id, { ref: 'c1' }).ref, 'c1');
  });

  it('next hands out a record with no ticket as issue null', () => {
    sink.write(env({ subject: 'words', thread: 'misc' }));
    assert.equal(sink.next().issue, null);
  });

  it('skip closes a record without posting', () => {
    const e = env();
    sink.write(e);
    sink.claim();
    const r = sink.skip(e.id, 'no ticket');
    assert.equal(r.skipped, true);
    assert.equal(sink.list('done').length, 1);
  });

  it('re-claims a claim that went stale', () => {
    let t = Date.parse('2026-12-07T10:00:00Z');
    const s = new RecordSink({ dir, now: () => new Date(t) });
    const e = env();
    s.write(e);
    assert.equal(s.claim().length, 1);
    t += 60_000;
    assert.equal(s.claim().length, 0);
    t += 20 * 60_000;
    assert.equal(s.claim().length, 1);
  });
});

it('recovers an interrupted claim, then fences stale workers and leases after reclamation', () => {
  const e = env();
  const start = Date.parse('2026-12-08T09:00:00Z');
  let time = start;
  const now = () => new Date(time);
  const original = new RecordSink({dir,owner:'original',now});
  const replacement = new RecordSink({dir,owner:'replacement',now});
  original.write(e);
  const interrupted = {
    ...original.list()[0], status:'claimed', attempts:1, claimed_by:'original', lease:'initial-lease',
    claimed_at:now().toISOString(), lease_until:new Date(start+900000).toISOString()
  };
  fs.writeFileSync(path.join(dir,'.transition.json'),JSON.stringify({from:'pending',to:'claimed',record:interrupted}));
  assert.equal(replacement.list('pending').length,0);
  assert.equal(replacement.list('claimed')[0].lease,'initial-lease');
  assert.equal(replacement.claim().length,0);
  time += 900001;
  const [next] = replacement.claim();
  assert.notEqual(next.lease,interrupted.lease);
  assert.throws(()=>original.done(e.id,{lease:interrupted.lease}),err=>err.code==='stale_lease');
  assert.throws(()=>replacement.fail(e.id,'stale',interrupted.lease),err=>err.code==='stale_lease');
  assert.equal(replacement.done(e.id,{lease:next.lease}).status,'done');
});
