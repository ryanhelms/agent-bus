#!/usr/bin/env node
// Self-contained rulebook sync script (zero dependencies, Node 18+).
// Usage: node .rules/sync.mjs [--check] [--force]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
// Zero-dependency strict YAML frontmatter parser and serializer for rulebook.

const VALID_MODES = ['always', 'glob', 'on-demand', 'manual'];
const VALID_HARNESSES = ['claude', 'codex', 'antigravity'];
const ALLOWED_RULE_KEYS = new Set([
  'id',
  'description',
  'mode',
  'paths',
  'harnesses',
  'priority',
  'overrides',
  'locked',
]);

function stripInlineComment(raw) {
  let quote = null;
  let escaped = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (quote) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === '\\' && quote === '"') {
        escaped = true;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '#' && (i === 0 || /\s/.test(raw[i - 1]))) {
      return raw.slice(0, i).trimEnd();
    }
  }
  return raw.trimEnd();
}

function parseScalar(raw, lineNo, errors) {
  const value = stripInlineComment(raw).trim();
  if (value === '') return '';

  if (value.startsWith('"')) {
    if (!value.endsWith('"') || value.length < 2) {
      errors.push(`Line ${lineNo}: unclosed double-quoted string`);
      return value.slice(1);
    }
    try {
      return JSON.parse(value);
    } catch {
      errors.push(`Line ${lineNo}: invalid escape sequence in double-quoted string`);
      return value.slice(1, -1);
    }
  }

  if (value.startsWith("'")) {
    if (!value.endsWith("'") || value.length < 2) {
      errors.push(`Line ${lineNo}: unclosed single-quoted string`);
      return value.slice(1);
    }
    return value.slice(1, -1).replaceAll("''", "'");
  }

  if (value.startsWith('[') && value.endsWith(']')) {
    return parseInlineArray(value.slice(1, -1), lineNo, errors);
  }
  if (value.startsWith('[') || value.startsWith('{')) {
    errors.push(`Line ${lineNo}: unclosed or unsupported inline YAML collection`);
    return value;
  }

  if (value === 'true') return true;
  if (value === 'false') return false;
  if (value === 'null' || value === '~') return null;
  if (/^-?\d+$/.test(value)) return Number.parseInt(value, 10);

  if (value.startsWith('*')) {
    errors.push(`Line ${lineNo}: unquoted value starting with '*' is invalid YAML (quote it, e.g. "${value}")`);
  }

  return value;
}

function parseInlineArray(inner, lineNo, errors) {
  const trimmed = inner.trim();
  if (!trimmed) return [];
  const items = [];
  let current = '';
  let quote = null;
  let escaped = false;
  let braceDepth = 0;

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (quote) {
      current += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\' && quote === '"') {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '{') {
      braceDepth += 1;
      current += ch;
      continue;
    }
    if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
      current += ch;
      continue;
    }
    if (ch === ',' && braceDepth === 0) {
      items.push(parseScalar(current, lineNo, errors));
      current = '';
      continue;
    }
    current += ch;
  }
  if (quote) {
    errors.push(`Line ${lineNo}: unclosed quote inside inline array`);
  }
  if (current.trim() !== '') {
    items.push(parseScalar(current, lineNo, errors));
  }
  return items;
}

/**
 * Parse optional YAML frontmatter from a Markdown document.
 * Handles UTF-8 BOM and CRLF line endings cleanly.
 */
function parseFrontmatter(input) {
  const hadBom = input.startsWith('\uFEFF');
  const normalized = (hadBom ? input.slice(1) : input).replace(/\r\n/g, '\n');
  const errors = [];

  if (!normalized.startsWith('---\n') && normalized !== '---') {
    return {
      hasFrontmatter: false,
      hadBom,
      data: {},
      body: normalized,
      rawFrontmatter: '',
      errors,
    };
  }

  const lines = normalized.split('\n');
  let endIndex = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i].trim() === '---') {
      endIndex = i;
      break;
    }
  }

  if (endIndex === -1) {
    errors.push('Unclosed YAML frontmatter block (missing closing "---")');
    return {
      hasFrontmatter: true,
      hadBom,
      data: {},
      body: normalized,
      rawFrontmatter: '',
      errors,
    };
  }

  const fmLines = lines.slice(1, endIndex);
  const body = lines.slice(endIndex + 1).join('\n').replace(/^\n/, '');
  const data = {};
  let activeListKey = null;

  for (let i = 0; i < fmLines.length; i += 1) {
    const lineNo = i + 2;
    const rawLine = fmLines[i];
    const trimmed = rawLine.trim();

    if (!trimmed || trimmed.startsWith('#')) continue;

    // Block list item under an active key
    const listMatch = rawLine.match(/^\s+-\s+(.*)$/) || (activeListKey && rawLine.match(/^-\s+(.*)$/));
    if (listMatch) {
      if (!activeListKey) {
        errors.push(`Line ${lineNo}: list item without parent key`);
        continue;
      }
      if (!Array.isArray(data[activeListKey])) data[activeListKey] = [];
      data[activeListKey].push(parseScalar(listMatch[1], lineNo, errors));
      continue;
    }

    activeListKey = null;
    const kvMatch = rawLine.match(/^([A-Za-z_][A-Za-z0-9_-]*)\s*:(.*)$/);
    if (!kvMatch) {
      errors.push(`Line ${lineNo}: unrecognized YAML line "${trimmed}"`);
      continue;
    }

    const key = kvMatch[1];
    const rest = kvMatch[2];
    const restNoComment = stripInlineComment(rest).trim();

    // Multiline block scalar (> or |)
    if (restNoComment === '>' || restNoComment === '|') {
      const folded = restNoComment === '>';
      const blockLines = [];
      let baseIndent = null;
      while (i + 1 < fmLines.length) {
        const nextLine = fmLines[i + 1];
        if (nextLine.trim() === '') {
          blockLines.push('');
          i += 1;
          continue;
        }
        const indentMatch = nextLine.match(/^(\s+)/);
        if (!indentMatch) break;
        if (baseIndent === null) baseIndent = indentMatch[1].length;
        if (indentMatch[1].length < baseIndent) break;
        blockLines.push(nextLine.slice(baseIndent));
        i += 1;
      }
      data[key] = folded
        ? blockLines.join(' ').replace(/\s+/g, ' ').trim()
        : blockLines.join('\n').trimEnd();
      continue;
    }

    if (restNoComment === '') {
      data[key] = [];
      activeListKey = key;
      continue;
    }

    data[key] = parseScalar(rest, lineNo, errors);
  }

  return {
    hasFrontmatter: true,
    hadBom,
    data,
    body,
    rawFrontmatter: fmLines.join('\n'),
    errors,
  };
}

/**
 * Safely quote a YAML string scalar.
 * When `alwaysQuote` is true, always outputs a double-quoted JSON-escaped string.
 */
