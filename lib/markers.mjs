import { PERSON_MARKERS } from './person.mjs';

// Marker sets. All of them are defaults: a programme replaces any list in its config.

/** Chat markers every message may carry. A programme may rename or add (config `markers`). */
export const DEFAULT_MARKERS = Object.freeze([
  'TRIAGE-PROPOSAL', 'TRIAGE-REPLY', 'TRIAGE-DECISION', 'HANDOFF', 'ACK', 'PROGRESS',
  'QUESTION', 'ANSWER', 'TIMEOUT', 'VERIFY-REQUEST', 'VERIFY-RESULT', 'EVIDENCE', 'READY', 'MERGED',
  'BLOCKED', 'PAUSED', 'HANDBACK', 'EPIC-REVIEW', 'PROTOCOL CHANGE',
  'INVITE', 'JOIN', 'LEAVE', 'ROOM-CREATED', 'ROOM-ARCHIVED',
  'ENROLL-REQUEST', 'ENROLL-GRANT', 'ENROLL-APPROVED',
  ...PERSON_MARKERS, // what a person's text becomes (see person.mjs)
]);

/** Markers a watcher with --auto-receipt answers with an ACK when an agent sends them (a person's messages always get one). */
export const DEFAULT_RECEIPT_MARKERS = Object.freeze(['QUESTION', 'HV-REQUEST']);

/** Markers the router mirrors to the record sink (the design's "record markers"). */
export const DEFAULT_RECORD_MARKERS = Object.freeze([
  'HANDOFF', 'VERIFY-REQUEST', 'VERIFY-RESULT', 'EVIDENCE', 'READY', 'MERGED', 'BLOCKED',
  'PAUSED', 'HANDBACK', 'PROTOCOL CHANGE', 'ROOM-CREATED', 'ENROLL-APPROVED',
]);

/**
 * Enrollment markers. Only the enrollment code sends them (the router refuses a plain `send` of
 * one), and policy, not the marker allowlist, governs them: a request may come from an agent the
 * registry does not know yet, a grant or an approval only from a listed approver.
 */
export const ENROLL_MARKERS = Object.freeze(['ENROLL-REQUEST', 'ENROLL-GRANT', 'ENROLL-APPROVED']);

/** Markers that must never reach the record queue, whatever the config or a flag says. */
export const NEVER_RECORD_MARKERS = Object.freeze(['ENROLL-GRANT']);

/** Room lifecycle markers. The router sends them itself; policy, not the allowlist, governs them. */
export const CONTROL_MARKERS = Object.freeze(['INVITE', 'JOIN', 'LEAVE', 'ROOM-CREATED', 'ROOM-ARCHIVED']);

/** Markers that change a gate or a hard stop. Refused when they arrive over a shared login. */
export const DEFAULT_GATE_MARKERS = Object.freeze(['READY', 'MERGED', 'HANDBACK', 'PROTOCOL CHANGE', 'TRIAGE-DECISION']);

/** Markers that ring through quiet hours. */
export const DEFAULT_URGENT_MARKERS = Object.freeze(['BLOCKED', 'PAUSED']);
