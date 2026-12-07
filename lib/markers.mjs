// Marker sets. All of them are defaults: a programme replaces any list in its config.

/** Chat markers every message may carry. A programme may rename or add (config `markers`). */
export const DEFAULT_MARKERS = Object.freeze([
  'TRIAGE-PROPOSAL', 'TRIAGE-REPLY', 'TRIAGE-DECISION', 'HANDOFF', 'ACK', 'PROGRESS',
  'QUESTION', 'ANSWER', 'VERIFY-REQUEST', 'VERIFY-RESULT', 'EVIDENCE', 'READY', 'MERGED',
  'BLOCKED', 'PAUSED', 'HANDBACK', 'EPIC-REVIEW', 'PROTOCOL CHANGE',
  'INVITE', 'JOIN', 'LEAVE', 'ROOM-CREATED', 'ROOM-ARCHIVED',
]);

/** Markers the router mirrors to the record sink (the design's "record markers"). */
export const DEFAULT_RECORD_MARKERS = Object.freeze([
  'HANDOFF', 'VERIFY-REQUEST', 'VERIFY-RESULT', 'EVIDENCE', 'READY', 'MERGED', 'BLOCKED',
  'PAUSED', 'HANDBACK', 'PROTOCOL CHANGE', 'ROOM-CREATED',
]);

/** Room lifecycle markers. The router sends them itself; policy, not the allowlist, governs them. */
export const CONTROL_MARKERS = Object.freeze(['INVITE', 'JOIN', 'LEAVE', 'ROOM-CREATED', 'ROOM-ARCHIVED']);

/** Markers that change a gate or a hard stop. Refused when they arrive over a shared login. */
export const DEFAULT_GATE_MARKERS = Object.freeze(['READY', 'MERGED', 'HANDBACK', 'PROTOCOL CHANGE', 'TRIAGE-DECISION']);

/** Markers that ring through quiet hours. */
export const DEFAULT_URGENT_MARKERS = Object.freeze(['BLOCKED', 'PAUSED']);
