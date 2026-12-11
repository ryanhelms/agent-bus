import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { BusError } from './errors.mjs';
import { readJson, writeJsonAtomic } from './util.mjs';
import { withFileLock } from './file-lock.mjs';
import { discoverHarnessesViaSpi } from './spi-port.mjs';

export const hash = (s) => createHash('sha256').update(s).digest('hex');

export const slug = (value) =>
  String(value ?? '')
    .normalize('NFKD')
    .toLowerCase()
    .replace(/\p{M}/gu, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 52)
    .replace(/-$/, '');

const HOST_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

function firstEnvValue(env, keys) {
  for (const key of keys) {
    const val = env?.[key];
    if (typeof val === 'string' && val.length > 0) return val;
  }
  return undefined;
}

// Codex may omit the title from SessionStart. The host's dedicated title
// index contains no transcript. Match only the caller's native thread ID and
// prefer its most recent rename. A missing or large old index is optional.
function codexTitle(session, env) {
  if (typeof session !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(session)) return;
  const home = env.CODEX_HOME ?? (env.HOME && path.join(env.HOME, '.codex'));
  if (!home || !path.isAbsolute(home)) return;
  let fd;
  try {
    fd = fs.openSync(
      path.join(home, 'session_index.jsonl'),
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0),
    );
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return;
    const limit = Math.max(0, stat.size - 8 * 1024 * 1024);
    let end = stat.size;
    let carry = Buffer.alloc(0);
    while (end > limit) {
      const start = Math.max(limit, end - 32768);
      const block = Buffer.alloc(end - start);
      fs.readSync(fd, block, 0, block.length, start);
      const chunk = Buffer.concat([block, carry]);
      const split = chunk.indexOf(10);
      // A line larger than this chunk is never a normal host title record.
      const boundary = start === 0 ? 0 : split === -1 ? chunk.length : split + 1;
      const lines = chunk.subarray(boundary).toString('utf8').split('\n');
      for (let n = lines.length - 1; n >= 0; n--) {
        if (!lines[n].includes(session)) continue;
        try {
          const item = JSON.parse(lines[n]);
          if (item.id === session && typeof item.thread_name === 'string' && item.thread_name.length <= 256) {
            return item.thread_name;
          }
        } catch {}
      }
      carry = boundary < 65536 ? chunk.subarray(0, boundary) : Buffer.alloc(0);
      end = start;
    }
  } catch {} finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function repoRoot(cwd) {
  let p = cwd;
  for (;;) {
    try {
      const st = fs.lstatSync(path.join(p, '.git'));
      if (st.isDirectory() || st.isFile()) return p;
    } catch (err) {
      if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') break;
    }
    const up = path.dirname(p);
    if (up === p) break;
    p = up;
  }
  return '';
}

let cachedAncestorsPpid = null;
let cachedAncestors = null;

const freezeStringList = (list = []) => Object.freeze([...list]);

const freezeConfigDirs = (dirs = []) => Object.freeze(
  dirs.map((entry) => Object.freeze({
    homeEnv: entry.homeEnv,
    defaultParts: freezeStringList(entry.defaultParts),
    layouts: freezeStringList(entry.layouts),
  })),
);

function freezeAdapter(descriptor) {
  return Object.freeze({
    ...descriptor,
    aliases: freezeStringList(descriptor.aliases),
    envSessionKeys: freezeStringList(descriptor.envSessionKeys),
    envTitleKeys: freezeStringList(descriptor.envTitleKeys),
    metaSessionKeys: freezeStringList(descriptor.metaSessionKeys),
    envVars: freezeStringList(descriptor.envVars),
    pluginRootEnvVars: freezeStringList(descriptor.pluginRootEnvVars),
    configDirs: freezeConfigDirs(descriptor.configDirs),
  });
}

