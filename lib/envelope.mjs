import crypto from 'node:crypto';
import { BusError } from './errors.mjs';
import { DEFAULT_MARKERS } from './markers.mjs';
import { validateProtocolFields } from './protocol-bundle.mjs';
import { byteLength } from './util.mjs';

/**
 * The envelope: one message, independent of any product.
 *
 *   id        unique id; the dedupe key across every adapter
 *   room      the room it is posted in, or null for the default (direct) room
 *   thread    the conversation key inside a room: a ticket key, a PR, a named thread
 *   from      agent id of the sender
 *   to        an agent id, a role, or a room name
 *   marker    one of the configured markers
 *   subject   the work item it concerns
 *   body      plain text
 *   refs      links
 *   reply_to  the id it answers, or null
 *   needs     ack | answer | none
 *   ts, ttl   time sent (ISO 8601) and seconds it stays useful (null = no limit)
 *   via       adapters it has crossed (loop prevention)
 *   v         optional: the sender's plugin version (12-character commit); absent when unknown
 */
export const FIELDS = Object.freeze(['id', 'room', 'thread', 'from', 'to', 'marker', 'subject', 'body', 'refs', 'reply_to', 'needs', 'ts', 'ttl', 'via']);
export const OPTIONAL_FIELDS = Object.freeze(['v', 'protocol', 'protocol_fields', 'session_auth']);
export const NEEDS = Object.freeze(['ack', 'answer', 'none']);

export const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
export const AGENT_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
export const ROOM_RE = /^[a-z0-9][a-z0-9-]{0,79}$/;
export const ADAPTER_NAME_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const MARKER_RE = /^(?=.{1,64}$)[A-Z][A-Z0-9]*(?:[ -][A-Z0-9]+)*$/;
const THREAD_RE = /^[^\s\x00-\x1f\x7f]{1,128}$/;
export const REF_RE = /^[^\s\x00-\x1f\x7f]{1,2048}$/;
const CONTROL_RE = /[\x00-\x1f\x7f]/;
const META_PREFIX = 'bus-meta: ';
const ID_PREFIX = 'bus-id: ';

export const LIMITS = Object.freeze({ subject: 200, refs: 32, via: 32 });

/** Validate and copy bounded opaque reference URIs (EIP Claim Check). */
export function validateRefs(refs = [], { code = 'invalid_envelope', label = 'refs' } = {}) {
  if (!Array.isArray(refs) || refs.length > LIMITS.refs || !refs.every((r) => typeof r === 'string' && REF_RE.test(r))) {
    throw new BusError(code, `${label} must be at most ${LIMITS.refs} non-whitespace strings (1-2048 characters)`);
  }
  return [...refs];
}

