// A conservative scan that refuses to send obvious secrets. It names the rule that matched,
// never the matched text, so a refusal does not leak what it caught. It is a safety net, not a
// guarantee: it finds common token shapes, not every secret.

export const RULES = Object.freeze([
  ['private-key', /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/],
  ['nats-nkey-seed', /-----BEGIN (?:USER|ACCOUNT|OPERATOR|SERVER|CLUSTER) NKEY SEED-----|\bS[AOUCNPX][A-Z2-7]{54}\b/],
  ['github-token', /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})/],
  ['slack-token', /\b(?:xox[abceprs]|xapp)-[A-Za-z0-9-]{10,}/],
  ['slack-webhook', /https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/_-]{12,}/],
  ['jira-token', /\bATATT3x[A-Za-z0-9_=-]{20,}\b/],
  ['aws-access-key', /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/],
  ['google-api-key', /\bAIza[0-9A-Za-z_-]{35}\b/],
  ['llm-api-key', /\bsk-(?:ant-)?[A-Za-z0-9_-]{20,}/],
  ['jwt', /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/],
  ['bearer-token', /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/i],
  ['basic-auth', /\bAuthorization\s*:\s*Basic\s+[A-Za-z0-9+/=]{8,}/i],
  ['url-credentials', /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]{3,}@/i],
  ['cloud-account-key', /\b(?:AccountKey|SharedAccessKey)=[A-Za-z0-9+/=]{20,}/],
  // A decrypted enrollment bundle or key material written out as JSON. Enrollment never sends these in the clear.
  ['enroll-bundle', /"(?:credentials|private_key|shared_secret|derived_key|session_key|plaintext)"\s*:/],
  ['credential-assignment', /\b(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|client[_-]?secret)\b["']?\s*[:=]\s*["']?(?![<${*])[^\s"']{8,}/i],
]);

// ---------- enrollment & runtime: keep what the process holds out of every output ----------

/** Field names that carry enrollment secrets. `redactDeep` blanks them wherever they appear. */
export const SECRET_FIELDS = Object.freeze([
  'credentials',
  'private_key',
  'privateKey',
  'privatePem',
  'shared_secret',
  'derived_key',
  'session_key',
  'plaintext',
  'bundle',
]);

const known = new Set();
const MIN_SECRET = 8;
const MAX_KNOWN = 2048;

function addKnown(v) {
  if (known.has(v)) {
    known.delete(v);
    known.add(v);
    return;
  }
  if (known.size >= MAX_KNOWN) {
    const oldest = known.values().next().value;
    if (oldest !== undefined) known.delete(oldest);
  }
  known.add(v);
}

/**
 * Remember a secret value this process holds (a credential, a private key, a derived key) so
 * `scrubText` and `scan` catch it. Buffers are remembered in the forms they are usually printed in.
 * Values shorter than 8 characters are ignored.
 */
export function registerSecret(value) {
  if (Buffer.isBuffer(value)) {
    for (const enc of ['hex', 'base64', 'base64url']) registerSecret(value.toString(enc));
    return;
  }
  if (typeof value !== 'string' || value.length < MIN_SECRET) return;
  addKnown(value);
  // a PEM body without its armour lines is as good as the key
  const body = value.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  if (body !== value && body.length >= MIN_SECRET) addKnown(body);
}

/** Remove a specific registered secret (e.g. an expired one-time socket URL). */
export function unregisterSecret(value) {
  if (typeof value !== 'string') return;
  known.delete(value);
}

/** Forget every registered secret (tests). */
export function forgetSecrets() {
  known.clear();
}

/** Rule names that match `text` (empty list when clean). Also checks process-registered secrets longest-first. */
export function scan(text) {
  const hits = [];
  if (known.size) {
    const ordered = [...known].sort((a, b) => b.length - a.length);
    if (ordered.some((v) => text.includes(v))) hits.push('registered-secret');
  }
  for (const [name, re] of RULES) if (re.test(text)) hits.push(name);
  return hits;
}

/** Scan several strings; returns [{field, rule}]. */
export function scanFields(fields) {
  const out = [];
  for (const [field, value] of Object.entries(fields)) {
    const texts = Array.isArray(value) ? value : [value];
    for (const t of texts) if (typeof t === 'string') for (const rule of scan(t)) out.push({ field, rule });
  }
  return out;
}

/** `text` with every registered secret (longest-first) and every scan-rule match replaced. Never throws. */
export function scrubText(text, extra = []) {
  let out = String(text);
  const secrets = [...known, ...extra.filter((x) => typeof x === 'string' && x.length >= MIN_SECRET)].sort((a, b) => b.length - a.length);
  for (const v of secrets) out = out.split(v).join('[redacted]');
  for (const [name, re] of RULES) {
    out = out.replace(new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`), `[redacted:${name}]`);
  }
  return out;
}

/** A copy of `value` with the secret fields blanked and every string scrubbed (cycle-safe). */
export function redactDeep(value, seen = new WeakSet()) {
  if (typeof value === 'string') return scrubText(value);
  if (value && typeof value === 'object') {
    if (seen.has(value)) return '[circular]';
    seen.add(value);
    if (Array.isArray(value)) return value.map((item) => redactDeep(item, seen));
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, SECRET_FIELDS.includes(k) ? '[redacted]' : redactDeep(v, seen)]),
    );
  }
  return value;
}
