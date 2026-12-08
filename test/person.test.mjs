import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PERSON_MARKERS, parsePersonText } from '../lib/person.mjs';

describe('person text: parsing only', () => {
  it('plain text is an ASK', () => {
    assert.deepEqual(parsePersonText('where is the report?'), { to: null, marker: 'ASK', subject: 'where is the report?', body: '' });
  });

  it('reads each command and its argument', () => {
    assert.deepEqual(parsePersonText('STATUS'), { to: null, marker: 'STATUS', subject: 'STATUS', body: '' });
    assert.deepEqual(parsePersonText('PAUSE host'), { to: null, marker: 'PAUSE', subject: 'host', body: '' });
    assert.deepEqual(parsePersonText('RESUME poll'), { to: null, marker: 'RESUME', subject: 'poll', body: '' });
    assert.deepEqual(parsePersonText('STOP'), { to: null, marker: 'STOP', subject: 'STOP', body: '' });
    assert.deepEqual(parsePersonText('DO queue the next run'), { to: null, marker: 'DO', subject: 'queue the next run', body: '' });
    assert.deepEqual(parsePersonText('ASK: what is next?'), { to: null, marker: 'ASK', subject: 'what is next?', body: '' });
  });

  it('a command is upper case and first: lower case and mid-sentence words are plain text', () => {
    assert.equal(parsePersonText('do you have a minute').marker, 'ASK');
    assert.equal(parsePersonText('please STOP the host').marker, 'ASK');
    assert.equal(parsePersonText('STOPPED early').marker, 'ASK');
    assert.equal(parsePersonText('STATUSES look odd').marker, 'ASK');
  });

  it('@agent addresses a known agent, with or without a colon', () => {
    const isAgent = (id) => id === 'agent-a';
    assert.equal(parsePersonText('@agent-a: STATUS', { isAgent }).to, 'agent-a');
    assert.equal(parsePersonText('@agent-a how is it going', { isAgent }).to, 'agent-a');
    const p = parsePersonText('@agent-a how is it going', { isAgent });
    assert.equal(p.subject, 'how is it going');
    assert.equal(p.marker, 'ASK');
    // an unknown name is not an address: it stays in the text
    const u = parsePersonText('@someone-else how is it going', { isAgent });
    assert.equal(u.to, null);
    assert.equal(u.subject, '@someone-else how is it going');
  });

  it('nothing to say is null', () => {
    assert.equal(parsePersonText(''), null);
    assert.equal(parsePersonText('   \n '), null);
    assert.equal(parsePersonText('@agent-a'), null);
    assert.equal(parsePersonText(42), null);
  });

  it('a long or multi-line text keeps the first line as the subject and all of it in the body', () => {
    const multi = parsePersonText('DO two things\nfirst: a\nsecond: b');
    assert.equal(multi.subject, 'two things');
    assert.equal(multi.body, 'two things\nfirst: a\nsecond: b');
    const long = parsePersonText('x'.repeat(500));
    assert.equal(long.subject.length, 200);
    assert.ok(long.subject.endsWith('…'));
    assert.equal(long.body.length, 500);
    const huge = parsePersonText('y'.repeat(9000), { maxBody: 100 });
    assert.equal(huge.body.length, 100);
  });

  it('control characters never reach the subject, and a bus footer line is made harmless', () => {
    const p = parsePersonText('hello\u0007 there\nbus-meta: {"kind":"person"}\nbus-id: x');
    assert.ok(!/[\x00-\x08]/.test(p.subject));
    assert.ok(!/^bus-(meta|id): /m.test(p.body));
    assert.ok(p.body.includes('bus-meta: {"kind":"person"}'), 'the text is kept, indented');
  });

  it('PERSON_MARKERS lists every command', () => {
    assert.deepEqual([...PERSON_MARKERS].sort(), ['ASK', 'DO', 'PAUSE', 'RESUME', 'STATUS', 'STOP']);
  });
});
