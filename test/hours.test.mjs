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