export function problems(env, { markers } = {}) {
  const out = [];
  if (env === null || typeof env !== 'object' || Array.isArray(env)) return ['envelope must be an object'];
  const str = (k) => typeof env[k] === 'string';
  if (!str('id') || !ID_RE.test(env.id)) out.push('id must be 1-128 characters of letters, digits, _ . : -');
  if (env.room !== null && !(str('room') && ROOM_RE.test(env.room))) out.push('room must be null or a lower-case room name');
  if (!str('thread') || !THREAD_RE.test(env.thread)) out.push('thread must be 1-128 characters with no whitespace');
  if (!str('from') || !AGENT_RE.test(env.from)) out.push('from must be an agent id');
  if (!str('to') || !AGENT_RE.test(env.to)) out.push('to must be an agent id, a role or a room name');
  if (!str('marker') || !MARKER_RE.test(env.marker)) out.push('marker must be upper-case words');
  else if (markers && !markers.includes(env.marker)) out.push(`marker ${env.marker} is not in the configured marker list`);
  if (!str('subject') || env.subject.length === 0 || env.subject.length > LIMITS.subject || CONTROL_RE.test(env.subject)) {
    out.push(`subject must be 1-${LIMITS.subject} characters on one line`);
  }
  if (!str('body') || env.body.includes('\u0000')) out.push('body must be text');
  else if (/^bus-(meta|id): /m.test(env.body)) out.push('body may not contain a line that starts with "bus-meta:" or "bus-id:"');
  if (!Array.isArray(env.refs) || env.refs.length > LIMITS.refs || !env.refs.every((r) => typeof r === 'string' && REF_RE.test(r))) {
    out.push('refs must be a list of links with no whitespace');
  }
  if (env.reply_to !== null && !(str('reply_to') && ID_RE.test(env.reply_to))) out.push('reply_to must be null or an id');
  if (!NEEDS.includes(env.needs)) out.push(`needs must be one of ${NEEDS.join(', ')}`);
  if (!str('ts') || Number.isNaN(Date.parse(env.ts))) out.push('ts must be an ISO 8601 time');
  if (env.ttl !== null && !(Number.isInteger(env.ttl) && env.ttl > 0)) out.push('ttl must be null or a positive number of seconds');
  if (!Array.isArray(env.via) || env.via.length > LIMITS.via || !env.via.every((v) => typeof v === 'string' && AGENT_RE.test(v))) {
    out.push('via must be a list of adapter names');
  }
  if (env.v !== undefined && env.v !== null && !(str('v') && /^[0-9a-f]{7,40}$/.test(env.v))) out.push('v must be absent, null or a commit (7-40 lower-case hex)');
  if (env.protocol !== undefined) {
    const p = env.protocol;
    if (!p || typeof p !== 'object' || ![null,Object.prototype].includes(Object.getPrototypeOf(p)) || Object.keys(p).length !== 4 ||
        !['id','sequence','revision','digest'].every(k=>Object.hasOwn(p,k)) ||
        typeof p.id !== 'string' || !/^[a-z][a-z0-9.-]{0,63}$/.test(p.id) ||
        !Number.isSafeInteger(p.sequence) || p.sequence < 0 ||
        ![p.revision,p.digest].every(x => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x))) out.push('invalid protocol reference');
  }
  try { validateProtocolFields(env.protocol_fields); }
  catch { out.push('invalid protocol_fields'); }
  if (env.session_auth !== undefined && (!env.session_auth || typeof env.session_auth!=='object' || Object.keys(env.session_auth).length!==2 ||
      !['id','sig'].every(k=>Object.hasOwn(env.session_auth,k) && typeof env.session_auth[k]==='string') ||
      !/^[a-f0-9]{64}$/.test(env.session_auth.id) || !/^[A-Za-z0-9+/]{86}==$/.test(env.session_auth.sig))) out.push('invalid session signature');
  return out;
}

export function validate(env, opts) {
  const p = problems(env, opts);
  if (p.length) throw new BusError('invalid_envelope', p.join('; '), { problems: p });
  return env;
}

export const isValid = (env, opts) => problems(env, opts).length === 0;

const TICKET_RE = /^[A-Z][A-Z0-9]+-[0-9]+$/;
/**
 * The conversation a new message starts when the sender names none.
 * A one-word subject, or a subject that begins with a ticket key, gives that word: `PROJ-1 fix the test` is thread PROJ-1.
 * Any other subject gives all its words, so `timing probe` and `timing report` are two conversations, not one called `timing`.
 * A leading `Re:` is dropped, so a hand-written reply lands in the conversation it names.
 */
export function defaultThread(subject, { keyPattern } = {}) {
  const text = String(subject).trim().replace(/^(?:(?:re|fwd?)\s*:\s*)+/i, '');
  const words = text.split(/\s+/);
  let key = TICKET_RE;
  if (keyPattern) { try { key = new RegExp(keyPattern); } catch { /* keep the default */ } }
  if (words.length === 1 || key.test(words[0])) return THREAD_RE.test(words[0]) ? words[0] : 'general';
  const all = text.normalize('NFKD').toLowerCase().replace(/\p{M}/gu, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 64).replace(/-$/, '');
  return all || (THREAD_RE.test(words[0]) ? words[0] : 'general');
}

/** Build, default and validate an envelope. The result is frozen. */
export function createEnvelope(fields, { markers, now = () => new Date(), newId = () => crypto.randomUUID() } = {}) {
  const env = {
    id: fields.id ?? newId(),
    room: fields.room ?? null,
    thread: fields.thread ?? defaultThread(fields.subject ?? ''),
    from: fields.from,
    to: fields.to,
    marker: fields.marker,
    subject: fields.subject,
    body: fields.body ?? '',
    refs: [...(fields.refs ?? [])],
    reply_to: fields.reply_to ?? null,
    needs: fields.needs ?? 'none',
    ts: fields.ts ?? now().toISOString(),
    ttl: fields.ttl ?? null,
    via: [...(fields.via ?? [])],
  };
  for (const key of OPTIONAL_FIELDS) if (fields[key] !== undefined && !(key === 'v' && fields.v === null)) env[key] = fields[key];
  validate(env, { markers });
  for (const key of ['protocol','protocol_fields','session_auth']) if (env[key]) env[key] = Object.freeze({...env[key]});
  return freeze(env);
}