function quoteYamlString(value, { alwaysQuote = false } = {}) {
  const str = String(value ?? '');
  const needsQuote =
    alwaysQuote ||
    str === '' ||
    /^\s|\s$/.test(str) ||
    /^[*&!|>%@`#?-]/.test(str) ||
    /[:{}[\],#"'\\\n\r\t]/.test(str) ||
    /^(true|false|null|yes|no|on|off|~|-?\d+(\.\d+)?)$/i.test(str);
  return needsQuote ? JSON.stringify(str) : str;
}

/**
 * Serialize a frontmatter object deterministically to a `--- ... ---` block.
 */
function serializeFrontmatter(data, { keyOrder = [], alwaysQuoteKeys = new Set() } = {}) {
  const keys = [
    ...keyOrder.filter((k) => Object.prototype.hasOwnProperty.call(data, k) && data[k] !== undefined),
    ...Object.keys(data).filter((k) => !keyOrder.includes(k) && data[k] !== undefined),
  ];

  const lines = ['---'];
  for (const key of keys) {
    const val = data[key];
    if (val === undefined || val === null) continue;
    const forceQuote = alwaysQuoteKeys.has(key);

    if (Array.isArray(val)) {
      if (val.length === 0) continue;
      lines.push(`${key}:`);
      for (const item of val) {
        lines.push(`  - ${quoteYamlString(item, { alwaysQuote: forceQuote })}`);
      }
    } else if (typeof val === 'boolean' || typeof val === 'number') {
      lines.push(`${key}: ${val}`);
    } else {
      lines.push(`${key}: ${quoteYamlString(val, { alwaysQuote: forceQuote })}`);
    }
  }
  lines.push('---');
  return `${lines.join('\n')}\n`;
}

/**
 * Validate a parsed canonical rule's frontmatter object.
 */
function validateRuleFrontmatter(data, relPath = '<rule>') {
  const errors = [];
  const warnings = [];

  for (const key of Object.keys(data)) {
    if (!ALLOWED_RULE_KEYS.has(key)) {
      errors.push(`${relPath}: unknown frontmatter key "${key}" (allowed: ${[...ALLOWED_RULE_KEYS].join(', ')})`);
    }
  }

  if (!data.mode || typeof data.mode !== 'string') {
    errors.push(`${relPath}: missing required frontmatter key "mode" (one of: ${VALID_MODES.join(', ')})`);
  } else if (!VALID_MODES.includes(data.mode)) {
    errors.push(`${relPath}: invalid mode "${data.mode}" (must be one of: ${VALID_MODES.join(', ')})`);
  }

  if (data.id !== undefined) {
    if (typeof data.id !== 'string' || !/^[a-z0-9][a-z0-9._-]*$/.test(data.id)) {
      errors.push(`${relPath}: "id" must be lowercase alphanumeric/hyphen/underscore/dot`);
    }
  }

  if (data.description !== undefined && typeof data.description !== 'string') {
    errors.push(`${relPath}: "description" must be a string`);
  }

  if ((data.mode === 'on-demand' || data.mode === 'manual') && !String(data.description ?? '').trim()) {
    errors.push(`${relPath}: mode "${data.mode}" requires a non-empty "description"`);
  } else if (data.mode === 'glob' && !String(data.description ?? '').trim()) {
    warnings.push(`${relPath}: "description" is recommended for mode "glob" (used in Codex index and Antigravity fallback pointers)`);
  }

  if (data.mode === 'glob') {
    if (!Array.isArray(data.paths) || data.paths.length === 0) {
      errors.push(`${relPath}: mode "glob" requires a non-empty "paths" list`);
    } else {
      for (const p of data.paths) {
        if (typeof p !== 'string' || !p.trim()) {
          errors.push(`${relPath}: every entry in "paths" must be a non-empty string`);
        }
      }
    }
  } else if (data.paths !== undefined && Array.isArray(data.paths) && data.paths.length > 0) {
    warnings.push(`${relPath}: "paths" is ignored when mode is "${data.mode}" (change mode to "glob" or remove "paths")`);
  }

  if (data.harnesses !== undefined) {
    if (!Array.isArray(data.harnesses) || data.harnesses.length === 0) {
      errors.push(`${relPath}: "harnesses" must be a non-empty list of: ${VALID_HARNESSES.join(', ')}`);
    } else {
      for (const h of data.harnesses) {
        if (!VALID_HARNESSES.includes(h)) {
          errors.push(`${relPath}: unsupported harness "${h}" (allowed: ${VALID_HARNESSES.join(', ')})`);
        }
      }
    }
  }

  if (data.priority !== undefined) {
    if (typeof data.priority !== 'number' || !Number.isInteger(data.priority)) {
      errors.push(`${relPath}: "priority" must be an integer`);
    }
  }

  if (data.overrides !== undefined) {
    if (typeof data.overrides !== 'string' || !data.overrides.trim()) {
      errors.push(`${relPath}: "overrides" must be a non-empty relative path to a hub rule`);
    } else if (data.overrides.split(/[\\/]/).includes('..')) {
      errors.push(`${relPath}: "overrides" path cannot contain ".." traversal segments`);
    }
  }

  if (data.locked !== undefined && typeof data.locked !== 'boolean') {
    errors.push(`${relPath}: "locked" must be a boolean (true or false)`);
  }

  return { errors, warnings };
}


// Glob validation, brace expansion (respecting Claude Code's DoS budget),
// and Antigravity glob normalization (`**/` prefixing, no braces, comma-string).

const CLAUDE_BRACE_MAX_PATTERNS = 1000;
const CLAUDE_BRACE_MAX_BYTES = 4 * 1024 * 1024;

/**
 * Find the first top-level `{a,b}` brace group in a pattern, respecting backslash escapes.
 * Returns null if no unescaped comma-containing brace group exists.
 */
function findBraceGroup(pattern) {
  let depth = 0;
  let start = -1;
  let hasTopComma = false;

  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === '{') {
      if (depth === 0) {
        start = i;
        hasTopComma = false;
      }
      depth += 1;
    } else if (ch === '}') {
      if (depth > 0) {
        depth -= 1;
        if (depth === 0 && start >= 0) {
          if (hasTopComma) {
            return { start, end: i };
          }
          start = -1;
        }
      }
    } else if (ch === ',' && depth === 1) {
      hasTopComma = true;
    }
  }
  return null;
}

function splitTopLevelCommas(content) {
  const parts = [];
  let current = '';
  let depth = 0;
  for (let i = 0; i < content.length; i += 1) {
    const ch = content[i];
    if (ch === '\\') {
      current += ch + (content[i + 1] ?? '');
      i += 1;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') depth = Math.max(0, depth - 1);
    if (ch === ',' && depth === 0) {
      parts.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  parts.push(current);
  return parts;
}

/**
 * Validate glob syntax for cross-harness hazards (unclosed `[` brackets, unclosed `{` braces, empty patterns).
 */
function validateGlobSyntax(pattern) {
  const errors = [];
  const warnings = [];

  if (typeof pattern !== 'string' || !pattern.trim()) {
    errors.push('Glob pattern must be a non-empty string');
    return { errors, warnings };
  }

  let inBracket = false;
  let braceDepth = 0;
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (inBracket) {
      if (ch === ']') inBracket = false;
      continue;
    }
    if (ch === '[') {
      inBracket = true;
    } else if (ch === '{') {
      braceDepth += 1;
    } else if (ch === '}') {
      braceDepth -= 1;
      if (braceDepth < 0) {
        errors.push(`Unmatched '}' in glob "${pattern}"`);
        braceDepth = 0;
      }
    }
  }

  if (inBracket) {
    errors.push(
      `Unclosed '[' bracket class in glob "${pattern}" (Claude Code matches nothing for invalid brackets; escape literal '[' as '\\[')`,
    );
  }
  if (braceDepth > 0) {
    errors.push(`Unclosed '{' brace group in glob "${pattern}"`);
  }
  if (pattern.startsWith('./')) {
    warnings.push(`Glob "${pattern}" has a leading "./" — omit "./" for cleaner cross-harness matching`);
  }
  if (pattern.includes('\\') && !/\\[[{}*?[\]\\]/.test(pattern)) {
    warnings.push(`Glob "${pattern}" contains backslashes — use forward slashes "/" across platforms`);
  }

  return { errors, warnings };
}

/**
 * Expand `{a,b}` brace groups in a single pattern with strict pattern/byte limits.
 */
function expandBraces(
  pattern,
  { maxPatterns = CLAUDE_BRACE_MAX_PATTERNS, maxBytes = CLAUDE_BRACE_MAX_BYTES } = {},
) {
  const initialGroup = findBraceGroup(pattern);
  if (!initialGroup) {
    return {
      patterns: [pattern],
      hasBraces: false,
      expandedCount: 1,
      totalBytes: Buffer.byteLength(pattern, 'utf8'),
      exceededBudget: false,
    };
  }

  const queue = [pattern];
  const expanded = [];
  let totalBytes = 0;
  let exceededBudget = false;

  while (queue.length > 0) {
    const current = queue.shift();
    const group = findBraceGroup(current);
    if (!group) {
      expanded.push(current);
      totalBytes += Buffer.byteLength(current, 'utf8');
      if (expanded.length > maxPatterns || totalBytes > maxBytes) {
        exceededBudget = true;
        break;
      }
      continue;
    }

    const prefix = current.slice(0, group.start);
    const suffix = current.slice(group.end + 1);
    const options = splitTopLevelCommas(current.slice(group.start + 1, group.end));
    if (expanded.length + queue.length + options.length > maxPatterns) {
      exceededBudget = true;
      break;
    }
    for (const opt of options) {
      queue.push(`${prefix}${opt}${suffix}`);
    }
  }

  if (exceededBudget) {
    return {
      patterns: [pattern],
      hasBraces: true,
      expandedCount: maxPatterns + 1,
      totalBytes,
      exceededBudget: true,
    };
  }

  return {
    patterns: expanded,
    hasBraces: true,
    expandedCount: expanded.length,
    totalBytes,
    exceededBudget: false,
  };
}

/**
 * Analyze a full `paths` array against Claude Code's combined brace-expansion budget
 * (1,000 expanded patterns and 4 MiB shared across all brace-containing patterns in one rule).
 */
function analyzeClaudePaths(paths) {
  const errors = [];
  const warnings = [];
  let braceExpandedPatterns = 0;
  let braceExpandedBytes = 0;
  let exceededBudget = false;

  for (const raw of paths) {
    const syntax = validateGlobSyntax(raw);
    errors.push(...syntax.errors);
    warnings.push(...syntax.warnings);
    if (syntax.errors.length > 0) continue;

    const exp = expandBraces(raw);
    if (!exp.hasBraces) continue;
    if (exp.exceededBudget) {
      exceededBudget = true;
      errors.push(
        `Glob "${raw}" exceeds Claude Code's brace expansion budget (${CLAUDE_BRACE_MAX_PATTERNS} patterns / 4 MiB); Claude leaves over-budget braces unexpanded so they match nothing`,
      );
      continue;
    }
    braceExpandedPatterns += exp.expandedCount;
    braceExpandedBytes += exp.totalBytes;
  }

  if (!exceededBudget && (braceExpandedPatterns > CLAUDE_BRACE_MAX_PATTERNS || braceExpandedBytes > CLAUDE_BRACE_MAX_BYTES)) {
    exceededBudget = true;
    errors.push(
      `Combined brace expansions across rule paths (${braceExpandedPatterns} patterns, ${braceExpandedBytes} bytes) exceed Claude Code's shared budget (${CLAUDE_BRACE_MAX_PATTERNS} patterns / 4 MiB)`,
    );
  }

  return {
    errors,
    warnings,
    braceExpandedPatterns,
    braceExpandedBytes,
    exceededBudget,
  };
}

// Normalize a single non-brace pattern for Antigravity's `globs:` string:
// - Antigravity matches against absolute paths and bare file names.
// - Strip leading `./`
// - Strip leading `/` (root-anchored Claude syntax; warn that Antigravity matches against absolute paths)
// - Prefix workspace-relative directory paths (containing `/`) with `**/` unless already starting with `**/`.
// - Keep bare filename globs like `*.ts` or `Makefile` untouched.
function normalizeSingleAntigravityGlob(pattern) {
  const warnings = [];
  let p = pattern.trim();
  if (p.startsWith('./')) p = p.slice(2);
  if (p.startsWith('/')) {
    warnings.push(
      `Root-anchored Claude glob "${pattern}" normalized to "**/${p.slice(1)}" for Antigravity (Antigravity matches globs against absolute paths and filenames, not repo-root anchors)`,
    );
    p = `**/${p.slice(1)}`;
  } else if (p.includes('/') && !p.startsWith('**/')) {
    p = `**/${p}`;
  }
  return { pattern: p, warnings };
}

// Convert canonical `paths` array into Antigravity's required comma-separated `globs` string:
// - Expands `{a,b}` braces into separate patterns
// - Prefixes workspace-relative directory paths with `**/`
// - Deduplicates patterns preserving order
function toAntigravityGlobs(paths) {
  const result = [];
  const seen = new Set();
  const warnings = [];
  const errors = [];

  for (const raw of paths) {
    const exp = expandBraces(raw);
    if (exp.exceededBudget) {
      errors.push(`Cannot expand braces in "${raw}" for Antigravity globs (exceeded expansion limit)`);
      continue;
    }
    for (const expanded of exp.patterns) {
      const normalized = normalizeSingleAntigravityGlob(expanded);
      warnings.push(...normalized.warnings);
      if (!seen.has(normalized.pattern)) {
        seen.add(normalized.pattern);
        result.push(normalized.pattern);
      }
    }
  }

  return {
    globsString: result.join(', '),
    patterns: result,
    warnings,
    errors,
  };
}

// Parse a comma-separated Antigravity/Cursor glob string into a canonical paths array,
// stripping redundant leading `**/` on multi-segment workspace paths when migrating.
function fromCommaGlobs(rawGlobs, { stripLeadingGlobstar = false } = {}) {
  const list = Array.isArray(rawGlobs)
    ? rawGlobs.flatMap((item) => splitTopLevelCommas(String(item)))
    : splitTopLevelCommas(String(rawGlobs ?? ''));

  const out = [];
  const seen = new Set();
  for (const entry of list) {
    let p = entry.trim();
    if (!p) continue;
    if (stripLeadingGlobstar && p.startsWith('**/') && p.slice(3).includes('/')) {
      p = p.slice(3);
    }
    if (!seen.has(p)) {
      seen.add(p);
      out.push(p);
    }
  }
  return out;
}


// Repository & global config (v3), canonical rule discovery, v2->v3 config migration, and safe path utilities.





const RULES_DIR_NAME = '.rules';
const CONFIG_FILE_NAME = 'config.json';
const LOCAL_CONFIG_FILE_NAME = 'local.json';
const MANIFEST_FILE_NAME = '.manifest.json';
const HUB_LOCK_FILE_NAME = 'hub-lock.json';
const HUB_SUBDIR_NAME = 'hub';
const CONFIG_VERSION = 3;
const HUB_LOCK_VERSION = 2;

const PLUGIN_VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version || '0.3.0';
  } catch {
    return '0.3.0';
  }
})();