/**
 * Declarative Harness Adapters (GoF Adapter) — Single Source of Truth.
 *
 * Maps built-in host harnesses (`claude`, `codex`, `antigravity`, `cursor`,
 * `opencode`, `gemini`) and arbitrary slug-safe `AGENT_BUS_HOST` values behind
 * one uniform contract for startup hooks, session ID/title discovery, launcher
 * config paths, MCP manifest env_vars derivation, process ancestry, and MCP hints.
 */
export const HARNESS_ADAPTERS = Object.freeze({
  claude: freezeAdapter({
    id: 'claude',
    aliases: ['claude-code'],
    envSessionKeys: ['CLAUDE_CODE_SESSION_ID', 'CLAUDE_SESSION_ID'],
    envTitleKeys: ['CLAUDE_CODE_SESSION_NAME'],
    metaSessionKeys: ['claude/session-id', 'claude/sessionId'],
    envVars: ['CLAUDE_CODE_SESSION_ID', 'CLAUDE_SESSION_ID', 'CLAUDE_CODE_SESSION_NAME', 'CLAUDE_CONFIG_DIR'],
    pluginRootEnvVars: ['CLAUDE_PLUGIN_ROOT'],
    configDirs: [{ homeEnv: 'CLAUDE_CONFIG_DIR', defaultParts: ['.claude'], layouts: ['cache', 'direct'] }],
    mcpClientPattern: /^(?:claude[-_ ]code|claude[-_ ]cli|claude[-_ ]ai)$/,
    processPattern: /^claude(?:-code)?$/,
    sessionFromEvent: (event) => event?.session_id,
    titleFromEvent: (event) => event?.session_title ?? event?.session_name,
    persistSessionEnv({ session, env, pinned }) {
      if (!pinned && env?.CLAUDE_ENV_FILE && /^[A-Za-z0-9._:-]{1,256}$/.test(session)) {
        fs.appendFileSync(
          env.CLAUDE_ENV_FILE,
          `\nexport AGENT_BUS_HOST=claude\nexport AGENT_BUS_SESSION_ID='${session}'\n`,
        );
      }
    },
  }),
  codex: freezeAdapter({
    id: 'codex',
    aliases: ['codex-cli'],
    envSessionKeys: ['CODEX_THREAD_ID'],
    envTitleKeys: [],
    metaSessionKeys: ['codex/thread-id', 'codex/threadId'],
    envVars: ['CODEX_HOME', 'CODEX_THREAD_ID'],
    pluginRootEnvVars: ['CODEX_PLUGIN_ROOT'],
    configDirs: [{ homeEnv: 'CODEX_HOME', defaultParts: ['.codex'], layouts: ['cache', 'direct'] }],
    mcpClientPattern: /^(?:codex|codex[-_ ](?:cli|mcp[-_ ]client))$/,
    processPattern: /^codex(?:-cli)?$/,
    resolveTitle: (session, env) => codexTitle(session, env),
    sessionFromEvent: (event) => event?.session_id ?? event?.thread_id,
    titleFromEvent: (event) => event?.session_title ?? event?.session_name ?? event?.thread_title,
  }),
  antigravity: freezeAdapter({
    id: 'antigravity',
    aliases: ['agy'],
    envSessionKeys: ['ANTIGRAVITY_CONVERSATION_ID'],
    envTitleKeys: ['ANTIGRAVITY_CONVERSATION_TITLE'],
    metaSessionKeys: ['antigravity/conversation-id', 'antigravity/conversationId'],
    envVars: ['ANTIGRAVITY_CONVERSATION_ID', 'ANTIGRAVITY_CONVERSATION_TITLE', 'GEMINI_CONFIG_DIR'],
    pluginRootEnvVars: ['ANTIGRAVITY_PLUGIN_ROOT'],
    configDirs: [{ homeEnv: 'GEMINI_CONFIG_DIR', defaultParts: ['.gemini', 'config'], layouts: ['direct', 'config-direct', 'cache'] }],
    mcpClientPattern: /^antigravity(?:[-_ ](?:cli|mcp[-_ ]client))?$/,
    processPattern: /^antigravity$/,
    sessionFromEvent: (event) => event?.conversation_id ?? event?.session_id,
    titleFromEvent: (event) => event?.conversation_title ?? event?.session_title ?? event?.session_name,
  }),
  cursor: freezeAdapter({
    id: 'cursor',
    aliases: ['cursor-ide', 'cursor-agent'],
    envSessionKeys: ['CURSOR_SESSION_ID', 'CURSOR_CHAT_ID'],
    envTitleKeys: ['CURSOR_SESSION_TITLE'],
    metaSessionKeys: ['cursor/session-id', 'cursor/sessionId', 'cursor/chat-id'],
    envVars: ['CURSOR_SESSION_ID', 'CURSOR_CHAT_ID', 'CURSOR_SESSION_TITLE', 'CURSOR_CONFIG_DIR'],
    pluginRootEnvVars: ['CURSOR_PLUGIN_ROOT'],
    configDirs: [{ homeEnv: 'CURSOR_CONFIG_DIR', defaultParts: ['.cursor'], layouts: ['direct', 'cache'] }],
    mcpClientPattern: /^cursor(?:[-_ ](?:ide|cli|agent|mcp[-_ ]client))?$/,
    processPattern: /^cursor(?:-agent)?$/,
    sessionFromEvent: (event) => event?.session_id ?? event?.chat_id ?? event?.conversation_id,
    titleFromEvent: (event) => event?.session_title ?? event?.session_name ?? event?.chat_title,
  }),
  opencode: freezeAdapter({
    id: 'opencode',
    aliases: ['open-code'],
    envSessionKeys: ['OPENCODE_SESSION_ID'],
    envTitleKeys: ['OPENCODE_SESSION_TITLE'],
    metaSessionKeys: ['opencode/session-id', 'opencode/sessionId'],
    envVars: ['OPENCODE_SESSION_ID', 'OPENCODE_SESSION_TITLE', 'OPENCODE_CONFIG_DIR', 'XDG_DATA_HOME'],
    pluginRootEnvVars: ['OPENCODE_PLUGIN_ROOT'],
    configDirs: [
      { homeEnv: 'OPENCODE_CONFIG_DIR', defaultParts: ['.opencode'], layouts: ['direct', 'cache'] },
      { homeEnv: 'XDG_DATA_HOME', defaultParts: ['.local', 'share'], layouts: ['opencode-direct', 'direct'] },
    ],
    mcpClientPattern: /^open[-_ ]?code(?:[-_ ](?:cli|mcp[-_ ]client))?$/,
    processPattern: /^opencode$/,
    sessionFromEvent: (event) => event?.session_id ?? event?.conversation_id,
    titleFromEvent: (event) => event?.session_title ?? event?.session_name,
  }),
  gemini: freezeAdapter({
    id: 'gemini',
    aliases: ['gemini-cli'],
    envSessionKeys: ['GEMINI_SESSION_ID'],
    envTitleKeys: ['GEMINI_SESSION_TITLE'],
    metaSessionKeys: ['gemini/session-id', 'gemini/sessionId'],
    envVars: ['GEMINI_SESSION_ID', 'GEMINI_SESSION_TITLE', 'GEMINI_CONFIG_DIR'],
    pluginRootEnvVars: ['GEMINI_PLUGIN_ROOT'],
    configDirs: [{ homeEnv: 'GEMINI_CONFIG_DIR', defaultParts: ['.gemini', 'config'], layouts: ['direct', 'config-direct', 'cache'] }],
    mcpClientPattern: /^gemini(?:[-_ ](?:cli|code|mcp[-_ ]client))?$/,
    processPattern: /^gemini(?:-cli)?$/,
    sessionFromEvent: (event) => event?.session_id ?? event?.conversation_id,
    titleFromEvent: (event) => event?.session_title ?? event?.session_name,
  }),
});