export function freeze(env) {
  Object.freeze(env.refs);
  Object.freeze(env.via);
  return Object.freeze(env);
}

/** Copy with changes, validated again. */
export function withChanges(env, changes, opts) {
  return createEnvelope({ ...env, ...changes }, opts);
}

export const bodyBytes = (env) => byteLength(env.body);

/**
 * Text form, readable in any product: the marker line, the body, then an optional footer.
 *   meta: true  -> `bus-meta: {json}` carries every field the first line does not (full round trip)
 *   meta: 'id'  -> `bus-id: <id>` only (what a record comment carries, so a repeat is findable)
 *   meta: false -> marker line and body only (what a person would type)
 */
export function toText(env, { meta = true } = {}) {
  const lines = [`${env.from}: ${env.marker} ${env.subject}`];
  if (env.body) lines.push(env.body);
  if (meta === 'id') lines.push('', `${ID_PREFIX}${env.id}`);
  else if (meta) {
    const { id, room, thread, to, refs, reply_to, needs, ts, ttl, via } = env;
    const extra = Object.fromEntries(OPTIONAL_FIELDS.filter(k => env[k] !== undefined).map(k => [k,env[k]]));
    lines.push('', META_PREFIX + JSON.stringify({ id, room, thread, to, refs, reply_to, needs, ts, ttl, via, ...(env.protocol ? {marker:env.marker} : {}), ...extra }));
  }
  return lines.join('\n');
}

/**
 * Parse the text form back to an envelope. Fields the text does not carry come from
 * `defaults` (a person's hand-written message has no id, so one is derived from the text:
 * the same text parsed twice dedupes).
 */
export function parseText(text, { markers = DEFAULT_MARKERS, defaults = {}, now = () => new Date() } = {}) {
  if (typeof text !== 'string') throw new BusError('invalid_text', 'text must be a string');
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const first = /^(\S+): (.+)$/.exec(lines[0] ?? '');
  if (!first) throw new BusError('invalid_text', 'first line must be "<sender>: <MARKER> <subject>"');
  const from = first[1];
  const rest = first[2];
  let meta = {};
  let end = lines.length;
  while (end > 1 && lines[end - 1].trim() === '') end--;
  const last = lines[end - 1] ?? '';
  if (end > 1 && last.startsWith(META_PREFIX)) {
    try {
      const parsed = JSON.parse(last.slice(META_PREFIX.length));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        meta = parsed;
        end--;
      }
    } catch {
      /* not meta after all: it stays in the body, where validation refuses it */
    }
  } else if (end > 1 && last.startsWith(ID_PREFIX)) {
    meta = { id: last.slice(ID_PREFIX.length).trim() };
    end--;
  }
  while (end > 1 && lines[end - 1].trim() === '') end--;
  const body = lines.slice(1, end).join('\n');
  // A versioned machine envelope carries its marker boundary explicitly,
  // including multi-word names defined in a signed deployment protocol.
  const stamped = meta.protocol !== undefined && typeof meta.marker==='string' && MARKER_RE.test(meta.marker);
  const allowed = stamped ? [...new Set([...markers,meta.marker])] : markers;
  const marker = stamped ? meta.marker : [...allowed].sort((a,b)=>b.length-a.length).find(m=>rest===m || rest.startsWith(m+' '));
  if (!marker || !rest.startsWith(marker+' ')) throw new BusError('invalid_text','first line does not start with a known marker');
  const subject = rest.slice(marker.length).trim();

  const id = meta.id ?? defaults.id ?? 'h-' + crypto.createHash('sha256').update(text).digest('hex').slice(0, 32);
  const to = meta.to ?? defaults.to;
  if (!to) throw new BusError('invalid_text', 'no recipient: the text has no bus-meta and no default `to` was given');
  return createEnvelope(
    {
      id, from, marker, subject, body, to,
      room: meta.room ?? defaults.room ?? null,
      thread: meta.thread ?? defaults.thread,
      refs: meta.refs ?? defaults.refs,
      reply_to: meta.reply_to ?? defaults.reply_to ?? null,
      needs: meta.needs ?? defaults.needs,
      ts: meta.ts ?? defaults.ts,
      ttl: meta.ttl ?? defaults.ttl ?? null,
      via: meta.via ?? defaults.via,
      v: typeof meta.v === 'string' ? meta.v : undefined,
      session_auth: meta.session_auth,
      protocol: meta.protocol,
      protocol_fields: meta.protocol_fields,
    },
    { markers:allowed, now },
  );
}
