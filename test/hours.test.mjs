import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { localDay, nextOpen, withinHours } from '../lib/hours.mjs';

const h = { tz: 'America/New_York', days: [1, 2, 3, 4, 5], start: '09:00', end: '17:00' };

describe('quiet hours', () => {
  it('no hours means always reachable', () => assert.equal(withinHours(undefined), true));
  it('is inside on a weekday at noon local, outside at night and on the weekend', () => {
    assert.equal(withinHours(h, new Date('2026-12-07T17:00:00Z')), true); // Monday 12:00 EST
    assert.equal(withinHours(h, new Date('2026-12-08T03:00:00Z')), false); // Monday 22:00 EST
    assert.equal(withinHours(h, new Date('2026-12-12T17:00:00Z')), false); // Saturday
  });
  it('finds the next opening', () => {
    const t = nextOpen(h, new Date('2026-12-11T23:00:00Z')); // Friday evening
    assert.equal(t.toISOString(), '2026-12-14T14:00:00.000Z'); // Monday 09:00 EST
  });
  it('supports a window that crosses midnight', () => {
    const night = { tz: 'UTC', start: '22:00', end: '06:00' };
    assert.equal(withinHours(night, new Date('2026-12-07T23:30:00Z')), true);
    assert.equal(withinHours(night, new Date('2026-12-07T12:00:00Z')), false);
  });
  it('reports the local day', () => assert.equal(localDay(h, new Date('2026-12-08T03:00:00Z')), '2026-12-07'));
});

it('finds a five-minute window on its first minute', () => {
  const narrow = {tz:'UTC',days:[1,2,3,4,5],start:'09:00',end:'09:05'};
  assert.equal(nextOpen(narrow,new Date('2026-12-08T08:37:34Z')).toISOString(),'2026-12-08T09:00:00.000Z');
});

it('attributes an overnight window to its opening day', () => {
  const monday = {tz:'UTC',days:[1],start:'22:00',end:'02:00'};
  assert.equal(withinHours(monday,new Date('2026-12-08T01:59Z')),true);
  assert.equal(withinHours(monday,new Date('2026-12-07T01:59Z')),false);
  assert.equal(nextOpen(monday,new Date('2026-12-08T02:00Z')).toISOString(),'2026-12-14T22:00:00.000Z');
});

it('uses the first possible instant through a skipped hour or a repeated opening', () => {
  const zone = { tz: 'America/New_York', days: [7] };
  assert.equal(nextOpen({ ...zone, start: '02:30', end: '03:10' }, new Date('2026-03-08T06:59Z')).toISOString(), '2026-03-08T07:00:00.000Z');
  assert.equal(nextOpen({ ...zone, start: '01:30', end: '01:35' }, new Date('2026-11-01T05:45Z')).toISOString(), '2026-11-01T06:30:00.000Z');
});

it('covers 23:59 when end is omitted or set to 24:00', () => {
  assert.equal(withinHours({ tz: 'UTC', days: [1] }, new Date('2026-12-07T23:59:00Z')), true);
  assert.equal(withinHours({ tz: 'UTC', days: [1], start: '00:00', end: '24:00' }, new Date('2026-12-07T23:59:00Z')), true);
});