/**
 * Validate a harness adapter descriptor against the declarative contract.
 */
export function checkHarnessAdapter(descriptor) {
  if (!descriptor || typeof descriptor !== 'object' || Array.isArray(descriptor)) {
    throw new BusError('bad_config', 'Harness adapter descriptor must be a plain object');
  }
  if (typeof descriptor.id !== 'string' || !HOST_RE.test(descriptor.id) || descriptor.id === 'cli') {
    throw new BusError('bad_config', `Harness adapter id "${String(descriptor.id)}" must be a valid non-cli host slug`);
  }
  for (const key of ['aliases', 'envSessionKeys', 'envTitleKeys', 'metaSessionKeys', 'envVars', 'pluginRootEnvVars']) {
    const val = descriptor[key];
    if (val !== undefined && (!Array.isArray(val) || val.some((item) => typeof item !== 'string' || !item.trim()))) {
      throw new BusError('bad_config', `Harness adapter "${descriptor.id}".${key} must be an array of non-empty strings`);
    }
  }
  if (descriptor.configDirs !== undefined) {
    if (!Array.isArray(descriptor.configDirs)) {
      throw new BusError('bad_config', `Harness adapter "${descriptor.id}".configDirs must be an array`);
    }
    for (const dir of descriptor.configDirs) {
      if (!dir || typeof dir !== 'object' || typeof dir.homeEnv !== 'string' || !Array.isArray(dir.defaultParts) || !Array.isArray(dir.layouts)) {
        throw new BusError('bad_config', `Harness adapter "${descriptor.id}".configDirs entries require homeEnv, defaultParts, and layouts`);
      }
    }
  }
  if (descriptor.mcpClientPattern !== undefined && !(descriptor.mcpClientPattern instanceof RegExp)) {
    throw new BusError('bad_config', `Harness adapter "${descriptor.id}".mcpClientPattern must be a RegExp`);
  }
  if (descriptor.processPattern !== undefined && !(descriptor.processPattern instanceof RegExp)) {
    throw new BusError('bad_config', `Harness adapter "${descriptor.id}".processPattern must be a RegExp`);
  }
  for (const fnKey of ['sessionFromEvent', 'titleFromEvent']) {
    if (typeof descriptor[fnKey] !== 'function') {
      throw new BusError('bad_config', `Harness adapter "${descriptor.id}" must implement ${fnKey}()`);
    }
  }
  if (descriptor.resolveTitle !== undefined && typeof descriptor.resolveTitle !== 'function') {
    throw new BusError('bad_config', `Harness adapter "${descriptor.id}".resolveTitle must be a function`);
  }
  if (descriptor.persistSessionEnv !== undefined && typeof descriptor.persistSessionEnv !== 'function') {
    throw new BusError('bad_config', `Harness adapter "${descriptor.id}".persistSessionEnv must be a function`);
  }
  return freezeAdapter(descriptor);
}

