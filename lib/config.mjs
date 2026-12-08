import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BusError } from './errors.mjs';
import { NEVER_RECORD_MARKERS, DEFAULT_GATE_MARKERS, DEFAULT_MARKERS, DEFAULT_RECEIPT_MARKERS, DEFAULT_RECORD_MARKERS, DEFAULT_URGENT_MARKERS } from './markers.mjs';
import { validateRules } from './enroll-auto.mjs';
import { deepMerge, dropUnsafeKeys, expandHome, isPlainObject } from './util.mjs';

/**
 * Configuration comes from files the user owns. Every programme value (agent names, thread
 * keys, the allowlist, quiet hours, queue paths) lives here; none is in the code.
 *
 * Layers, later wins (objects merge, lists and values replace):
 *   1. built-in defaults
 *   2. the user file: $AGENT_BUS_CONFIG, else $XDG_CONFIG_HOME/agent-bus/config.json,
 *      else ~/.config/agent-bus/config.json
 *   3. `.agent-bus.json` in the working folder and each parent, outermost first
 *      (skipped when AGENT_BUS_NO_PROJECT_CONFIG=1: treat the file like a repository's .envrc)
 *   4. environment: AGENT_BUS_AGENT, AGENT_BUS_ROOT
 *
 * A `registry_file` (default: registry.json beside the user file, if present) is merged under
 * the inline `registry`.
 */
export const PROJECT_FILE = '.agent-bus.json';

export function defaultConfigPath(env = process.env) {
  if (env.AGENT_BUS_CONFIG) return expandHome(env.AGENT_BUS_CONFIG);
  const base = env.XDG_CONFIG_HOME ? expandHome(env.XDG_CONFIG_HOME) : path.join(os.homedir(), '.config');
  return path.join(base, 'agent-bus', 'config.json');
}

export function defaultRoot(env = process.env) {
  if (env.AGENT_BUS_ROOT) return expandHome(env.AGENT_BUS_ROOT);
  const base = env.XDG_STATE_HOME ? expandHome(env.XDG_STATE_HOME) : path.join(os.homedir(), '.local', 'state');
  return path.join(base, 'agent-bus');
}

export const DEFAULTS = Object.freeze({
  agent: null,
  root: null, // filled from defaultRoot
  routes: ['local'],
  adapters: { local: { type: 'local' } },
  markers: [...DEFAULT_MARKERS],
  gate_markers: [...DEFAULT_GATE_MARKERS],
  urgent_markers: [...DEFAULT_URGENT_MARKERS],
  receipt_markers: [...DEFAULT_RECEIPT_MARKERS], // an agent's markers that `watch --auto-receipt` answers with an ACK (a person's messages always get one)
  limits: { max_body_bytes: 16384 },
  ttl_defaults: {}, // marker -> seconds: the answer deadline given to a needs=answer message sent with no --ttl (e.g. { "QUESTION": 600 }). User config only
  record: { markers: [...DEFAULT_RECORD_MARKERS], queue_dir: null, ticket_pattern: '^[A-Z][A-Z0-9]+-[0-9]+$' },
  registry: { agents: {}, roles: {} }, // `approvers` (a list of ids) is read from here too; no default here, so a registry file's list is not overwritten
  registry_file: null,
  enroll: { to: null, replace_after_s: null, max_blob_bytes: 3000, default_may_send: ['ACK', 'QUESTION', 'ANSWER', 'PROGRESS', 'EVIDENCE', 'BLOCKED'] },
  rooms: {
    adapters: null, // null: the same adapters as `routes`
    create_by: '*',
    admins: [],
    name_prefix: '',
    name_pattern: '^[a-z0-9][a-z0-9-]{0,79}$',
    max_open: 20,
    private_by_default: true,
    archive_on_markers: [],
    max_idle_hours: null,
  },
  digest: { markers: [], interval_minutes: 15 }, // reserved: batching is not built yet
  poll_ms: 500,
});

const PATH_KEYS = [['root'], ['registry_file'], ['record', 'queue_dir']];

function resolvePaths(obj, baseDir) {
  const out = structuredClone(obj);
  const fix = (v) => (typeof v === 'string' ? path.resolve(baseDir, expandHome(v)) : v);
  for (const keys of PATH_KEYS) {
    let o = out;
    for (const k of keys.slice(0, -1)) o = isPlainObject(o) ? o[k] : undefined;
    if (isPlainObject(o) && keys.at(-1) in o) o[keys.at(-1)] = fix(o[keys.at(-1)]);
  }
  for (const a of Object.values(out.adapters ?? {})) if (isPlainObject(a) && typeof a.root === 'string') a.root = fix(a.root);
  return out;
}