const DEFAULT_BUDGETS = Object.freeze({
  agentsMdMaxBytes: 24000,
  codexCombinedMaxBytes: 32768,
  claudeRecommendedLines: 200,
  antigravityRuleMaxBytes: 24000,
  antigravityAlwaysMaxTokens: 20000,
});

const DEFAULT_CONFIG = Object.freeze({
  version: CONFIG_VERSION,
  initialized: true,
  scope: 'project',
  harnesses: ['claude', 'codex', 'antigravity'],
  agentsMdMode: 'generated', // 'generated' | 'managed-section'
  claudeOnDemand: 'skill', // 'skill' | 'index-only'
  claudeManual: 'skill', // 'skill' | 'index-only'
  codexIndex: true,
  budgets: DEFAULT_BUDGETS,
  hubs: [],
});

const DEFAULT_GLOBAL_CONFIG = Object.freeze({
  version: CONFIG_VERSION,
  initialized: false,
  defaultHarnesses: ['claude', 'codex', 'antigravity'],
  global: {
    installed: false,
    harnesses: ['claude', 'codex', 'antigravity'],
    rootFileMode: 'managed-section', // 'managed-section' | 'generated'
    claudeOnDemand: 'skill',
    claudeManual: 'skill',
    codexIndex: true,
    budgets: DEFAULT_BUDGETS,
    hubs: [],
  },
  hubs: {},
  defaultHub: null,
});

function toPosix(filePath) {
  return filePath.split(path.sep).join('/');
}

function isHubRuleRelPath(relPath) {
  return toPosix(relPath).startsWith(`${HUB_SUBDIR_NAME}/`);
}

function extractHubNameFromRelPath(relPath) {
  const posix = toPosix(relPath);
  if (!posix.startsWith(`${HUB_SUBDIR_NAME}/`)) return null;
  const rest = posix.slice(HUB_SUBDIR_NAME.length + 1);
  const slash = rest.indexOf('/');
  return slash === -1 ? null : rest.slice(0, slash);
}

