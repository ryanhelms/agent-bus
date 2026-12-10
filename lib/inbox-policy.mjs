import { CONTROL_MARKERS, ENROLL_MARKERS } from './markers.mjs';

/**
 * Control-bus markers prioritized ahead of actionable and informational traffic.
 */
export const CONTROL_PRIORITY_MARKERS = Object.freeze([
  ...CONTROL_MARKERS,
  ...ENROLL_MARKERS,
  'PROTOCOL CHANGE',
]);

export const INBOX_TIERS = Object.freeze({
  CONTROL: 'control',
  ACTIONABLE: 'actionable',
  INFO: 'info',
});

const TIER_RANK = Object.freeze({
  [INBOX_TIERS.CONTROL]: 0,
  [INBOX_TIERS.ACTIONABLE]: 1,
  [INBOX_TIERS.INFO]: 2,
});

function chronologicalCompare(a, b) {
  return a.envelope.ts.localeCompare(b.envelope.ts) || a.cursor.localeCompare(b.cursor);
}

/**
 * Base selective-consumer matcher shared across inbox ordering strategies.
 */
class BaseInboxStrategy {
  classify(item) {
    const marker = item.envelope.marker;
    if (CONTROL_PRIORITY_MARKERS.includes(marker)) {
      return { tier: INBOX_TIERS.CONTROL, rank: TIER_RANK[INBOX_TIERS.CONTROL] };
    }
    const needs = item.envelope.needs;
    if (needs === 'answer' || needs === 'ack') {
      return { tier: INBOX_TIERS.ACTIONABLE, rank: TIER_RANK[INBOX_TIERS.ACTIONABLE] };
    }
    return { tier: INBOX_TIERS.INFO, rank: TIER_RANK[INBOX_TIERS.INFO] };
  }

  matches(item, { markers, needs, infoOnly = false } = {}) {
    const e = item.envelope;
    if (markers?.length && !markers.includes(e.marker)) return false;
    if (needs?.length && !needs.includes(e.needs)) return false;
    if (infoOnly && (this.classify(item).tier !== INBOX_TIERS.INFO || item.kind === 'person')) return false;
    return true;
  }

  order(items) {
    return [...items].sort((a, b) => this.compare(a, b));
  }
}

/**
 * PriorityInboxStrategy (GoF Strategy / EIP Control Bus & Selective Consumer).
 *
 * Orders inbound messages into 3 tiers (Control -> Actionable -> Informational)
 * before any `--limit` slice so informational chatter cannot starve invites or
 * actionable requests.
 */
export class PriorityInboxStrategy extends BaseInboxStrategy {
  constructor() {
    super();
    this.preservesTransportOrder = false;
  }

  compare(a, b) {
    return (this.classify(a).rank - this.classify(b).rank) || chronologicalCompare(a, b);
  }
}

/**
 * ChronologicalInboxStrategy preserves strict timestamp/cursor order.
 */
export class ChronologicalInboxStrategy extends BaseInboxStrategy {
  constructor() {
    super();
    this.preservesTransportOrder = true;
  }

  compare(a, b) {
    return chronologicalCompare(a, b);
  }
}

export const defaultInboxStrategy = new PriorityInboxStrategy();

/**
 * Metadata-only projection for wakeups (`wait --json`, `watch --json`, MCP unread resource).
 * Deliberately omits `body`, `line`, and transport secrets to uphold body-omission security.
 */
export function waitMetadata(item) {
  const e = item.envelope;
  const out = {
    id: e.id,
    from: e.from,
    to: e.to,
    room: e.room,
    thread: e.thread,
    marker: e.marker,
    needs: e.needs,
    subject: e.subject,
    kind: item.kind === 'person' ? 'person' : 'agent',
    ts: e.ts,
    refs: [...(e.refs ?? [])],
  };
  if (item.digest) out.digest = item.digest;
  return out;
}
