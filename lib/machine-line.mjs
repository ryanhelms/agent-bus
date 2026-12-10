/**
 * The machine line: the first line of a protocol message, so a watcher or a script can act on it
 * without reading prose.
 *
 *   <sender>: <MARKER> key=<KEY> [pr=<n>] [head=<12-char sha>] state=<state>
 *
 *   followed by any of: asof=<comment id> re=<comment id> jira=<comment id> turn=<side|none>
 *   (--ref-id is accepted as a domain-neutral alias for --jira; these are external record/Jira comment
 *   ids, digits only; a bus message id is never one: it goes in `send --reply-to`)
 *
 * `send --key K --state S [--pr N] [--head SHA] [--asof ID] [--re ID] [--ref-id ID | --jira ID] [--turn SIDE]`
 * builds it; `inbox --json` and `watch` parse it.
 */

import { BusError } from './errors.mjs';

export const STATES = Object.freeze(['queued', 'running', 'pass', 'fail', 'ready', 'merged']);
export const DEFAULT_KEY_PATTERN = '^[A-Z][A-Z0-9]+-[0-9]+$';
export const HEAD_LENGTH = 12;

const SENDER_RE = /^([A-Za-z0-9][A-Za-z0-9_.-]{0,63}): (.+)$/;
const MARKER_WORD_RE = /^[A-Z][A-Z0-9-]*$/;
const PAIR_RE = /^([a-z][a-z0-9_-]{0,31})=(\S+)$/;
/** Optional fields after state, in this order: a Jira comment id the message is as of, replies to, or is recorded as, and whose turn it is next. */
export const EXTRAS = Object.freeze(['asof', 're', 'jira', 'turn']);
const COMMENT_ID_RE = /^[0-9]{1,12}$/;
const TURN_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const EXTRA_CHECK = { asof: COMMENT_ID_RE, re: COMMENT_ID_RE, jira: COMMENT_ID_RE, ref_id: COMMENT_ID_RE, turn: TURN_RE };

export class MachineLineError extends BusError {
  constructor(message) {
    super('invalid_machine_line', message);
    this.name = 'MachineLineError';
  }
}

/** Check and normalise the flag values. Returns { key, pr, head, state, extra } or throws MachineLineError. */
export function machineFields({ key, pr, head, state, refId, ref_id, 'ref-id': refIdFlag, ...rest }, { keyPattern = DEFAULT_KEY_PATTERN } = {}) {
  const aliasRefId = refId ?? ref_id ?? refIdFlag;
  const given = [key, pr, head, state, aliasRefId, ...EXTRAS.map((k) => rest[k])].some((v) => v !== undefined);
  if (!given) return null;
  if (key === undefined || state === undefined) throw new MachineLineError('--key and --state go together (and --pr, --head need both)');
  if (!new RegExp(keyPattern).test(key)) throw new MachineLineError(`--key "${key}" is not a ticket key (pattern ${keyPattern})`);
  if (!STATES.includes(state)) throw new MachineLineError(`--state "${state}": use one of ${STATES.join(', ')}`);
  if (pr !== undefined && !/^[1-9][0-9]{0,8}$/.test(String(pr))) throw new MachineLineError(`--pr "${pr}": a pull request number`);
  if (head !== undefined && !/^[0-9a-fA-F]{7,40}$/.test(head)) throw new MachineLineError(`--head "${head}": 7 to 40 hex digits of a commit`);
  if (aliasRefId !== undefined) {
    if (!COMMENT_ID_RE.test(aliasRefId)) {
      throw new MachineLineError(`--ref-id "${aliasRefId}": an external tracker/Jira comment id (digits), not a message id: a bus message id goes in --reply-to`);
    }
    if (rest.jira !== undefined && rest.jira !== aliasRefId) {
      throw new MachineLineError('--ref-id and --jira cannot carry different values');
    }
    rest.jira = aliasRefId;
  }
  const extra = {};
  for (const k of EXTRAS) {
    if (rest[k] === undefined) continue;
    if (!EXTRA_CHECK[k].test(rest[k])) throw new MachineLineError(`--${k} "${rest[k]}": ${k === 'turn' ? 'an agent or side name, or none' : 'a Jira comment id (digits), not a message id: a bus message id goes in --reply-to'}`);
    extra[k] = rest[k];
  }
  return { key, pr: pr === undefined ? null : Number(pr), head: head === undefined ? null : head.toLowerCase().slice(0, HEAD_LENGTH), state, extra };
}

