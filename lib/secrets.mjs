// A conservative scan that refuses to send obvious secrets. It names the rule that matched,
// never the matched text, so a refusal does not leak what it caught. It is a safety net, not a
// guarantee: it finds common token shapes, not every secret.

export const RULES = Object.freeze([
  ['private-key', /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/],
  ['github-token', /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})/],
  ['slack-token', /\b(?:xox[abeprs]|xapp)-[A-Za-z0-9-]{10,}/],
  ['aws-access-key', /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/],
  ['google-api-key', /\bAIza[0-9A-Za-z_-]{35}\b/],
  ['llm-api-key', /\bsk-(?:ant-)?[A-Za-z0-9_-]{20,}/],
  ['jwt', /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/],
  ['bearer-token', /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/i],
  ['url-credentials', /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]{3,}@/i],
  ['cloud-account-key', /\b(?:AccountKey|SharedAccessKey)=[A-Za-z0-9+/=]{20,}/],
  ['credential-assignment', /\b(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|client[_-]?secret)\b["']?\s*[:=]\s*["']?(?![<${*])[^\s"']{8,}/i],
]);

/** Rule names that match `text` (empty list when clean). */
export function scan(text) {
  const hits = [];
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