// Normalize an `overrides:` frontmatter target from either project form ("hub/<hub>/<rel>" or ".rules/hub/<hub>/<rel>")
// or child-hub form ("<hub>/<rel>") into canonical materialized relPath ("hub/<hub>/<rel>").
function normalizeOverrideTarget(rawTarget) {
  if (typeof rawTarget !== 'string' || !rawTarget.trim()) return null;
  let cleaned = toPosix(rawTarget.trim()).replace(/^\/+/, '');
  if (cleaned.startsWith(`${RULES_DIR_NAME}/`)) {
    cleaned = cleaned.slice(RULES_DIR_NAME.length + 1);
  }
  if (!cleaned.startsWith(`${HUB_SUBDIR_NAME}/`)) {
    // Child-hub shorthand: "<hubName>/<relPath>" (optional "rules/" after hubName stripped)
    const slash = cleaned.indexOf('/');
    if (slash > 0) {
      const hubPart = cleaned.slice(0, slash);
      const rest = cleaned.slice(slash + 1).replace(/^rules\//, '');
      cleaned = `${HUB_SUBDIR_NAME}/${hubPart}/${rest}`;
    } else {
      cleaned = `${HUB_SUBDIR_NAME}/${cleaned}`;
    }
  } else {
    // Strip accidental "rules/" after hub/<name>/
    const afterHub = cleaned.slice(HUB_SUBDIR_NAME.length + 1);
    const slash = afterHub.indexOf('/');
    if (slash > 0) {
      const hubPart = afterHub.slice(0, slash);
      const rest = afterHub.slice(slash + 1).replace(/^rules\//, '');
      cleaned = `${HUB_SUBDIR_NAME}/${hubPart}/${rest}`;
    }
  }
  if (!cleaned.endsWith('.md')) cleaned += '.md';
  return cleaned;
}

// Resolve a relative path safely inside a base root (prevents path traversal).
function resolveInside(baseDir, relPath) {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(resolvedBase, relPath);
  if (resolvedTarget !== resolvedBase && !resolvedTarget.startsWith(resolvedBase + path.sep)) {
    throw new Error(`Path "${relPath}" escapes root "${resolvedBase}"`);
  }
  return resolvedTarget;
}

// Find the repository root from a starting directory (nearest ancestor with `.rules` or `.git`, else startDir).
function resolveRepoRoot(startDir = process.cwd()) {
  const absStart = path.resolve(startDir);
  let cur = absStart;
  for (;;) {
    if (fs.existsSync(path.join(cur, RULES_DIR_NAME, CONFIG_FILE_NAME))) return cur;
    if (fs.existsSync(path.join(cur, '.git'))) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) return absStart;
    cur = parent;
  }
}

function rulesDir(repoRoot) {
  return path.join(path.resolve(repoRoot), RULES_DIR_NAME);
}

function configPath(repoRoot) {
  return path.join(rulesDir(repoRoot), CONFIG_FILE_NAME);
}

function localConfigPath(repoRoot) {
  return path.join(rulesDir(repoRoot), LOCAL_CONFIG_FILE_NAME);
}

function manifestPath(repoRoot) {
  return path.join(rulesDir(repoRoot), MANIFEST_FILE_NAME);
}

function hubLockPath(repoRoot) {
  return path.join(rulesDir(repoRoot), HUB_LOCK_FILE_NAME);
}

function isInitialized(repoRoot) {
  return fs.existsSync(configPath(repoRoot));
}

// Global home & harness directories (respecting env overrides for portability & isolated tests).
function resolveGlobalHome(env = process.env) {
  if (env.RULEBOOK_HOME) return path.resolve(env.RULEBOOK_HOME);
  if (env.XDG_CONFIG_HOME) return path.join(path.resolve(env.XDG_CONFIG_HOME), 'rulebook');
  return path.join(os.homedir(), '.config', 'rulebook');
}

function globalConfigPath(env = process.env) {
  return path.join(resolveGlobalHome(env), CONFIG_FILE_NAME);
}

function globalRulesDir(env = process.env) {
  return path.join(resolveGlobalHome(env), 'rules');
}

function globalManifestPath(env = process.env) {
  return path.join(resolveGlobalHome(env), MANIFEST_FILE_NAME);
}

function globalHubLockPath(env = process.env) {
  return path.join(resolveGlobalHome(env), HUB_LOCK_FILE_NAME);
}

function globalCacheDir(env = process.env) {
  return path.join(resolveGlobalHome(env), 'cache');
}

function resolveHarnessHomes(env = process.env) {
  const home = os.homedir();
  return {
    claude: env.CLAUDE_CONFIG_DIR ? path.resolve(env.CLAUDE_CONFIG_DIR) : path.join(home, '.claude'),
    codex: env.CODEX_HOME ? path.resolve(env.CODEX_HOME) : path.join(home, '.codex'),
    antigravity: env.GEMINI_CONFIG_DIR
      ? path.resolve(env.GEMINI_CONFIG_DIR)
      : path.join(home, '.gemini', 'config'),
  };
}

function normalizeHubSubscription(raw) {
  if (!raw || typeof raw !== 'object') return undefined;
  const sub = {
    enabled: raw.enabled !== false,
  };
  if (raw.name) sub.name = String(raw.name);
  if (raw.remote) sub.remote = String(raw.remote);
  if (raw.path) sub.path = String(raw.path);
  if (raw.ref) sub.ref = String(raw.ref);
  sub.packs = Array.isArray(raw.packs) ? [...new Set(raw.packs.map(String))] : [];
  sub.include = Array.isArray(raw.include)
    ? [...new Set(raw.include.map((p) => toPosix(String(p)).replace(/^rules\//, '')))]
    : [];
  sub.exclude = Array.isArray(raw.exclude)
    ? [...new Set(raw.exclude.map((p) => toPosix(String(p)).replace(/^rules\//, '')))]
    : [];
  return sub;
}

function normalizeHubSubscriptions(rawHubs) {
  if (!Array.isArray(rawHubs)) return [];
  return rawHubs
    .map((entry) => normalizeHubSubscription(entry))
    .filter(Boolean);
}

function normalizeConfig(raw = {}) {
  const cleanRaw = { ...raw };
  delete cleanRaw.hub; // v3 uses hubs[] only; legacy raw.hub is checked during validation
  const merged = {
    ...DEFAULT_CONFIG,
    ...cleanRaw,
    version: raw.version ?? CONFIG_VERSION,
    initialized: raw.initialized !== false,
    scope: raw.scope || 'project',
    budgets: {
      ...DEFAULT_BUDGETS,
      ...(raw.budgets && typeof raw.budgets === 'object' ? raw.budgets : {}),
    },
    hubs: normalizeHubSubscriptions(raw.hubs),
  };
  return merged;
}

function validateConfig(cfg, raw = null) {
  const errors = [];
  if (!cfg || typeof cfg !== 'object') {
    return ['Config must be a JSON object'];
  }
  const source = raw && typeof raw === 'object' ? raw : cfg;

  if (cfg.version !== CONFIG_VERSION) {
    errors.push(
      `Unsupported config version "${cfg.version}" (rulebook v3 requires version ${CONFIG_VERSION} with "hubs: [...]"). Run "rulebook config migrate --apply" (or MCP tool rules_migrate_config).`,
    );
  }
  if (source.hub !== undefined) {
    errors.push(
      'Legacy singular "hub" field is not supported in config v3 (replaced by ordered "hubs: [...]"). Run "rulebook config migrate --apply" (or MCP tool rules_migrate_config).',
    );
  }
  if (!Array.isArray(cfg.harnesses) || cfg.harnesses.length === 0) {
    errors.push(`"harnesses" must be a non-empty array of: ${VALID_HARNESSES.join(', ')}`);
  } else {
    for (const h of cfg.harnesses) {
      if (!VALID_HARNESSES.includes(h)) {
        errors.push(`Unsupported harness "${h}" in config.json`);
      }
    }
  }
  if (!['generated', 'managed-section'].includes(cfg.agentsMdMode)) {
    errors.push(`Invalid agentsMdMode "${cfg.agentsMdMode}" (expected "generated" or "managed-section")`);
  }
  if (!['skill', 'index-only'].includes(cfg.claudeOnDemand)) {
    errors.push(`Invalid claudeOnDemand "${cfg.claudeOnDemand}" (expected "skill" or "index-only")`);
  }
  if (!['skill', 'index-only'].includes(cfg.claudeManual)) {
    errors.push(`Invalid claudeManual "${cfg.claudeManual}" (expected "skill" or "index-only")`);
  }
  if (typeof cfg.codexIndex !== 'boolean') {
    errors.push('"codexIndex" must be a boolean');
  }
  if (source.hubs !== undefined && !Array.isArray(source.hubs)) {
    errors.push('"hubs" must be an array of hub subscription objects');
  } else if (Array.isArray(cfg.hubs)) {
    const seenNames = new Set();
    for (let i = 0; i < cfg.hubs.length; i += 1) {
      const sub = cfg.hubs[i];
      if (!sub || typeof sub !== 'object') {
        errors.push(`"hubs[${i}]" must be an object`);
        continue;
      }
      if (sub.enabled !== false && !sub.name && !sub.path && !sub.remote) {
        errors.push(`"hubs[${i}]" requires at least one of "name", "path", or "remote"`);
      }
      if (sub.name) {
        if (seenNames.has(sub.name)) {
          errors.push(`Duplicate hub subscription "${sub.name}" in "hubs[]"`);
        }
        seenNames.add(sub.name);
      }
    }
  }
  return errors;
}

function loadConfig(repoRoot) {
  const file = configPath(repoRoot);
  if (!fs.existsSync(file)) {
    return { exists: false, config: normalizeConfig({ initialized: false }), raw: null, needsMigration: false, errors: [] };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const config = normalizeConfig(parsed);
    const errors = validateConfig(config, parsed);
    const needsMigration = parsed.version !== CONFIG_VERSION || parsed.hub !== undefined;
    return { exists: true, config, raw: parsed, needsMigration, errors };
  } catch (err) {
    return {
      exists: true,
      config: normalizeConfig({ initialized: false }),
      raw: null,
      needsMigration: false,
      errors: [`Failed to parse ${RULES_DIR_NAME}/${CONFIG_FILE_NAME}: ${err.message}`],
    };
  }
}

function saveProjectConfig(repoRoot, cfg) {
  const file = configPath(repoRoot);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const normalized = normalizeConfig({ ...cfg, version: CONFIG_VERSION });
  fs.writeFileSync(file, `${JSON.stringify(normalized, null, 2)}\n`, 'utf8');
}

function ensureRulesGitignore(repoRoot) {
  const giFile = path.join(rulesDir(repoRoot), '.gitignore');
  if (!fs.existsSync(giFile)) {
    fs.mkdirSync(path.dirname(giFile), { recursive: true });
    fs.writeFileSync(giFile, `${LOCAL_CONFIG_FILE_NAME}\n`, 'utf8');
    return true;
  }
  const existing = fs.readFileSync(giFile, 'utf8');
  const lines = existing.split(/\r?\n/).map((l) => l.trim());
  if (!lines.includes(LOCAL_CONFIG_FILE_NAME)) {
    const next = `${existing.trimEnd()}\n${LOCAL_CONFIG_FILE_NAME}\n`;
    fs.writeFileSync(giFile, next, 'utf8');
    return true;
  }
  return false;
}

function loadProjectLocalConfig(repoRoot) {
  const file = localConfigPath(repoRoot);
  if (!fs.existsSync(file)) return { exists: false, data: { hubLocalPaths: {} } };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const raw = parsed && typeof parsed === 'object' ? parsed : {};
    const hubLocalPaths = raw.hubLocalPaths && typeof raw.hubLocalPaths === 'object' ? { ...raw.hubLocalPaths } : {};
    return {
      exists: true,
      data: {
        ...raw,
        hubLocalPaths,
      },
    };
  } catch {
    return { exists: true, data: { hubLocalPaths: {} } };
  }
}

function saveProjectLocalConfig(repoRoot, data) {
  ensureRulesGitignore(repoRoot);
  const file = localConfigPath(repoRoot);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const clean = { ...data };
  delete clean.hubLocalPath; // v3 uses hubLocalPaths map
  fs.writeFileSync(file, `${JSON.stringify(clean, null, 2)}\n`, 'utf8');
}

function normalizeGlobalConfig(raw = {}) {
  const rawGlobal = raw.global && typeof raw.global === 'object' ? raw.global : {};
  const cleanGlobal = { ...rawGlobal };
  delete cleanGlobal.hub;
  const globalSection = {
    ...DEFAULT_GLOBAL_CONFIG.global,
    ...cleanGlobal,
    budgets: {
      ...DEFAULT_BUDGETS,
      ...(rawGlobal.budgets && typeof rawGlobal.budgets === 'object' ? rawGlobal.budgets : {}),
    },
    hubs: normalizeHubSubscriptions(rawGlobal.hubs),
  };
  return {
    version: raw.version ?? CONFIG_VERSION,
    initialized: Boolean(raw.initialized),
    ...(raw.initializedAt ? { initializedAt: raw.initializedAt } : {}),
    ...(raw.pluginVersion ? { pluginVersion: raw.pluginVersion } : {}),
    defaultHarnesses: Array.isArray(raw.defaultHarnesses)
      ? raw.defaultHarnesses.filter((h) => VALID_HARNESSES.includes(h))
      : [...DEFAULT_GLOBAL_CONFIG.defaultHarnesses],
    global: globalSection,
    hubs: raw.hubs && typeof raw.hubs === 'object' && !Array.isArray(raw.hubs) ? { ...raw.hubs } : {},
    defaultHub: raw.defaultHub ?? null,
  };
}

function validateGlobalConfig(cfg, raw = null) {
  const errors = [];
  const source = raw && typeof raw === 'object' ? raw : cfg;
  if (cfg.version !== CONFIG_VERSION) {
    errors.push(
      `Unsupported global config version "${cfg.version}" (rulebook v3 requires version ${CONFIG_VERSION} with "global.hubs: [...]"). Run "rulebook config migrate --global --apply" (or MCP tool rules_migrate_config with scope="global").`,
    );
  }
  if (source?.global?.hub !== undefined) {
    errors.push(
      'Legacy singular "global.hub" field is not supported in config v3 (replaced by "global.hubs: [...]"). Run "rulebook config migrate --global --apply".',
    );
  }
  if (source?.global?.hubs !== undefined && !Array.isArray(source.global.hubs)) {
    errors.push('"global.hubs" must be an array of hub subscription objects');
  } else if (Array.isArray(cfg.global?.hubs)) {
    const seenNames = new Set();
    for (let i = 0; i < cfg.global.hubs.length; i += 1) {
      const sub = cfg.global.hubs[i];
      if (!sub || typeof sub !== 'object') {
        errors.push(`"global.hubs[${i}]" must be an object`);
        continue;
      }
      if (sub.enabled !== false && !sub.name && !sub.path && !sub.remote) {
        errors.push(`"global.hubs[${i}]" requires at least one of "name", "path", or "remote"`);
      }
      if (sub.name) {
        if (seenNames.has(sub.name)) {
          errors.push(`Duplicate hub subscription "${sub.name}" in "global.hubs[]"`);
        }
        seenNames.add(sub.name);
      }
    }
  }
  return errors;
}

function loadGlobalConfig(env = process.env) {
  const file = globalConfigPath(env);
  if (!fs.existsSync(file)) {
    return { exists: false, path: file, config: normalizeGlobalConfig({}), raw: null, needsMigration: false, errors: [] };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const config = normalizeGlobalConfig(parsed);
    const errors = validateGlobalConfig(config, parsed);
    const needsMigration = parsed.version !== CONFIG_VERSION || parsed.global?.hub !== undefined;
    return { exists: true, path: file, config, raw: parsed, needsMigration, errors };
  } catch (err) {
    return {
      exists: true,
      path: file,
      config: normalizeGlobalConfig({}),
      raw: null,
      needsMigration: false,
      errors: [`Failed to parse ${file}: ${err.message}`],
    };
  }
}

function saveGlobalConfig(cfg, env = process.env) {
  const file = globalConfigPath(env);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const normalized = normalizeGlobalConfig({ ...cfg, version: CONFIG_VERSION });
  fs.writeFileSync(file, `${JSON.stringify(normalized, null, 2)}\n`, 'utf8');
  return file;
}

// Convert a canonical relative path (e.g. "frontend/react.md") to a flat, collision-free slug
// ("frontend--react") safe for Antigravity flat `.agents/rules/<slug>.md` and Claude skills.
function slugFromRelPath(relPath) {
  const posix = toPosix(relPath).replace(/\.md$/i, '');
  const parts = posix
    .split('/')
    .filter(Boolean)
    .map((seg) =>
      seg
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, '-')
        .replace(/^-+|-+$/g, ''),
    )
    .filter(Boolean);
  return parts.join('--');
}

// Normalize a user-provided rule name or relative path into a safe `.rules/`-relative `.md` path.
function normalizeRuleRelPath(nameOrPath) {
  if (typeof nameOrPath !== 'string' || !nameOrPath.trim()) {
    throw new Error('Rule name must be a non-empty string');
  }
  let cleaned = toPosix(nameOrPath.trim()).replace(/^\/+/, '');
  if (cleaned.startsWith(`${RULES_DIR_NAME}/`)) {
    cleaned = cleaned.slice(RULES_DIR_NAME.length + 1);
  }
  if (!cleaned.endsWith('.md')) cleaned += '.md';

  const segments = cleaned.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || seg.startsWith('.')) {
      throw new Error(`Invalid rule path segment "${seg}" in "${nameOrPath}"`);
    }
  }
  if (cleaned.toLowerCase() === 'readme.md') {
    throw new Error('Rule path cannot be README.md');
  }
  return cleaned;
}

function walkMarkdownFiles(baseDir, currentDir = baseDir, acc = []) {
  if (!fs.existsSync(currentDir)) return acc;
  const entries = fs.readdirSync(currentDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      walkMarkdownFiles(baseDir, full, acc);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
      if (currentDir === baseDir && entry.name.toLowerCase() === 'readme.md') continue;
      acc.push(toPosix(path.relative(baseDir, full)));
    }
  }
  return acc;
}

// Discover and parse all canonical rule files under any base rules directory.
function loadCanonicalRulesFromDir(baseDir, sourcePrefix = RULES_DIR_NAME) {
  const relPaths = walkMarkdownFiles(baseDir);
  return relPaths.map((relPath) => {
    const absPath = path.join(baseDir, relPath);
    const raw = fs.readFileSync(absPath, 'utf8');
    const parsed = parseFrontmatter(raw);
    const hasExplicitId = typeof parsed.data.id === 'string' && parsed.data.id.trim() !== '';
    const slug = hasExplicitId ? parsed.data.id : slugFromRelPath(relPath);
    const hubName = extractHubNameFromRelPath(relPath);
    return {
      relPath,
      sourcePath: `${sourcePrefix}/${relPath}`,
      absPath,
      slug,
      explicitId: hasExplicitId ? parsed.data.id : null,
      hasExplicitId,
      hubName,
      fromHub: Boolean(hubName),
      locked: parsed.data.locked === true,
      raw,
      bytes: Buffer.byteLength(raw, 'utf8'),
      lines: raw.split(/\r?\n/).length,
      hasFrontmatter: parsed.hasFrontmatter,
      hadBom: parsed.hadBom,
      parseErrors: parsed.errors,
      frontmatter: parsed.data,
      body: parsed.body.trim(),
    };
  });
}

// Discover and parse all canonical rule files under `<repoRoot>/.rules/` recursively.
function loadCanonicalRules(repoRoot) {
  return loadCanonicalRulesFromDir(rulesDir(repoRoot), RULES_DIR_NAME);
}

function readManifestAt(file) {
  if (!fs.existsSync(file)) return { version: 1, files: [] };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return {
      version: parsed.version ?? 1,
      files: Array.isArray(parsed.files) ? parsed.files.map(toPosix) : [],
    };
  } catch {
    return { version: 1, files: [] };
  }
}

function readManifest(repoRoot) {
  return readManifestAt(manifestPath(repoRoot));
}

function readHubLockAt(file) {
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function upgradeHubLockV1ToV2(lock, fallbackSub = null) {
  if (!lock || typeof lock !== 'object' || lock.version === HUB_LOCK_VERSION) return null;
  const hubName = lock.hub || fallbackSub?.name || null;
  const nextFiles = {};
  const prevFiles = lock.files && typeof lock.files === 'object' ? lock.files : {};
  for (const [matRel, meta] of Object.entries(prevFiles)) {
    const fileHub = extractHubNameFromRelPath(matRel) || hubName;
    nextFiles[matRel] = {
      hub: fileHub,
      source: meta.source,
      sha256: meta.sha256,
      locked: Boolean(meta.locked),
      viaHubs: [],
    };
  }
  const hubs = {};
  if (hubName) {
    hubs[hubName] = {
      direct: true,
      via: [],
      parents: [],
      ...(lock.remote ? { remote: lock.remote } : {}),
      ...(lock.ref ? { ref: lock.ref } : {}),
      commit: lock.commit ?? null,
      packs: Array.isArray(fallbackSub?.packs) ? [...fallbackSub.packs].sort() : [],
      requiredPacks: [],
      include: Array.isArray(fallbackSub?.include) ? [...fallbackSub.include].sort() : [],
      exclude: Array.isArray(fallbackSub?.exclude) ? [...fallbackSub.exclude].sort() : [],
    };
  }
  return {
    version: HUB_LOCK_VERSION,
    resolvedOrder: hubName ? [hubName] : [],
    pulledAt: lock.pulledAt || new Date().toISOString(),
    hubs,
    files: nextFiles,
  };
}

// Explicit v1/v2 -> v3 migration for project or global config, local.json, and hub-lock.json.
function migrateConfig({
  repoRoot = null,
  scope = 'project',
  dryRun = true,
  env = process.env,
} = {}) {
  const isGlobal = scope === 'global';
  const changes = [];
  const warnings = [];

  if (isGlobal) {
    const cfgFile = globalConfigPath(env);
    const lockFile = globalHubLockPath(env);
    if (!fs.existsSync(cfgFile)) {
      return {
        ok: false,
        scope: 'global',
        dryRun,
        error: `Global config "${cfgFile}" does not exist. Run rulebook init --global first.`,
      };
    }

    const rawCfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
    const legacyHub = rawCfg.global?.hub ? normalizeHubSubscription(rawCfg.global.hub) : null;
    const existingHubs = normalizeHubSubscriptions(rawCfg.global?.hubs);
    const mergedHubs = [...existingHubs];
    if (legacyHub && !mergedHubs.some((h) => h.name && h.name === legacyHub.name)) {
      mergedHubs.push(legacyHub);
    }

    const cfgNeedsUpdate = rawCfg.version !== CONFIG_VERSION || rawCfg.global?.hub !== undefined;
    const nextCfg = normalizeGlobalConfig({
      ...rawCfg,
      version: CONFIG_VERSION,
      pluginVersion: PLUGIN_VERSION,
      global: {
        ...(rawCfg.global || {}),
        hubs: mergedHubs,
      },
    });

    if (cfgNeedsUpdate) {
      changes.push({
        file: cfgFile,
        action: 'migrate_config_v3',
        fromVersion: rawCfg.version ?? 1,
        toVersion: CONFIG_VERSION,
        migratedHubCount: mergedHubs.length,
      });
    }

    const rawLock = readHubLockAt(lockFile);
    const nextLock = upgradeHubLockV1ToV2(rawLock, legacyHub);
    if (nextLock) {
      changes.push({
        file: lockFile,
        action: 'migrate_hub_lock_v2',
        fromVersion: rawLock.version ?? 1,
        toVersion: HUB_LOCK_VERSION,
      });
    }

    if (!dryRun) {
      if (cfgNeedsUpdate) saveGlobalConfig(nextCfg, env);
      if (nextLock) fs.writeFileSync(lockFile, `${JSON.stringify(nextLock, null, 2)}\n`, 'utf8');
    }

    return {
      ok: true,
      scope: 'global',
      dryRun,
      alreadyCurrent: changes.length === 0,
      changes,
      warnings,
      config: nextCfg,
    };
  }

  if (!repoRoot) {
    return { ok: false, scope: 'project', dryRun, error: 'repoRoot is required for project config migration' };
  }

  const root = path.resolve(repoRoot);
  const cfgFile = configPath(root);
  const locFile = localConfigPath(root);
  const lockFile = hubLockPath(root);

  if (!fs.existsSync(cfgFile)) {
    return {
      ok: false,
      scope: 'project',
      repoRoot: root,
      dryRun,
      error: `Project config "${cfgFile}" does not exist. Run rulebook init first.`,
    };
  }

  const rawCfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
  const legacyHub = rawCfg.hub ? normalizeHubSubscription(rawCfg.hub) : null;
  const existingHubs = normalizeHubSubscriptions(rawCfg.hubs);
  const mergedHubs = [...existingHubs];
  if (legacyHub && !mergedHubs.some((h) => h.name && h.name === legacyHub.name)) {
    mergedHubs.push(legacyHub);
  }

  const cfgNeedsUpdate = rawCfg.version !== CONFIG_VERSION || rawCfg.hub !== undefined;
  const nextCfg = normalizeConfig({
    ...rawCfg,
    version: CONFIG_VERSION,
    pluginVersion: PLUGIN_VERSION,
    hubs: mergedHubs,
  });

  if (cfgNeedsUpdate) {
    changes.push({
      file: `${RULES_DIR_NAME}/${CONFIG_FILE_NAME}`,
      action: 'migrate_config_v3',
      fromVersion: rawCfg.version ?? 1,
      toVersion: CONFIG_VERSION,
      migratedHubCount: mergedHubs.length,
    });
  }

  // Migrate .rules/local.json hubLocalPath -> hubLocalPaths
  let nextLocal = null;
  if (fs.existsSync(locFile)) {
    try {
      const rawLocal = JSON.parse(fs.readFileSync(locFile, 'utf8'));
      if (rawLocal && typeof rawLocal === 'object' && typeof rawLocal.hubLocalPath === 'string') {
        const hubName = legacyHub?.name || mergedHubs[0]?.name || path.basename(rawLocal.hubLocalPath);
        const hubLocalPaths = {
          ...(rawLocal.hubLocalPaths && typeof rawLocal.hubLocalPaths === 'object' ? rawLocal.hubLocalPaths : {}),
          [hubName]: rawLocal.hubLocalPath,
        };
        const rest = { ...rawLocal };
        delete rest.hubLocalPath;
        nextLocal = { ...rest, hubLocalPaths };
        changes.push({
          file: `${RULES_DIR_NAME}/${LOCAL_CONFIG_FILE_NAME}`,
          action: 'migrate_local_paths',
          hubName,
        });
      }
    } catch {
      warnings.push(`Could not parse ${RULES_DIR_NAME}/${LOCAL_CONFIG_FILE_NAME}; left unchanged`);
    }
  }

  const rawLock = readHubLockAt(lockFile);
  const nextLock = upgradeHubLockV1ToV2(rawLock, legacyHub);
  if (nextLock) {
    changes.push({
      file: `${RULES_DIR_NAME}/${HUB_LOCK_FILE_NAME}`,
      action: 'migrate_hub_lock_v2',
      fromVersion: rawLock.version ?? 1,
      toVersion: HUB_LOCK_VERSION,
    });
  }

  if (!dryRun) {
    if (cfgNeedsUpdate) saveProjectConfig(root, nextCfg);
    if (nextLocal) saveProjectLocalConfig(root, nextLocal);
    if (nextLock) fs.writeFileSync(lockFile, `${JSON.stringify(nextLock, null, 2)}\n`, 'utf8');
  }

  return {
    ok: true,
    scope: 'project',
    repoRoot: root,
    dryRun,
    alreadyCurrent: changes.length === 0,
    changes,
    warnings,
    config: nextCfg,
  };
}


// Deterministic cross-harness projection compiler for rulebook.






const GENERATED_PREFIX = '<!-- Generated by rulebook';
const MANAGED_BEGIN = '<!-- rulebook:begin -->';
const MANAGED_END = '<!-- rulebook:end -->';

function generatedBanner(sourcePath) {
  return `<!-- Generated by rulebook from ${sourcePath} — edit canonical source and run rulebook sync -->`;
}

function escapeTableCell(str) {
  return String(str ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

function ruleTargetsHarness(rule, harness, enabledHarnesses) {
  if (!enabledHarnesses.includes(harness)) return false;
  if (Array.isArray(rule.frontmatter.harnesses) && rule.frontmatter.harnesses.length > 0) {
    return rule.frontmatter.harnesses.includes(harness);
  }
  return true;
}

function renderManagedBlock(existingContent, inner, sourceLabel) {
  const block = [
    MANAGED_BEGIN,
    generatedBanner(sourceLabel),
    '',
    inner || '_No canonical rules configured yet._',
    MANAGED_END,
  ].join('\n');

  if (existingContent !== null && existingContent !== undefined) {
    const current = existingContent.replace(/\r\n/g, '\n');
    const beginIdx = current.indexOf(MANAGED_BEGIN);
    const endIdx = current.indexOf(MANAGED_END);
    if (beginIdx !== -1 && endIdx !== -1 && endIdx > beginIdx) {
      const before = current.slice(0, beginIdx).trimEnd();
      const after = current.slice(endIdx + MANAGED_END.length).trimStart();
      const parts = [];
      if (before) parts.push(before);
      parts.push(block);
      if (after) parts.push(after);
      return `${parts.join('\n\n')}\n`;
    }
    const trimmed = current.trimEnd();
    return trimmed ? `${trimmed}\n\n${block}\n` : `${block}\n`;
  }
  return `${block}\n`;
}

function isRulebookOwned(relPath, content, manifestFiles, config) {
  const posix = toPosix(relPath);
  if (manifestFiles.has(posix)) return true;
  if (content.includes(GENERATED_PREFIX)) return true;
  if (posix === 'CLAUDE.md' && content.trim() === '@AGENTS.md') return true;
  if (posix === 'AGENTS.md' && config.agentsMdMode === 'managed-section') return true;
  return false;
}

function buildAgentsMdInner(alwaysRules, modularRules, config, { indexLocationLabel = '.rules/' } = {}) {
  const sections = [];

  for (const rule of alwaysRules) {
    if (rule.body) sections.push(rule.body);
  }

  if (config.codexIndex && config.harnesses.includes('codex') && modularRules.length > 0) {
    const rows = modularRules.map((rule) => {
      const mode = rule.frontmatter.mode;
      const desc = escapeTableCell(rule.frontmatter.description || '');
      let triggerLabel = 'Topic match';
      let scopeText = desc;
      if (mode === 'glob') {
        triggerLabel = 'Path match';
        const globs = (rule.frontmatter.paths || []).map((p) => `\`${escapeTableCell(p)}\``).join(', ');
        scopeText = desc ? `${globs} — ${desc}` : globs;
      } else if (mode === 'manual') {
        triggerLabel = 'Explicit request';
      }
      return `| \`${rule.sourcePath}\` | ${triggerLabel} | ${scopeText} |`;
    });

    sections.push(
      [
        '## Modular Rules Index',
        '',
        `For harnesses without native path or topic rule loading (such as Codex), read the relevant file in \`${indexLocationLabel}\` before working on matching paths or topics:`,
        '',
        '| Rule | Trigger | Scope / Topic |',
        '| :--- | :--- | :--- |',
        ...rows,
      ].join('\n'),
    );
  }

  return sections.join('\n\n').trim();
}

function renderAgentsMd(repoRoot, alwaysRules, modularRules, config) {
  const inner = buildAgentsMdInner(alwaysRules, modularRules, config);

  if (config.agentsMdMode === 'managed-section') {
    const existingFile = path.join(repoRoot, 'AGENTS.md');
    const current = fs.existsSync(existingFile) ? fs.readFileSync(existingFile, 'utf8') : null;
    return renderManagedBlock(current, inner, `${RULES_DIR_NAME}/`);
  }

  const lines = [generatedBanner(`${RULES_DIR_NAME}/`)];
  if (inner) {
    lines.push('', inner);
  }
  return `${lines.join('\n')}\n`;
}

function computeBudgetByOrigin(validRules) {
  const byOrigin = {};
  for (const rule of validRules) {
    const origin = rule.hubName || 'local';
    if (!byOrigin[origin]) {
      byOrigin[origin] = {
        origin,
        isHub: Boolean(rule.hubName),
        ruleCount: 0,
        alwaysRuleCount: 0,
        modularRuleCount: 0,
        alwaysBytes: 0,
        alwaysLines: 0,
        alwaysEstimatedTokens: 0,
        totalBytes: 0,
        totalLines: 0,
      };
    }
    const bucket = byOrigin[origin];
    bucket.ruleCount += 1;
    bucket.totalBytes += rule.bytes;
    bucket.totalLines += rule.lines;
    if (rule.frontmatter.mode === 'always') {
      const bodyBytes = Buffer.byteLength(rule.body || '', 'utf8');
      const bodyLines = rule.body ? rule.body.split(/\r?\n/).length : 0;
      bucket.alwaysRuleCount += 1;
      bucket.alwaysBytes += bodyBytes;
      bucket.alwaysLines += bodyLines;
      bucket.alwaysEstimatedTokens = Math.ceil(bucket.alwaysBytes / 4);
    } else {
      bucket.modularRuleCount += 1;
    }
  }
  return byOrigin;
}

/**
 * Validate a list of parsed rules and resolve layered overrides across hubs and local rules.
 *
 * Precedence order (lowest -> highest):
 *   parent hub < child hub < later subscribed hub < repo local
 *
 * Coexistence & override semantics:
 *   - Rules from different hubs with generic filenames (e.g. global/core.md) coexist cleanly
 *     unless they share an explicit frontmatter `id:` or declare `overrides: "<hub>/<rel>"`.
 *   - Rules marked `locked: true` cannot be overridden by any higher-precedence hub or local rule.
 */
function resolveValidRulesWithOverrides(rules, { hubOrder = [], lock = null } = {}) {
  const errors = [];
  const warnings = [];
  const lockedViolations = [];
  const parsedValid = [];

  for (const rule of rules) {
    if (rule.hadBom) {
      warnings.push(`${rule.sourcePath}: contains a UTF-8 BOM (strip BOM to avoid parser issues on Windows)`);
    }
    if (!rule.hasFrontmatter) {
      errors.push(`${rule.sourcePath}: missing YAML frontmatter (must declare at least "mode")`);
      continue;
    }
    if (rule.parseErrors.length > 0) {
      for (const e of rule.parseErrors) errors.push(`${rule.sourcePath}: ${e}`);
      continue;
    }

    const validation = validateRuleFrontmatter(rule.frontmatter, rule.sourcePath);
    errors.push(...validation.errors);
    warnings.push(...validation.warnings);

    if (rule.frontmatter.mode === 'glob' && Array.isArray(rule.frontmatter.paths)) {
      const claudeAnalysis = analyzeClaudePaths(rule.frontmatter.paths);
      for (const e of claudeAnalysis.errors) errors.push(`${rule.sourcePath}: ${e}`);
      for (const w of claudeAnalysis.warnings) warnings.push(`${rule.sourcePath}: ${w}`);
    }

    if (validation.errors.length === 0) {
      parsedValid.push(rule);
    }
  }

  // Build deterministic hub precedence ranks from lockfile resolvedOrder (or provided hubOrder)
  const effectiveHubOrder = [];
  const seenHubs = new Set();
  for (const h of hubOrder) {
    if (h && !seenHubs.has(h)) {
      seenHubs.add(h);
      effectiveHubOrder.push(h);
    }
  }
  const extraHubs = [...new Set(parsedValid.map((r) => r.hubName).filter((h) => h && !seenHubs.has(h)))].sort();
  for (const h of extraHubs) {
    seenHubs.add(h);
    effectiveHubOrder.push(h);
  }

  const hubRankMap = new Map(effectiveHubOrder.map((h, idx) => [h, idx]));
  const lockFiles = lock?.files && typeof lock.files === 'object' ? lock.files : {};

  // Annotate every valid rule with its layer rank, effective locked state, and viaHubs
  const annotated = parsedValid.map((rule) => {
    const layerRank = rule.hubName ? (hubRankMap.get(rule.hubName) ?? effectiveHubOrder.length) : Infinity;
    const lockMeta = lockFiles[rule.relPath] || null;
    const isLocked = rule.locked === true || lockMeta?.locked === true;
    return {
      ...rule,
      layerRank,
      originHub: rule.hubName || null,
      viaHubs: Array.isArray(lockMeta?.viaHubs) ? [...lockMeta.viaHubs] : [],
      locked: isLocked,
      overriddenRules: [],
    };
  });

  // Process rules strictly from lowest precedence layer (base hubs) to highest (repo local)
  annotated.sort((a, b) => {
    if (a.layerRank !== b.layerRank) return a.layerRank - b.layerRank;
    return a.relPath.localeCompare(b.relPath);
  });

  const activeByRelPath = new Map(); // relPath -> annotated rule
  const activeByExplicitId = new Map(); // explicitId -> annotated rule
  const seenSameLayerSlug = new Map(); // "<hubName|__local__>:<slug>" -> sourcePath
  const allSeenRelPaths = new Map(); // relPath -> annotated rule (including already-overridden rules)
  const overrides = [];

  for (const rule of annotated) {
    const layerKey = `${rule.hubName || '__local__'}:${rule.slug}`;
    if (seenSameLayerSlug.has(layerKey)) {
      errors.push(
        `${rule.sourcePath}: slug "${rule.slug}" collides with ${seenSameLayerSlug.get(layerKey)} within the same ${rule.hubName ? `hub "${rule.hubName}"` : 'local scope'} (set a unique "id" or rename the file)`,
      );
      continue;
    }
    seenSameLayerSlug.set(layerKey, rule.sourcePath);
    allSeenRelPaths.set(rule.relPath, rule);

    let blockedByLock = false;

    // 1. Explicit `overrides:` target
    if (typeof rule.frontmatter.overrides === 'string' && rule.frontmatter.overrides.trim()) {
      const targetRel = normalizeOverrideTarget(rule.frontmatter.overrides);
      const target = targetRel ? activeByRelPath.get(targetRel) : null;
      if (target) {
        if (target.layerRank >= rule.layerRank) {
          errors.push(
            `${rule.sourcePath}: "overrides" target "${targetRel}" is not in a lower-precedence layer than "${rule.sourcePath}"`,
          );
          continue;
        }
        if (target.locked) {
          const msg = `${rule.sourcePath}: cannot override locked rule "${target.sourcePath}" (marked locked: true in hub "${target.hubName}")`;
          errors.push(msg);
          lockedViolations.push({
            code: 'locked_rule_override_attempt',
            file: rule.sourcePath,
            target: target.sourcePath,
            hub: target.hubName,
            message: msg,
          });
          blockedByLock = true;
        } else {
          activeByRelPath.delete(target.relPath);
          if (target.explicitId && activeByExplicitId.get(target.explicitId) === target) {
            activeByExplicitId.delete(target.explicitId);
          }
          const rec = {
            overridden: target.sourcePath,
            overriddenRelPath: target.relPath,
            overriddenHub: target.hubName,
            by: rule.sourcePath,
            byRelPath: rule.relPath,
            byHub: rule.hubName,
            reason: 'explicit overrides',
          };
          overrides.push(rec);
          rule.overriddenRules.push(rec);
        }
      } else if (targetRel && !allSeenRelPaths.has(targetRel)) {
        warnings.push(`${rule.sourcePath}: "overrides" target "${targetRel}" does not match any pulled hub rule`);
      }
    }

    if (blockedByLock) continue;

    // 2. Explicit `id:` replacement across layers (or local file slug matching a lower hub's explicit `id:`)
    const idLookupKey = rule.hasExplicitId ? rule.explicitId : (!rule.fromHub ? rule.slug : null);
    if (idLookupKey) {
      const existing = activeByExplicitId.get(idLookupKey);
      if (existing && existing.layerRank < rule.layerRank) {
        if (existing.locked) {
          const msg = `${rule.sourcePath}: cannot override locked rule "${existing.sourcePath}" via matching id "${idLookupKey}" (marked locked: true in hub "${existing.hubName}")`;
          errors.push(msg);
          lockedViolations.push({
            code: 'locked_rule_override_attempt',
            file: rule.sourcePath,
            target: existing.sourcePath,
            hub: existing.hubName,
            message: msg,
          });
          blockedByLock = true;
        } else {
          activeByRelPath.delete(existing.relPath);
          activeByExplicitId.delete(idLookupKey);
          const rec = {
            overridden: existing.sourcePath,
            overriddenRelPath: existing.relPath,
            overriddenHub: existing.hubName,
            by: rule.sourcePath,
            byRelPath: rule.relPath,
            byHub: rule.hubName,
            reason: rule.hasExplicitId ? 'matching explicit id' : 'matching hub explicit id',
          };
          overrides.push(rec);
          rule.overriddenRules.push(rec);
        }
      }
    }

    if (blockedByLock) continue;

    activeByRelPath.set(rule.relPath, rule);
    if (rule.hasExplicitId) {
      activeByExplicitId.set(rule.explicitId, rule);
    }
  }

  // Final check: ensure no two active rules collide on flat output slug (for .agents/rules/<slug>.md & Claude skills)
  const finalSlugMap = new Map();
  const validRules = [];
  for (const rule of activeByRelPath.values()) {
    if (finalSlugMap.has(rule.slug)) {
      errors.push(
        `${rule.sourcePath}: output slug "${rule.slug}" collides with ${finalSlugMap.get(rule.slug)} (assign unique "id" values)`,
      );
      continue;
    }
    finalSlugMap.set(rule.slug, rule.sourcePath);
    validRules.push(rule);
  }

  return {
    validRules,
    resolvedHubOrder: effectiveHubOrder,
    overrides,
    lockedViolations,
    budgetByOrigin: computeBudgetByOrigin(validRules),
    errors,
    warnings,
  };
}

// Pure planning step: compute every desired output projection from `.rules/` without touching disk.
function planProjections(repoRoot) {
  const root = path.resolve(repoRoot);
  const { exists: configExists, config, needsMigration, errors: configErrors } = loadConfig(root);
  const lock = readHubLockAt(hubLockPath(root));
  const hubOrder = Array.isArray(lock?.resolvedOrder) && lock.resolvedOrder.length > 0
    ? lock.resolvedOrder
    : (config.hubs || []).map((h) => h.name).filter(Boolean);
  const rules = loadCanonicalRules(root);
  const resolved = resolveValidRulesWithOverrides(rules, { hubOrder, lock });
  const errors = [...configErrors, ...resolved.errors];
  const warnings = [...resolved.warnings];
  const validRules = resolved.validRules;
  const projections = new Map(); // posix relPath -> { content, sourcePath, harness, mode }
  const ruleProjections = new Map(); // rule.relPath -> string[]

  for (const r of rules) ruleProjections.set(r.relPath, []);

  const enabled = config.harnesses;
  const alwaysRules = validRules
    .filter((r) => r.frontmatter.mode === 'always')
    .sort((a, b) => {
      const pa = a.frontmatter.priority ?? 50;
      const pb = b.frontmatter.priority ?? 50;
      if (pa !== pb) return pa - pb;
      if (a.layerRank !== b.layerRank) return a.layerRank - b.layerRank;
      return a.relPath.localeCompare(b.relPath);
    });

  const modularCodexRules = validRules
    .filter((r) => r.frontmatter.mode !== 'always' && ruleTargetsHarness(r, 'codex', enabled))
    .sort((a, b) => a.relPath.localeCompare(b.relPath));

  // 1. AGENTS.md (consumed by Codex, Antigravity, and Claude via CLAUDE.md -> @AGENTS.md)
  const agentsMdContent = renderAgentsMd(root, alwaysRules, modularCodexRules, config);
  projections.set('AGENTS.md', {
    content: agentsMdContent,
    sourcePath: `${RULES_DIR_NAME}/`,
    harness: 'shared',
    mode: 'always',
  });
  for (const r of alwaysRules) {
    ruleProjections.get(r.relPath).push('AGENTS.md');
  }

  // 2. CLAUDE.md shim (1-line @AGENTS.md)
  if (enabled.includes('claude')) {
    projections.set('CLAUDE.md', {
      content: '@AGENTS.md\n',
      sourcePath: `${RULES_DIR_NAME}/`,
      harness: 'claude',
      mode: 'always',
    });
    for (const r of alwaysRules) {
      if (ruleTargetsHarness(r, 'claude', enabled)) {
        ruleProjections.get(r.relPath).push('CLAUDE.md');
      }
    }
  }

  // 3. Modular per-harness projections
  for (const rule of validRules) {
    const mode = rule.frontmatter.mode;
    if (mode === 'always') continue;

    // 3a. Claude Code projections
    if (ruleTargetsHarness(rule, 'claude', enabled)) {
      if (mode === 'glob') {
        const dest = `.claude/rules/${rule.relPath}`;
        const fm = serializeFrontmatter(
          { paths: rule.frontmatter.paths },
          { keyOrder: ['paths'], alwaysQuoteKeys: new Set(['paths']) },
        );
        const content = `${fm}${generatedBanner(rule.sourcePath)}\n\n${rule.body}\n`;
        projections.set(dest, {
          content,
          sourcePath: rule.sourcePath,
          harness: 'claude',
          mode,
        });
        ruleProjections.get(rule.relPath).push(dest);
      } else if (mode === 'on-demand' && config.claudeOnDemand === 'skill') {
        const skillName = `rule-${rule.slug}`;
        const dest = `.claude/skills/${skillName}/SKILL.md`;
        const fm = serializeFrontmatter(
          {
            name: skillName,
            description: rule.frontmatter.description,
            'user-invocable': false,
          },
          { keyOrder: ['name', 'description', 'user-invocable'], alwaysQuoteKeys: new Set(['description']) },
        );
        const content = `${fm}${generatedBanner(rule.sourcePath)}\n\n${rule.body}\n`;
        projections.set(dest, {
          content,
          sourcePath: rule.sourcePath,
          harness: 'claude',
          mode,
        });
        ruleProjections.get(rule.relPath).push(dest);
      } else if (mode === 'manual' && config.claudeManual === 'skill') {
        const skillName = `rule-${rule.slug}`;
        const dest = `.claude/skills/${skillName}/SKILL.md`;
        const fm = serializeFrontmatter(
          {
            name: skillName,
            description: rule.frontmatter.description,
            'disable-model-invocation': true,
          },
          { keyOrder: ['name', 'description', 'disable-model-invocation'], alwaysQuoteKeys: new Set(['description']) },
        );
        const content = `${fm}${generatedBanner(rule.sourcePath)}\n\n${rule.body}\n`;
        projections.set(dest, {
          content,
          sourcePath: rule.sourcePath,
          harness: 'claude',
          mode,
        });
        ruleProjections.get(rule.relPath).push(dest);
      }
    }

    // 3b. Antigravity projections (always flat 1-level inside .agents/rules/<slug>.md)
    if (ruleTargetsHarness(rule, 'antigravity', enabled)) {
      const dest = `.agents/rules/${rule.slug}.md`;
      if (mode === 'glob') {
        const converted = toAntigravityGlobs(rule.frontmatter.paths);
        for (const e of converted.errors) errors.push(`${rule.sourcePath}: ${e}`);
        for (const w of converted.warnings) warnings.push(`${rule.sourcePath}: ${w}`);
        const desc =
          String(rule.frontmatter.description || '').trim() ||
          `Apply rules for ${rule.frontmatter.paths.join(', ')}`;
        const fm = serializeFrontmatter(
          {
            trigger: 'glob',
            description: desc,
            globs: converted.globsString,
          },
          { keyOrder: ['trigger', 'description', 'globs'], alwaysQuoteKeys: new Set(['description', 'globs']) },
        );
        const content = `${fm}${generatedBanner(rule.sourcePath)}\n\n${rule.body}\n`;
        projections.set(dest, {
          content,
          sourcePath: rule.sourcePath,
          harness: 'antigravity',
          mode,
        });
        ruleProjections.get(rule.relPath).push(dest);
      } else if (mode === 'on-demand') {
        const fm = serializeFrontmatter(
          {
            trigger: 'model_decision',
            description: rule.frontmatter.description,
          },
          { keyOrder: ['trigger', 'description'], alwaysQuoteKeys: new Set(['description']) },
        );
        const content = `${fm}${generatedBanner(rule.sourcePath)}\n\n${rule.body}\n`;
        projections.set(dest, {
          content,
          sourcePath: rule.sourcePath,
          harness: 'antigravity',
          mode,
        });
        ruleProjections.get(rule.relPath).push(dest);
      } else if (mode === 'manual') {
        const fm = serializeFrontmatter(
          {
            trigger: 'manual',
            description: rule.frontmatter.description,
          },
          { keyOrder: ['trigger', 'description'], alwaysQuoteKeys: new Set(['description']) },
        );
        const content = `${fm}${generatedBanner(rule.sourcePath)}\n\n${rule.body}\n`;
        projections.set(dest, {
          content,
          sourcePath: rule.sourcePath,
          harness: 'antigravity',
          mode,
        });
        ruleProjections.get(rule.relPath).push(dest);
      }
    }

    // 3c. Codex index reference tracking
    if (config.codexIndex && ruleTargetsHarness(rule, 'codex', enabled)) {
      ruleProjections.get(rule.relPath).push('AGENTS.md#modular-rules-index');
    }
  }

  return {
    configExists,
    needsMigration,
    config,
    lock,
    resolvedHubOrder: resolved.resolvedHubOrder,
    rules,
    validRules,
    overrides: resolved.overrides,
    lockedViolations: resolved.lockedViolations,
    budgetByOrigin: resolved.budgetByOrigin,
    projections,
    ruleProjections,
    errors,
    warnings,
  };
}

function removeEmptyParentDirs(startDir, stopAtDirs) {
  const stopSet = new Set(stopAtDirs.map((d) => path.resolve(d)));
  let cur = path.resolve(startDir);
  while (!stopSet.has(cur)) {
    if (!fs.existsSync(cur)) break;
    const entries = fs.readdirSync(cur);
    if (entries.length > 0) break;
    fs.rmdirSync(cur);
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
}

// Compile and write (or check) all projections for a repository.
function applySync(repoRoot, { check = false, force = false } = {}) {
  const root = path.resolve(repoRoot);
  const plan = planProjections(root);

  if (!plan.configExists) {
    return {
      ok: false,
      inSync: false,
      check,
      errors: [`Repository is not initialized (${RULES_DIR_NAME}/${CONFIG_FILE_NAME} not found). Run rulebook init first.`],
      warnings: plan.warnings,
      overrides: [],
      created: [],
      updated: [],
      unchanged: [],
      pruned: [],
      conflicts: [],
    };
  }

  if (plan.errors.length > 0) {
    return {
      ok: false,
      inSync: false,
      check,
      errors: plan.errors,
      warnings: plan.warnings,
      overrides: plan.overrides,
      created: [],
      updated: [],
      unchanged: [],
      pruned: [],
      conflicts: [],
    };
  }

  const prevManifest = readManifest(root);
  const prevSet = new Set(prevManifest.files);
  const desiredFiles = [...plan.projections.keys()].sort();
  const desiredSet = new Set(desiredFiles);

  const created = [];
  const updated = [];
  const unchanged = [];
  const pruned = [];
  const conflicts = [];

  for (const rel of desiredFiles) {
    const abs = resolveInside(root, rel);
    const nextContent = plan.projections.get(rel).content;
    if (!fs.existsSync(abs)) {
      created.push(rel);
      continue;
    }
    const stat = fs.lstatSync(abs);
    if (stat.isSymbolicLink() && !force) {
      conflicts.push(`${rel}: existing file is a symlink (refusing to overwrite without --force)`);
      continue;
    }
    const existing = fs.readFileSync(abs, 'utf8').replace(/\r\n/g, '\n');
    if (existing === nextContent) {
      unchanged.push(rel);
      continue;
    }
    if (!force && !isRulebookOwned(rel, existing, prevSet, plan.config)) {
      conflicts.push(
        `${rel}: hand-authored file exists without rulebook ownership marker (run rulebook migrate first, or pass --force)`,
      );
      continue;
    }
    updated.push(rel);
  }

  for (const oldRel of prevManifest.files) {
    if (desiredSet.has(oldRel)) continue;
    const abs = resolveInside(root, oldRel);
    if (!fs.existsSync(abs)) continue;
    const stat = fs.lstatSync(abs);
    if (stat.isSymbolicLink()) continue;
    const existing = fs.readFileSync(abs, 'utf8');
    if (force || existing.includes(GENERATED_PREFIX) || (oldRel === 'CLAUDE.md' && existing.trim() === '@AGENTS.md')) {
      pruned.push(oldRel);
    }
  }

  const nextManifestContent = `${JSON.stringify({ version: 1, files: desiredFiles }, null, 2)}\n`;
  const manifestFile = manifestPath(root);
  const manifestChanged =
    !fs.existsSync(manifestFile) || fs.readFileSync(manifestFile, 'utf8') !== nextManifestContent;

  const hasChanges = created.length > 0 || updated.length > 0 || pruned.length > 0 || manifestChanged;

  if (conflicts.length > 0) {
    return {
      ok: false,
      inSync: false,
      check,
      errors: conflicts,
      warnings: plan.warnings,
      overrides: plan.overrides,
      created,
      updated,
      unchanged,
      pruned,
      conflicts,
    };
  }

  if (!check) {
    for (const rel of [...created, ...updated]) {
      const abs = resolveInside(root, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, plan.projections.get(rel).content, 'utf8');
    }
    for (const oldRel of pruned) {
      const abs = resolveInside(root, oldRel);
      if (fs.existsSync(abs)) {
        fs.unlinkSync(abs);
        removeEmptyParentDirs(path.dirname(abs), [
          root,
          path.join(root, '.claude'),
          path.join(root, '.agents'),
        ]);
      }
    }
    fs.mkdirSync(path.dirname(manifestFile), { recursive: true });
    fs.writeFileSync(manifestFile, nextManifestContent, 'utf8');
  }

  return {
    ok: check ? !hasChanges : true,
    inSync: !hasChanges,
    check,
    errors: [],
    warnings: plan.warnings,
    overrides: plan.overrides,
    created,
    updated,
    unchanged,
    pruned,
    conflicts,
  };
}

// Build a self-contained zero-dependency `.rules/sync.mjs` script by bundling the core pure ESM files.
function buildEmbeddedSyncScript(libDir) {
  const files = ['frontmatter.mjs', 'globs.mjs', 'config.mjs', 'compiler.mjs'];
  const header = [
    '#!/usr/bin/env node',
    '// Self-contained rulebook sync script (zero dependencies, Node 18+).',
    '// Usage: node .rules/sync.mjs [--check] [--force]',
    "import fs from 'node:fs';",
    "import os from 'node:os';",
    "import path from 'node:path';",
    '',
  ].join('\n');

  const chunks = files.map((file) => {
    const src = fs.readFileSync(path.join(libDir, file), 'utf8');
    return src
      .replace(/^import\s+[\s\S]*?from\s+['"][^'"]+['"];?\s*$/gm, '')
      .replace(/^export\s+(?=(const|let|var|function|async function|class)\b)/gm, '');
  });

  const footer = `
const args = new Set(process.argv.slice(2));
const check = args.has('--check');
const force = args.has('--force');
const repoRoot = resolveRepoRoot(process.cwd());
const result = applySync(repoRoot, { check, force });
if (result.warnings.length > 0) {
  for (const w of result.warnings) console.warn('WARN:', w);
}
if (!result.ok) {
  for (const e of result.errors) console.error('ERROR:', e);
  if (check && result.errors.length === 0) {
    console.error(
      'DRIFT: projections out of sync',
      JSON.stringify({ created: result.created, updated: result.updated, pruned: result.pruned }),
    );
  }
  process.exit(1);
}
console.log(
  JSON.stringify(
    { ok: result.ok, inSync: result.inSync, created: result.created, updated: result.updated, pruned: result.pruned },
    null,
    2,
  ),
);
`;

  return `${header}${chunks.join('\n\n')}\n${footer}`;
}

// Initialize `.rules/` in a repository with v3 config & starter core rule (if none exist), then sync.
function initRepo(
  repoRoot,
  {
    harnesses = DEFAULT_CONFIG.harnesses,
    agentsMdMode = DEFAULT_CONFIG.agentsMdMode,
    claudeOnDemand = DEFAULT_CONFIG.claudeOnDemand,
    claudeManual = DEFAULT_CONFIG.claudeManual,
    codexIndex = DEFAULT_CONFIG.codexIndex,
    embedSync = false,
    force = false,
    dryRun = false,
    libDir = null,
  } = {},
) {
  const root = path.resolve(repoRoot);
  const existingCfg = loadConfig(root);
  const now = new Date().toISOString();
  const cfg = normalizeConfig({
    ...(existingCfg.exists && !force ? existingCfg.config : {}),
    version: CONFIG_VERSION,
    initialized: true,
    initializedAt: existingCfg.exists && existingCfg.config.initializedAt ? existingCfg.config.initializedAt : now,
    pluginVersion: PLUGIN_VERSION,
    scope: 'project',
    harnesses: harnesses.filter((h) => VALID_HARNESSES.includes(h)),
    agentsMdMode,
    claudeOnDemand,
    claudeManual,
    codexIndex,
  });

  const baseDir = rulesDir(root);
  const cfgFile = configPath(root);
  const existingRules = loadCanonicalRules(root);
  const starterFile = path.join(baseDir, 'core.md');
  const shouldWriteStarter = existingRules.length === 0 && !fs.existsSync(starterFile);
  const embedTarget = path.join(baseDir, 'sync.mjs');

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      scope: 'project',
      repoRoot: root,
      config: cfg,
      wouldCreate: [
        ...(!fs.existsSync(cfgFile) || force ? [`${RULES_DIR_NAME}/${CONFIG_FILE_NAME}`] : []),
        ...(shouldWriteStarter ? [`${RULES_DIR_NAME}/core.md`] : []),
        ...(embedSync ? [`${RULES_DIR_NAME}/sync.mjs`] : []),
      ],
      existingRuleCount: existingRules.length,
    };
  }

  fs.mkdirSync(baseDir, { recursive: true });
  ensureRulesGitignore(root);
  if (!fs.existsSync(cfgFile) || force) {
    fs.writeFileSync(cfgFile, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
  }

  if (shouldWriteStarter) {
    const starter = [
      '---',
      'description: "Core repository invariants, build/test commands, and conventions"',
      'mode: always',
      'priority: 10',
      '---',
      '',
      '# Project Rules',
      '',
      'Add repository-wide invariants, build/test commands, and architectural boundaries here.',
      'Keep `always` rules concise (under 200 lines / 24 KB total across `AGENTS.md`). Move file-specific constraints to `mode: glob` rules and multi-step procedures to skills.',
      '',
    ].join('\n');
    fs.writeFileSync(starterFile, starter, 'utf8');
  }

  if (embedSync && libDir) {
    const script = buildEmbeddedSyncScript(libDir);
    fs.writeFileSync(embedTarget, script, { encoding: 'utf8', mode: 0o755 });
  }

  const sync = applySync(root, { check: false, force });
  return {
    ok: sync.ok,
    dryRun: false,
    scope: 'project',
    repoRoot: root,
    config: cfg,
    createdStarter: shouldWriteStarter,
    embeddedSync: Boolean(embedSync && libDir),
    sync,
  };
}

// Create or update a canonical rule under `.rules/` and immediately sync projections.
function upsertRule(
  repoRoot,
  { name, mode, description, paths, harnesses, priority, id, overrides, locked, body, sync = true, force = false },
) {
  const root = path.resolve(repoRoot);
  const relPath = normalizeRuleRelPath(name);
  const absPath = resolveInside(rulesDir(root), relPath);

  const fmData = {};
  if (id !== undefined && id !== '') fmData.id = id;
  if (description !== undefined && description !== '') fmData.description = description;
  fmData.mode = mode;
  if (Array.isArray(paths) && paths.length > 0) fmData.paths = paths;
  if (Array.isArray(harnesses) && harnesses.length > 0) fmData.harnesses = harnesses;
  if (priority !== undefined && priority !== null) fmData.priority = priority;
  if (overrides !== undefined && overrides !== '') fmData.overrides = overrides;
  if (locked !== undefined) fmData.locked = Boolean(locked);

  const validation = validateRuleFrontmatter(fmData, `${RULES_DIR_NAME}/${relPath}`);
  const globErrors = [];
  if (mode === 'glob' && Array.isArray(paths)) {
    const analysis = analyzeClaudePaths(paths);
    globErrors.push(...analysis.errors);
  }
  if (validation.errors.length > 0 || globErrors.length > 0) {
    return {
      ok: false,
      sourcePath: `${RULES_DIR_NAME}/${relPath}`,
      errors: [...validation.errors, ...globErrors],
      warnings: validation.warnings,
    };
  }

  const fm = serializeFrontmatter(fmData, {
    keyOrder: ['id', 'description', 'mode', 'paths', 'harnesses', 'priority', 'overrides', 'locked'],
    alwaysQuoteKeys: new Set(['description', 'paths', 'overrides']),
  });
  const cleanBody = String(body ?? '').replace(/\r\n/g, '\n').trim();
  const content = `${fm}\n${cleanBody}\n`;

  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  const existed = fs.existsSync(absPath);
  fs.writeFileSync(absPath, content, 'utf8');

  const syncResult = sync ? applySync(root, { check: false, force }) : null;
  return {
    ok: syncResult ? syncResult.ok : true,
    action: existed ? 'updated' : 'created',
    relPath,
    sourcePath: `${RULES_DIR_NAME}/${relPath}`,
    warnings: [...validation.warnings, ...(syncResult?.warnings ?? [])],
    errors: syncResult?.errors ?? [],
    sync: syncResult,
  };
}

// Remove a canonical rule from `.rules/` and prune its generated projections via sync.
function removeRule(repoRoot, name, { sync = true } = {}) {
  const root = path.resolve(repoRoot);
  const relPath = normalizeRuleRelPath(name);
  const absPath = resolveInside(rulesDir(root), relPath);

  if (!fs.existsSync(absPath)) {
    return {
      ok: false,
      errors: [`Rule "${RULES_DIR_NAME}/${relPath}" does not exist`],
    };
  }

  fs.unlinkSync(absPath);
  removeEmptyParentDirs(path.dirname(absPath), [rulesDir(root)]);

  const syncResult = sync ? applySync(root, { check: false }) : null;
  return {
    ok: syncResult ? syncResult.ok : true,
    removed: `${RULES_DIR_NAME}/${relPath}`,
    errors: syncResult?.errors ?? [],
    warnings: syncResult?.warnings ?? [],
    sync: syncResult,
  };
}


const args = new Set(process.argv.slice(2));
const check = args.has('--check');
const force = args.has('--force');
const repoRoot = resolveRepoRoot(process.cwd());
const result = applySync(repoRoot, { check, force });
if (result.warnings.length > 0) {
  for (const w of result.warnings) console.warn('WARN:', w);
}
if (!result.ok) {
  for (const e of result.errors) console.error('ERROR:', e);
  if (check && result.errors.length === 0) {
    console.error(
      'DRIFT: projections out of sync',
      JSON.stringify({ created: result.created, updated: result.updated, pruned: result.pruned }),
    );
  }
  process.exit(1);
}
console.log(
  JSON.stringify(
    { ok: result.ok, inSync: result.inSync, created: result.created, updated: result.updated, pruned: result.pruned },
    null,
    2,
  ),
);
