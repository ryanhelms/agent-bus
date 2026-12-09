import { BusError } from './errors.mjs';
import { AGENT_RE } from './envelope.mjs';

/**
 * BLOB TRANSPORT. Enrollment can also travel as one line of text over any channel the two people already
 * share: a Jira comment, a GitHub issue, email, a chat message, a paste. A new agent that has no
 * credentials yet cannot reach the bus, so this is how the first contact works. The request holds no
 * secret (an id, a public key, a fingerprint). The grant is signed ciphertext. Both are safe to paste anywhere.
 *
 *   agent-bus-enroll-request/2 {"id":...,"agent":...,"public_key":"<64 hex>","fingerprint":"<words>","to":...,"adapters":[...],"at":...}
 *   agent-bus-enroll-grant/2   {"v":2,"h":"<header>","epk":"<64 hex>","nonce":"<24 hex>","ct":"<hex>","tag":"<32 hex>","sig":"<128 hex>"}
 *
 * Reading is tolerant of how the text was pasted (surrounding words, quotes, a markdown code fence, a
 * list or quote marker, smart quotes) and strict about what it accepts: exactly one blob of the
 * expected kind, version 2, known fields only, exact sizes, bounded input.
 */
export const BLOB_VERSION = 2;
export const MAX_INPUT_BYTES = 64 * 1024;
export const DEFAULT_MAX_BLOB_BYTES = 3000;
const MAX_CT_HEX = 16384;
const KINDS = ['request', 'grant'];
const ANY = /agent-bus-enroll-([a-z]+)\/(\d+)[ \t]/g;
const HEX = /^[0-9a-f]+$/;

const bad = (code, message) => new BusError(code, message);

const prefix = (kind) => `agent-bus-enroll-${kind}/${BLOB_VERSION} `;

/** One line: the prefix and the compact JSON. JSON.stringify never emits a newline, so the line is text-safe. */
export function encodeBlob(kind, obj) {
  if (!KINDS.includes(kind)) throw bad('blob_kind', `unknown blob kind ${kind}`);
  return `${prefix(kind)}${JSON.stringify(obj)}`;
}

/** Normalise the quote characters word processors and chat tools substitute. */
const straighten = (s) => s.replace(/[“”„‟″]/g, '"').replace(/[‘’‚‛′]/g, "'");

/**
 * Find the one blob of `kind` in `text` and return its parsed JSON. Refuses: input over the limit, no
 * blob, a blob of the other kind only, more than one blob, a version other than 2, text that is not JSON.
 */
export function findBlob(text, kind) {
  if (typeof text !== 'string') throw bad('blob_none', 'no text was given');
  if (Buffer.byteLength(text) > MAX_INPUT_BYTES) {
    throw bad('blob_too_large', `the input is over ${MAX_INPUT_BYTES} bytes: paste only the enrollment line`);
  }
  const flat = straighten(text);
  const found = [...flat.matchAll(ANY)].map((m) => ({ kind: m[1], version: m[2], at: m.index, end: m.index + m[0].length }));
  const mine = found.filter((f) => f.kind === kind);
  if (found.length === 0) throw bad('blob_none', `no enrollment line found: it starts with agent-bus-enroll-${kind}/${BLOB_VERSION}`);
  if (mine.length === 0) throw bad('blob_wrong_kind', `this is an enrollment ${found[0].kind}, but a ${kind} was expected`);
  if (found.length > 1) throw bad('blob_ambiguous', `found ${found.length} enrollment lines: give exactly one`);
  const [hit] = mine;
  if (hit.version !== String(BLOB_VERSION)) {
    throw bad('blob_version', `this is version ${hit.version}; this agent-bus reads version ${BLOB_VERSION}`);
  }
  // the JSON runs to the last closing brace on the line; whatever follows (a quote, a fence, a bullet) is noise
  const lineEnd = flat.indexOf('\n', hit.end);
  const line = flat.slice(hit.end, lineEnd === -1 ? undefined : lineEnd);
  const close = line.lastIndexOf('}');
  if (close === -1 || !line.trimStart().startsWith('{')) {
    throw bad('blob_malformed', 'the enrollment line is cut off or not JSON: copy the whole line');
  }
  try {
    const obj = JSON.parse(line.slice(0, close + 1));
    if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('not an object');
    return obj;
  } catch {
    throw bad('blob_malformed', 'the enrollment line is not valid JSON: copy the whole line, with no line break inside it');
  }
}

const onlyKeys = (obj, keys) => {
  const extra = Object.keys(obj).filter((k) => !keys.includes(k));
  if (extra.length) throw bad('blob_malformed', `unexpected field ${extra[0].slice(0, 30)}`);
};

/** A request blob, validated: { id, agent, public_key, fingerprint, to, adapters, at }. */
export function decodeRequest(text) {
  const o = findBlob(text, 'request');
  onlyKeys(o, ['id', 'agent', 'public_key', 'fingerprint', 'to', 'adapters', 'at']);
  const ok =
    typeof o.id === 'string' &&
    /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(o.id) &&
    typeof o.agent === 'string' &&
    AGENT_RE.test(o.agent) &&
    typeof o.public_key === 'string' &&
    o.public_key.length === 64 &&
    HEX.test(o.public_key) &&
    typeof o.fingerprint === 'string' &&
    o.fingerprint.length <= 200 &&
    typeof o.to === 'string' &&
    AGENT_RE.test(o.to) &&
    Array.isArray(o.adapters) &&
    o.adapters.length <= 16 &&
    o.adapters.every((a) => typeof a === 'string' && /^[a-z0-9][a-z0-9-]{0,31}$/.test(a)) &&
    typeof o.at === 'string' &&
    !Number.isNaN(Date.parse(o.at));
  if (!ok) throw bad('blob_malformed', 'the enrollment request has a field of the wrong form or size');
  return o;
}

/** A grant blob, validated: the signed sealed body { v: 2, h, epk, nonce, ct, tag, sig }. */
export function decodeGrant(text) {
  const o = findBlob(text, 'grant');
  onlyKeys(o, ['v', 'h', 'epk', 'nonce', 'ct', 'tag', 'sig']);
  const hex = (v, n) => typeof v === 'string' && HEX.test(v) && (n ? v.length === n : v.length % 2 === 0 && v.length <= MAX_CT_HEX);
  if (
    o.v !== BLOB_VERSION ||
    typeof o.h !== 'string' ||
    o.h.length > 2048 ||
    !hex(o.epk, 64) ||
    !hex(o.nonce, 24) ||
    !hex(o.tag, 32) ||
    !hex(o.sig, 128) ||
    !hex(o.ct)
  ) {
    throw bad('blob_malformed', 'the enrollment grant has a field of the wrong form or size');
  }
  return o;
}