/**
 * Collect deduplicated environment variable names declared across a harness adapter table.
 */
export function collectHarnessEnvVars(adapters = HARNESS_ADAPTERS, { includeSession = true, includePluginRoots = true } = {}) {
  const seen = new Set();
  const out = [];
  const push = (name) => {
    if (typeof name === 'string' && name.trim() && !seen.has(name)) {
      seen.add(name);
      out.push(name);
    }
  };
  const values = adapters && typeof adapters === 'object' ? Object.values(adapters) : [];
  if (includeSession) {
    for (const adapter of values) {
      for (const name of adapter.envVars ?? []) push(name);
      for (const name of adapter.envSessionKeys ?? []) push(name);
      for (const name of adapter.envTitleKeys ?? []) push(name);
    }
  }
  if (includePluginRoots) {
    for (const adapter of values) {
      for (const name of adapter.pluginRootEnvVars ?? []) push(name);
    }
  }
  return out;
}

/**
 * Return a new immutable harness adapter map with `descriptor` overlaid (never mutates HARNESS_ADAPTERS).
 */
export function registerHarnessAdapter(descriptor, base = HARNESS_ADAPTERS) {
  const checked = checkHarnessAdapter(descriptor);
  return Object.freeze({ ...base, [checked.id]: checked });
}

