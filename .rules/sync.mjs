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
    }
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


// Repository & global config, canonical rule discovery, and safe path utilities.





const RULES_DIR_NAME = '.rules';
const CONFIG_FILE_NAME = 'config.json';
const LOCAL_CONFIG_FILE_NAME = 'local.json';
const MANIFEST_FILE_NAME = '.manifest.json';
const HUB_LOCK_FILE_NAME = 'hub-lock.json';
const HUB_SUBDIR_NAME = 'hub';

const PLUGIN_VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version || '0.2.0';
  } catch {
    return '0.2.0';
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
  version: 2,
  initialized: true,
  scope: 'project',
  harnesses: ['claude', 'codex', 'antigravity'],
  agentsMdMode: 'generated', // 'generated' | 'managed-section'
  claudeOnDemand: 'skill', // 'skill' | 'index-only'
  claudeManual: 'skill', // 'skill' | 'index-only'
  codexIndex: true,
  budgets: DEFAULT_BUDGETS,
});

const DEFAULT_GLOBAL_CONFIG = Object.freeze({
  version: 2,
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
  sub.packs = Array.isArray(raw.packs) ? raw.packs.map(String) : [];
  sub.include = Array.isArray(raw.include) ? raw.include.map(String) : [];
  sub.exclude = Array.isArray(raw.exclude) ? raw.exclude.map(String) : [];
  return sub;
}

function normalizeConfig(raw = {}) {
  const merged = {
    ...DEFAULT_CONFIG,
    ...raw,
    version: raw.version ?? 2,
    initialized: raw.initialized !== false,
    scope: raw.scope || 'project',
    budgets: {
      ...DEFAULT_BUDGETS,
      ...(raw.budgets && typeof raw.budgets === 'object' ? raw.budgets : {}),
    },
  };
  if (raw.hub !== undefined) {
    merged.hub = normalizeHubSubscription(raw.hub);
  }
  return merged;
}

function validateConfig(cfg) {
  const errors = [];
  if (!cfg || typeof cfg !== 'object') {
    return ['Config must be a JSON object'];
  }
  if (![1, 2].includes(cfg.version)) {
    errors.push(`Unsupported config version "${cfg.version}" (expected 1 or 2)`);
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
  if (cfg.hub !== undefined) {
    if (!cfg.hub || typeof cfg.hub !== 'object') {
      errors.push('"hub" must be an object when present');
    } else if (cfg.hub.enabled !== false && !cfg.hub.name && !cfg.hub.path && !cfg.hub.remote) {
      errors.push('"hub" subscription requires at least one of "name", "path", or "remote"');
    }
  }
  return errors;
}

function loadConfig(repoRoot) {
  const file = configPath(repoRoot);
  if (!fs.existsSync(file)) {
    return { exists: false, config: normalizeConfig({ initialized: false }), errors: [] };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const config = normalizeConfig(parsed);
    const errors = validateConfig(config);
    return { exists: true, config, errors };
  } catch (err) {
    return {
      exists: true,
      config: normalizeConfig({ initialized: false }),
      errors: [`Failed to parse ${RULES_DIR_NAME}/${CONFIG_FILE_NAME}: ${err.message}`],
    };
  }
}

function saveProjectConfig(repoRoot, cfg) {
  const file = configPath(repoRoot);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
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
  if (!fs.existsSync(file)) return { exists: false, data: {} };
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { exists: true, data: data && typeof data === 'object' ? data : {} };
  } catch {
    return { exists: true, data: {} };
  }
}

function saveProjectLocalConfig(repoRoot, data) {
  ensureRulesGitignore(repoRoot);
  const file = localConfigPath(repoRoot);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

function normalizeGlobalConfig(raw = {}) {
  const rawGlobal = raw.global && typeof raw.global === 'object' ? raw.global : {};
  const globalSection = {
    ...DEFAULT_GLOBAL_CONFIG.global,
    ...rawGlobal,
    budgets: {
      ...DEFAULT_BUDGETS,
      ...(rawGlobal.budgets && typeof rawGlobal.budgets === 'object' ? rawGlobal.budgets : {}),
    },
  };
  if (rawGlobal.hub !== undefined) {
    globalSection.hub = normalizeHubSubscription(rawGlobal.hub);
  }
  return {
    version: raw.version ?? 2,
    initialized: Boolean(raw.initialized),
    ...(raw.initializedAt ? { initializedAt: raw.initializedAt } : {}),
    ...(raw.pluginVersion ? { pluginVersion: raw.pluginVersion } : {}),
    defaultHarnesses: Array.isArray(raw.defaultHarnesses)
      ? raw.defaultHarnesses.filter((h) => VALID_HARNESSES.includes(h))
      : [...DEFAULT_GLOBAL_CONFIG.defaultHarnesses],
    global: globalSection,
    hubs: raw.hubs && typeof raw.hubs === 'object' ? { ...raw.hubs } : {},
    defaultHub: raw.defaultHub ?? null,
  };
}

function loadGlobalConfig(env = process.env) {
  const file = globalConfigPath(env);
  if (!fs.existsSync(file)) {
    return { exists: false, path: file, config: normalizeGlobalConfig({}), errors: [] };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { exists: true, path: file, config: normalizeGlobalConfig(parsed), errors: [] };
  } catch (err) {
    return {
      exists: true,
      path: file,
      config: normalizeGlobalConfig({}),
      errors: [`Failed to parse ${file}: ${err.message}`],
    };
  }
}

function saveGlobalConfig(cfg, env = process.env) {
  const file = globalConfigPath(env);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const normalized = normalizeGlobalConfig(cfg);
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
    const slug = parsed.data.id || slugFromRelPath(relPath);
    return {
      relPath,
      sourcePath: `${sourcePrefix}/${relPath}`,
      absPath,
      slug,
      fromHub: isHubRuleRelPath(relPath),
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

/**
 * Validate a list of parsed rules and resolve local overrides over pulled `hub/` rules.
 * Local rules may override a hub rule via `overrides: "hub/<name>/<path>"` or by declaring the same `id` / slug.
 */
function resolveValidRulesWithOverrides(rules) {
  const errors = [];
  const warnings = [];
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

  const localRules = parsedValid.filter((r) => !isHubRuleRelPath(r.relPath));
  const hubRules = parsedValid.filter((r) => isHubRuleRelPath(r.relPath));

  // Detect collisions within local rules and collect explicit override targets
  const localSlugs = new Map();
  const explicitOverrideTargets = new Map(); // normalized hub relPath -> localRule
  const keptLocal = [];

  for (const rule of localRules) {
    if (localSlugs.has(rule.slug)) {
      errors.push(
        `${rule.sourcePath}: slug "${rule.slug}" collides with ${localSlugs.get(rule.slug)} (set a unique "id" or rename the file)`,
      );
      continue;
    }
    localSlugs.set(rule.slug, rule.sourcePath);
    keptLocal.push(rule);
    if (typeof rule.frontmatter.overrides === 'string' && rule.frontmatter.overrides.trim()) {
      let target = toPosix(rule.frontmatter.overrides.trim()).replace(/^\/+/, '');
      if (target.startsWith(`${RULES_DIR_NAME}/`)) target = target.slice(RULES_DIR_NAME.length + 1);
      explicitOverrideTargets.set(target, rule);
    }
  }

  // Filter hub rules: drop any explicitly overridden or slug-overridden by a local rule
  const hubSlugs = new Map();
  const keptHub = [];
  const overrides = [];

  for (const hRule of hubRules) {
    const explicitLocal = explicitOverrideTargets.get(hRule.relPath);
    if (explicitLocal) {
      overrides.push({ overridden: hRule.sourcePath, by: explicitLocal.sourcePath, reason: 'explicit overrides' });
      continue;
    }
    if (localSlugs.has(hRule.slug)) {
      overrides.push({ overridden: hRule.sourcePath, by: localSlugs.get(hRule.slug), reason: 'matching slug/id' });
      continue;
    }
    if (hubSlugs.has(hRule.slug)) {
      errors.push(
        `${hRule.sourcePath}: hub rule slug "${hRule.slug}" collides with ${hubSlugs.get(hRule.slug)} (exclude one or assign unique ids)`,
      );
      continue;
    }
    hubSlugs.set(hRule.slug, hRule.sourcePath);
    keptHub.push(hRule);
  }

  // Warn if an explicit `overrides` points to a non-existent hub rule
  const hubRelSet = new Set(hubRules.map((h) => h.relPath));
  for (const [target, localRule] of explicitOverrideTargets.entries()) {
    if (!hubRelSet.has(target)) {
      warnings.push(`${localRule.sourcePath}: "overrides" target "${target}" does not match any pulled hub rule`);
    }
  }

  return {
    validRules: [...keptHub, ...keptLocal],
    overrides,
    errors,
    warnings,
  };
}

// Pure planning step: compute every desired output projection from `.rules/` without touching disk.
function planProjections(repoRoot) {
  const root = path.resolve(repoRoot);
  const { exists: configExists, config, errors: configErrors } = loadConfig(root);
  const rules = loadCanonicalRules(root);
  const resolved = resolveValidRulesWithOverrides(rules);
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
    config,
    rules,
    validRules,
    overrides: resolved.overrides,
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

// Initialize `.rules/` in a repository with v2 config & starter core rule (if none exist), then sync.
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
    version: 2,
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
  { name, mode, description, paths, harnesses, priority, id, overrides, body, sync = true, force = false },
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
    keyOrder: ['id', 'description', 'mode', 'paths', 'harnesses', 'priority', 'overrides'],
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