function readConfigFile(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw new BusError('bad_config', `cannot read ${file}: ${err.message}`);
  }
  try {
    const parsed = JSON.parse(text);
    if (!isPlainObject(parsed)) throw new Error('top level must be an object');
    return resolvePaths(dropUnsafeKeys(parsed), path.dirname(file));
  } catch (err) {
    throw new BusError('bad_config', `${file} is not valid: ${err.message}`);
  }
}

/**
 * What a project .agent-bus.json MAY set: an allow-list, because a repository you cloned is untrusted
 * (like a .envrc). Everything else is dropped from the project layer: who anyone is (agent, registry,
 * adapters' users and human_to), what they may do, where state lives (root, queue_dir, adapter roots),
 * where tokens go (api_base) and anything else that changes behaviour (routes, markers, record settings).
 * Those come only from the user's own config file and the registry.json beside it.
 * Each entry is a path and the type its value must have; a value of another type is dropped.
 */
export const PROJECT_ALLOWED = Object.freeze([
  [['poll_ms'], 'number'],
  [['limits', 'max_body_bytes'], 'number'],
  [['rooms', 'max_open'], 'number'],
  [['rooms', 'private_by_default'], 'boolean'],
  [['rooms', 'name_prefix'], 'string'],
]);

const isAllowedPath = (p) => PROJECT_ALLOWED.some(([a]) => a.join('.') === p);
const isAllowedPrefix = (p) => PROJECT_ALLOWED.some(([a]) => a.join('.').startsWith(`${p}.`));

/**
 * Reduce a parsed project layer to the allow-list. Returns { kept, ignored }: `ignored` lists the dotted
 * names of what was dropped (key names only, never values; adapters are listed as adapters.<name>.<key>).
 */
export function filterProjectLayer(layer) {
  const kept = {};
  const ignored = [];
  const walk = (obj, prefix, into) => {
    for (const [k, v] of Object.entries(obj)) {
      const p = prefix ? `${prefix}.${k}` : k;
      if (isAllowedPath(p)) {
        const want = PROJECT_ALLOWED.find(([a]) => a.join('.') === p)[1];
        if (typeof v === want && (want !== 'number' || Number.isFinite(v))) into[k] = v; else ignored.push(p);
      } else if (isAllowedPrefix(p) && isPlainObject(v)) {
        into[k] = {};
        walk(v, p, into[k]);
      } else if (p === 'adapters' && isPlainObject(v)) {
        for (const [n, a] of Object.entries(v)) {
          if (isPlainObject(a) && Object.keys(a).length) for (const key of Object.keys(a)) ignored.push(`adapters.${n}.${key}`);
          else ignored.push(`adapters.${n}`);
        }
      } else ignored.push(p);
    }
  };
  walk(layer, '', kept);
  return { kept, ignored };
}