/**
 * Create a scoped immutable harness adapter registry overlaying optional custom descriptors
 * onto the built-in `HARNESS_ADAPTERS`.
 */
export function createHarnessRegistry(extraAdapters = {}) {
  let table = { ...HARNESS_ADAPTERS };
  if (Array.isArray(extraAdapters)) {
    for (const item of extraAdapters) {
      const checked = checkHarnessAdapter(item);
      table[checked.id] = checked;
    }
  } else if (extraAdapters && typeof extraAdapters === 'object') {
    for (const [key, item] of Object.entries(extraAdapters)) {
      const checked = checkHarnessAdapter(item?.id ? item : { ...item, id: key });
      table[checked.id] = checked;
    }
  }
  table = Object.freeze(table);
  return Object.freeze({
    adapters: table,
    list: () => Object.values(table),
    has: (host) => {
      const id = normalizedHost(host, table);
      return Boolean(id && Object.hasOwn(table, id));
    },
    normalize: (host) => normalizedHost(host, table),
    resolve: (host) => resolveHarnessAdapter(host, table),
    collectEnvVars: (opts) => collectHarnessEnvVars(table, opts),
    mcpHostEnvironment: (client, env) => mcpHostEnvironment(client, env, table),
    identityEnvironment: (meta, env) => identityEnvironment(meta, env, table),
    register: (descriptor) => createHarnessRegistry({ ...table, [descriptor?.id]: descriptor }),
  });
}

/**
 * Query harness-discovery@1 SPI first (honoring bindings.json, HARNESS_SPI_HOME, ^1.0.0)
 * with fail-open fallback to built-in HARNESS_ADAPTERS directory probing.
 */
export function detectHarnessesWithSpi({ env = process.env, workspaceRoot = null, scope = 'global' } = {}) {
  return discoverHarnessesViaSpi(
    { env, workspaceRoot, scope },
    () => {
      const home = env.HOME || env.USERPROFILE || os.homedir();
      const detectedIds = [];
      const harnesses = {};
      for (const adapter of Object.values(HARNESS_ADAPTERS)) {
        for (const dirSpec of adapter.configDirs) {
          const cand = env[dirSpec.homeEnv] || (home ? path.join(home, ...dirSpec.defaultParts) : '');
          if (cand && fs.existsSync(cand)) {
            detectedIds.push(adapter.id);
            harnesses[adapter.id] = { id: adapter.id, configDir: cand, adapter: adapter.id, detected: true };
            break;
          }
        }
      }
      return { detectedIds, harnesses };
    },
  );
}

/**
 * Overlay harnesses discovered via harness-discovery@1 SPI onto HARNESS_ADAPTERS.
 * Falls back cleanly to HARNESS_ADAPTERS when zero SPI providers exist.
 */
export function resolveHarnessAdaptersWithSpi({ env = process.env, workspaceRoot = null } = {}) {
  const res = detectHarnessesWithSpi({ env, workspaceRoot, scope: 'global' });
  if (!res.fromSpi || !res.result?.harnesses) {
    return HARNESS_ADAPTERS;
  }
  const merged = { ...HARNESS_ADAPTERS };
  for (const [id, info] of Object.entries(res.result.harnesses)) {
    const norm = String(id).toLowerCase().trim();
    if (!HOST_RE.test(norm) || norm === 'cli' || Object.hasOwn(merged, norm)) continue;
    const cfgDirs = typeof info?.configDir === 'string' && info.configDir.trim()
      ? [{ homeEnv: `${norm.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_CONFIG_DIR`, defaultParts: [info.configDir], layouts: ['direct'] }]
      : [];
    merged[norm] = freezeAdapter({
      id: norm,
      aliases: [],
      envSessionKeys: [`${norm.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_SESSION_ID`],
      envTitleKeys: [],
      metaSessionKeys: [`${norm}/session-id`],
      envVars: [],
      pluginRootEnvVars: [],
      configDirs: cfgDirs,
      sessionFromEvent: (event) => event?.session_id ?? event?.thread_id ?? event?.conversation_id,
      titleFromEvent: (event) => event?.session_title ?? event?.session_name,
    });
  }
  return Object.freeze(merged);
}