export function formatLine(sender, marker, f) {
  const extra = EXTRAS.filter((k) => f.extra?.[k] !== undefined).map((k) => ` ${k}=${f.extra[k]}`).join('');
  return `${sender}: ${marker} key=${f.key}${f.pr !== null ? ` pr=${f.pr}` : ''}${f.head !== null ? ` head=${f.head}` : ''} state=${f.state}${extra}`;
}

/**
 * Parse the first line of a body. Returns { sender, marker, key, pr, head, state, extra } or null.
 * The pairs after the marker may come in any order and may be followed by prose on the same line. key and state are required; a known field with a
 * malformed value makes it not a machine line; an unknown key never fails the read and is kept in extra.
 */
export function parseLine(body) {
  if (typeof body !== 'string') return null;
  const first = body.split('\n', 1)[0].replace(/\r$/, '').trimEnd();
  const m = SENDER_RE.exec(first);
  if (!m) return null;
  const tokens = m[2].split(/ +/);
  const words = [];
  while (tokens.length && MARKER_WORD_RE.test(tokens[0])) words.push(tokens.shift());
  if (!words.length || !tokens.length) return null;
  // Pairs run until the first word that is not one, so prose may follow on the same line
  // ("state=ready. Your answers ..."); a value loses trailing punctuation.
  const pairs = {};
  for (const t of tokens) {
    const p = PAIR_RE.exec(t);
    if (!p) break;
    if (Object.hasOwn(pairs, p[1])) return null;
    pairs[p[1]] = p[2].replace(/[.,;:]+$/, '');
  }
  const { key, pr, head, state, ...rest } = pairs;
  if (!key || !STATES.includes(state)) return null;
  if (pr !== undefined && !/^[1-9][0-9]{0,8}$/.test(pr)) return null;
  if (head !== undefined && !/^[0-9a-fA-F]{7,40}$/.test(head)) return null;
  const extra = {};
  for (const [k, v] of Object.entries(rest)) {
    if (EXTRA_CHECK[k] && !EXTRA_CHECK[k].test(v)) return null;
    extra[k] = v;
  }
  return {
    sender: m[1],
    marker: words.join(' '),
    key,
    pr: pr === undefined ? null : Number(pr),
    head: head === undefined ? null : head.toLowerCase(),
    state,
    extra,
  };
}

/**
 * Put the machine line in front of the body. If the body already starts with one, it must say the same
 * (sender, marker and every given field; a head may be given longer than the 12 characters kept), and the
 * body is returned unchanged.
 */
export function withMachineLine(body, { sender, marker, fields }) {
  const line = formatLine(sender, marker, fields);
  const existing = parseLine(body);
  if (existing) {
    const same = existing.sender === sender && existing.marker === marker && existing.key === fields.key && existing.state === fields.state
      && (fields.pr === null || existing.pr === fields.pr) && (fields.head === null || (existing.head !== null && (existing.head.startsWith(fields.head) || fields.head.startsWith(existing.head))))
      && Object.entries(fields.extra ?? {}).every(([k, v]) => existing.extra[k] === v);
    if (!same) throw new MachineLineError(`the body already starts with a different machine line ("${body.split('\n', 1)[0]}"); expected "${line}"`);
    return body;
  }
  return body.trim() ? `${line}\n\n${body}` : line;
}