export function findProjectFiles(cwd) {
  const found = [];
  let dir = path.resolve(cwd);
  for (;;) {
    const f = path.join(dir, PROJECT_FILE);
    if (fs.existsSync(f)) found.unshift(f);
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return found;
}

/** Load and merge every layer. Returns { config, sources }. */
export function loadConfig({ cwd = process.cwd(), env = process.env } = {}) {
  const sources = [];
  const projectFiles = [];
  const projectIgnored = [];
  let cfg = structuredClone(DEFAULTS);
  const userFile = defaultConfigPath(env);
  const user = readConfigFile(userFile);
  if (user) { cfg = deepMerge(cfg, user); sources.push(userFile); }
  if (env.AGENT_BUS_NO_PROJECT_CONFIG !== '1') {
    for (const f of findProjectFiles(cwd)) {
      if (path.resolve(f) === path.resolve(userFile)) continue;
      const layer = readConfigFile(f);
      if (layer) {
        // A project file is like a repository's .envrc: it never says who anyone is or what they may do. Identity and policy
        // come only from the user's own files (see PROJECT_ALLOWED). What was ignored is recorded, by key, for `doctor`.
        const { kept, ignored: keys } = filterProjectLayer(layer);
        cfg = deepMerge(cfg, kept);
        sources.push(f);
        projectFiles.push(f);
        if (keys.length) projectIgnored.push({ file: f, keys });
      }
    }
  }
  if (env.AGENT_BUS_AGENT) cfg.agent = env.AGENT_BUS_AGENT;
  if (env.AGENT_BUS_ROOT) cfg.root = defaultRoot(env);
  cfg.root = cfg.root ?? defaultRoot(env);
  cfg.record.queue_dir = cfg.record.queue_dir ?? path.join(cfg.root, 'records');

  const regFile = cfg.registry_file ?? path.join(path.dirname(userFile), 'registry.json');
  const reg = readConfigFile(regFile);
  if (reg) {
    cfg.registry = deepMerge(reg, cfg.registry);
    sources.push(regFile);
  } else if (cfg.registry_file) {
    throw new BusError('bad_config', `registry_file ${cfg.registry_file} does not exist`);
  }
  cfg.registry = { agents: {}, roles: {}, approvers: [], ...cfg.registry };
  cfg.project_ignored = projectIgnored; // [{ file, keys }]: identity and policy keys a project file set and the loader dropped (key names only)
  cfg.project_files = projectFiles; // automatic approval refuses to run while any project file shaped this config (see enroll.mjs)
  validateConfig(cfg);
  return { config: cfg, sources };
}

export function validateConfig(cfg) {
  const bad = (m) => { throw new BusError('bad_config', m); };
  if (cfg.agent !== null && !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(cfg.agent)) bad(`agent "${cfg.agent}" is not a valid agent id`);
  if (!Array.isArray(cfg.routes) || cfg.routes.length === 0) bad('routes must be a non-empty list of adapter names');
  for (const r of cfg.routes) if (!cfg.adapters[r]) bad(`route "${r}" has no entry under adapters`);
  if (!Array.isArray(cfg.markers)) bad('markers must be a list');
  if (!isPlainObject(cfg.ttl_defaults) || !Object.values(cfg.ttl_defaults).every((v) => Number.isInteger(v) && v > 0)) bad('ttl_defaults must be an object of marker -> a positive whole number of seconds');
  if (!Array.isArray(cfg.receipt_markers) || !cfg.receipt_markers.every((m) => typeof m === 'string')) bad('receipt_markers must be a list of markers');
  if (!isPlainObject(cfg.registry.agents)) bad('registry.agents must be an object');
  for (const [id, a] of Object.entries(cfg.registry.agents)) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(id)) bad(`registry agent id "${id}" is not valid`);
    const ms = a.may_send;
    if (ms !== undefined && ms !== '*' && !Array.isArray(ms)) bad(`registry.agents.${id}.may_send must be "*" or a list`);
  }
  if (!Array.isArray(cfg.registry.approvers) || !cfg.registry.approvers.every((a) => typeof a === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(a))) bad('registry.approvers must be a list of agent ids');
  for (const m of NEVER_RECORD_MARKERS) if (cfg.record.markers.includes(m)) bad(`record.markers may not include ${m}: it carries a sealed credential and is never mirrored to a ticket`);
  const hold = cfg.enroll?.replace_after_s;
  if (hold !== undefined && hold !== null && !(Number.isInteger(hold) && hold >= 0 && hold <= 86_400)) bad('enroll.replace_after_s must be null or a whole number of seconds from 0 to 86400');
  validateRules(cfg.registry.auto_approve);
  try { new RegExp(cfg.rooms.name_pattern); new RegExp(cfg.record.ticket_pattern); } catch (err) { bad(`bad pattern: ${err.message}`); }
  return cfg;
}

export const SAMPLE_CONFIG = {
  agent: 'agent-a',
  routes: ['local'],
  record: { markers: [...DEFAULT_RECORD_MARKERS], ticket_pattern: '^[A-Z][A-Z0-9]+-[0-9]+$' },
  rooms: { create_by: '*', name_prefix: 'work', max_open: 20, private_by_default: true, archive_on_markers: ['MERGED'] },
  registry: {
    roles: { coordinator: 'agent-a' },
    agents: {
      'agent-a': { may_send: '*' },
      'agent-b': {
        may_send: ['ACK', 'PROGRESS', 'QUESTION', 'ANSWER', 'EVIDENCE', 'HANDBACK', 'BLOCKED', 'READY'],
        hours: { tz: 'UTC', days: [1, 2, 3, 4, 5], start: '09:00', end: '17:00' },
      },
    },
  },
};