export function normalizedHost(h, adapters = HARNESS_ADAPTERS) {
  if (typeof h !== 'string') return null;
  for (const adapter of Object.values(adapters)) {
    if (adapter.id === h || adapter.aliases?.includes(h)) return adapter.id;
  }
  return HOST_RE.test(h) ? h : null;
}

export function resolveHarnessAdapter(host, adapters = HARNESS_ADAPTERS) {
  const id = normalizedHost(host, adapters);
  if (!id) return null;
  if (Object.hasOwn(adapters, id)) return adapters[id];
  return freezeAdapter({
    id,
    aliases: [],
    envSessionKeys: [],
    envTitleKeys: [],
    metaSessionKeys: [],
    envVars: [],
    pluginRootEnvVars: [],
    configDirs: [],
    sessionFromEvent: (event) => event?.session_id ?? event?.thread_id ?? event?.conversation_id,
    titleFromEvent: (event) => event?.session_title ?? event?.session_name ?? event?.thread_title ?? event?.conversation_title,
  });
}

// The MCP process can start before the session hook. Match the actual host
// ancestor on each CLI call. Never bind solely by directory or a reused PID.
// Cache per process.ppid to avoid repeated synchronous /bin/ps spawns in long-lived daemons.
function ancestors() {
  if (process.platform === 'win32') return [];
  if (cachedAncestors !== null && cachedAncestorsPpid === process.ppid) return cachedAncestors;
  let pid = process.ppid;
  const result = [];
  const psEnv = { ...process.env, LC_ALL: 'C', LANG: 'C' };
  const adapters = Object.values(HARNESS_ADAPTERS);
  for (let i = 0; i < 12 && pid > 1; i++) {
    try {
      const line = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'ppid=', '-o', 'lstart=', '-o', 'comm='], {
        encoding: 'utf8',
        timeout: 300,
        env: psEnv,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      const match = /^(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+\d+:\d+:\d+\s+\d{4})\s+(.+)$/.exec(line);
      if (!match) break;
      const program = path.basename(match[3]).toLowerCase();
      const matched = adapters.find((a) => a.processPattern?.test(program));
      if (matched) result.push({ host: matched.id, key: hash(pid + '\0' + match[2] + '\0' + matched.id) });
      pid = Number(match[1]);
    } catch {
      break;
    }
  }
  cachedAncestorsPpid = process.ppid;
  cachedAncestors = result;
  return result;
}

