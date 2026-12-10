import { BusError } from './errors.mjs';
import {
  RULES,
  SECRET_FIELDS,
  redactDeep as baselineRedactDeep,
  scan as baselineScan,
  scrubText as baselineScrubText,
} from './secrets.mjs';

/**
 * Additive SecretScrubber (GoF Strategy).
 *
 * Always executes the immutable baseline rules and secret fields from `lib/secrets.mjs`
 * first so custom configurations can strictly tighten redaction and never weaken core safety.
 */

const RULE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const BASELINE_FIELD_SET = new Set(SECRET_FIELDS);

function validateRule(entry, index) {
  if (!Array.isArray(entry) || entry.length !== 2) {
    throw new BusError('bad_config', `extraRules[${index}] must be a [name, RegExp] tuple`);
  }
  const [name, pattern] = entry;
  if (typeof name !== 'string' || !RULE_NAME_RE.test(name)) {
    throw new BusError('bad_config', `extraRules[${index}] has an invalid rule name "${String(name)}"`);
  }
  if (!(pattern instanceof RegExp)) {
    throw new BusError('bad_config', `extraRules[${index}] ("${name}") pattern must be a RegExp`);
  }
  if (!pattern.source || pattern.source === '(?:)') {
    throw new BusError('bad_config', `extraRules[${index}] ("${name}") pattern must not be empty`);
  }
  const baseFlags = pattern.flags.replace(/[gy]/g, '');
  const testRe = new RegExp(pattern.source, baseFlags);
  if (testRe.test('')) {
    throw new BusError('bad_config', `extraRules[${index}] ("${name}") pattern must not match the empty string`);
  }
  const replaceRe = new RegExp(pattern.source, `${baseFlags}g`);
  return Object.freeze({ name, testRe, replaceRe });
}

function validateFields(extraFields) {
  if (!Array.isArray(extraFields)) {
    throw new BusError('bad_config', 'extraFields must be an array of field names');
  }
  const out = [];
  for (let i = 0; i < extraFields.length; i++) {
    const field = extraFields[i];
    if (typeof field !== 'string' || !field.trim()) {
      throw new BusError('bad_config', `extraFields[${i}] must be a non-empty string`);
    }
    if (!out.includes(field)) out.push(field);
  }
  return Object.freeze(out);
}

export class SecretScrubber {
  #extraRules;
  #extraFields;
  #extraFieldSet;
  #customRedactor;

  constructor({ extraRules = [], extraFields = [], customRedactor = null } = {}) {
    if (!Array.isArray(extraRules)) {
      throw new BusError('bad_config', 'extraRules must be an array of [name, RegExp] tuples');
    }
    if (customRedactor !== null && customRedactor !== undefined && typeof customRedactor !== 'function') {
      throw new BusError('bad_config', 'customRedactor must be a function or null');
    }
    this.#extraRules = Object.freeze(extraRules.map((entry, idx) => validateRule(entry, idx)));
    this.#extraFields = validateFields(extraFields);
    this.#extraFieldSet = new Set(this.#extraFields);
    this.#customRedactor = customRedactor ?? null;
  }

  /** Immutable baseline rule count plus configured extra rule count. */
  get ruleCount() {
    return RULES.length + this.#extraRules.length;
  }

  /** Names of additional custom rules configured on this scrubber. */
  get extraRuleNames() {
    return Object.freeze(this.#extraRules.map((r) => r.name));
  }

  /** Names of additional redacted object fields configured on this scrubber. */
  get extraFields() {
    return this.#extraFields;
  }

  /**
   * Return rule names that match `text` (empty array when clean).
   * Always runs immutable baseline `scan()` first, then additive custom rules.
   */
  scan(text) {
    const str = typeof text === 'string' ? text : String(text ?? '');
    const hits = baselineScan(str);
    for (const { name, testRe } of this.#extraRules) {
      if (testRe.test(str) && !hits.includes(name)) {
        hits.push(name);
      }
    }
    return hits;
  }

  /**
   * Scan a map of named fields (string or string[]); returns `[{ field, rule }]`.
   */
  scanFields(fields) {
    const out = [];
    if (!fields || typeof fields !== 'object') return out;
    for (const [field, value] of Object.entries(fields)) {
      const texts = Array.isArray(value) ? value : [value];
      for (const item of texts) {
        if (typeof item !== 'string') continue;
        for (const rule of this.scan(item)) {
          out.push({ field, rule });
        }
      }
    }
    return out;
  }

  /**
   * Scrub `text` with baseline registered secrets and rules first, then additive
   * custom rules and optional non-throwing `customRedactor(text)`. Never throws.
   */
  scrubText(text, extra = []) {
    let out = baselineScrubText(text, Array.isArray(extra) ? extra : []);
    for (const { name, replaceRe } of this.#extraRules) {
      replaceRe.lastIndex = 0;
      out = out.replace(replaceRe, `[redacted:${name}]`);
    }
    if (this.#customRedactor) {
      try {
        const next = this.#customRedactor(out);
        if (typeof next === 'string') out = next;
      } catch {
        // Never allow a custom redactor fault to fail scrubbing or expose baseline secrets.
      }
    }
    return out;
  }

  /**
   * Deeply copy `value` with all baseline and extra secret fields blanked and every
   * string scrubbed (cycle-safe).
   */
  redactDeep(value, seen = new WeakSet()) {
    if (!this.#extraRules.length && !this.#extraFields.length && !this.#customRedactor) {
      return baselineRedactDeep(value, seen);
    }
    if (typeof value === 'string') return this.scrubText(value);
    if (value && typeof value === 'object') {
      if (seen.has(value)) return '[circular]';
      seen.add(value);
      if (Array.isArray(value)) {
        return value.map((item) => this.redactDeep(item, seen));
      }
      return Object.fromEntries(
        Object.entries(value).map(([key, val]) => [
          key,
          BASELINE_FIELD_SET.has(key) || this.#extraFieldSet.has(key)
            ? '[redacted]'
            : this.redactDeep(val, seen),
        ]),
      );
    }
    return value;
  }
}

/** Factory helper returning a validated additive `SecretScrubber`. */
export function createScrubber({ extraRules = [], extraFields = [], customRedactor = null } = {}) {
  return new SecretScrubber({ extraRules, extraFields, customRedactor });
}