export function launchIdentity({ config, env = process.env, cwd = process.cwd(), host, session, title, repository, hook = false, connection }) {
  try {
    cwd = fs.realpathSync(cwd);
  } catch {
    cwd = path.resolve(cwd);
  }
  const adapters = resolveHarnessAdaptersWithSpi({ env, workspaceRoot: cwd });
  const stateDir = path.join(config.root, 'identity', 'device');
  const suppliedHost = normalizedHost(host ?? env.AGENT_BUS_HOST, adapters);
  const explicitSession = session ?? env.AGENT_BUS_SESSION_ID;
  // Fast path for a plain CLI or an explicitly correlated host. The hook must
  // additionally publish its ancestor binding for MCP clients without an ID.
  const detectedEntries = Object.values(adapters)
    .map((adapter) => [adapter.id, firstEnvValue(env, adapter.envSessionKeys)])
    .filter(([, id]) => Boolean(id));
  const detected = Object.fromEntries(detectedEntries);
  const detectedHost = detectedEntries[0]?.[0] ?? null;
  const correlate = hook || suppliedHost || Boolean(detectedHost) || fs.existsSync(path.join(stateDir, 'hosts'));
  const parents = correlate && suppliedHost !== 'cli' ? ancestors() : [];
  const registered = parents.find((p) => fs.existsSync(path.join(stateDir, 'hosts', p.key + '.json')));
  host = suppliedHost ?? detectedHost ?? registered?.host ?? 'cli';
  const adapter = resolveHarnessAdapter(host, adapters);
  const proc = parents.find((p) => p.host === host);
  session = explicitSession ?? (adapter ? firstEnvValue(env, adapter.envSessionKeys) ?? detected[host] : undefined) ?? null;
  const tag = session ? hash(host + '\0' + session) : null;
  const procFile = proc ? path.join(stateDir, 'hosts', proc.key + '.json') : null;
  if (hook && procFile && tag) {
    withFileLock(procFile + '.lock', () => {
      const ids = readJson(procFile, []);
      if (!ids.includes(tag)) writeJsonAtomic(procFile, [...ids.slice(-3), tag]);
    });
  }
  const linked = procFile ? readJson(procFile, []) : [];
  // If one host instance multiplexes multiple chats, demand its session ID.
  // Picking the newest file here would allow one tab to assume another's inbox.
  const ambiguous = !tag && linked.length > 1;
  const slot = tag ?? (linked.length === 1 ? linked[0] : proc ? hash(host + '\0process\0' + proc.key) : hash(host + '\0cwd\0' + cwd));
  const insideHome = cwd === os.homedir() || cwd === env.HOME;
  const repo = repository ?? env.AGENT_BUS_REPOSITORY ?? (!insideHome && repoRoot(cwd));
  const repoName = typeof repo === 'string' ? slug(path.basename(repo.replace(/\.git\/?$/, ''))) : '';
  const base = insideHome ? 'home' : cwd === path.parse(cwd).root ? 'root' : slug(path.basename(cwd)) || 'session';
  title = title
    ?? env.AGENT_BUS_SESSION_TITLE
    ?? (adapter ? (firstEnvValue(env, adapter.envTitleKeys) ?? adapter.resolveTitle?.(session, env)) : undefined);
  const titleSlug = title ? slug(title) : '';
  const useRepo = Boolean(repoName) && !insideHome;
  const alias = titleSlug || slug((useRepo ? repoName : base) + '-' + host);
  return {
    stateDir,
    host,
    slot,
    standalone: host === 'cli' && !session,
    alias,
    repository: repoName || null,
    source: titleSlug ? 'title' : useRepo ? 'repository' : 'folder',
    hasTitle: Boolean(titleSlug),
    ambiguous,
    connection: hash(connection ?? env.AGENT_BUS_CONNECTION_ID ?? proc?.key ?? slot),
  };
}

// Native MCP metadata is used only as a session hint. It never supplies an
// enrolled principal, provider identity, directory or proof of ownership.
export function mcpHostEnvironment(client, env = process.env, adapters = HARNESS_ADAPTERS) {
  const name = String(client?.name ?? '').toLowerCase();
  const matched = Object.values(adapters).find((a) => a.mcpClientPattern?.test(name));
  return matched && !env.AGENT_BUS_HOST ? { ...env, AGENT_BUS_HOST: matched.id } : env;
}

export function identityEnvironment(meta = {}, env = process.env, adapters = HARNESS_ADAPTERS) {
  for (const adapter of Object.values(adapters)) {
    for (const key of adapter.metaSessionKeys) {
      const value = meta?.[key];
      if (typeof value === 'string' && value.length > 0 && value.length <= 256) {
        return { ...env, AGENT_BUS_HOST: adapter.id, AGENT_BUS_SESSION_ID: value };
      }
    }
  }
  return env;
}
