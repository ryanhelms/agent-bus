import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readJson, writeJsonAtomic } from './util.mjs';
import { withFileLock } from './file-lock.mjs';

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

/**
 * Declarative Harness Adapters (GoF Adapter).
 *
 * Maps built-in host harnesses (`claude`, `codex`, `antigravity`) and arbitrary
 * slug-safe `AGENT_BUS_HOST` values behind one uniform contract for startup hooks,
 * session ID/title discovery, process ancestry, and MCP environment hints.
 */
export const HARNESS_ADAPTERS = Object.freeze({
  claude: Object.freeze({
    id: 'claude',
    aliases: Object.freeze(['claude-code']),
    envSessionKeys: Object.freeze(['CLAUDE_CODE_SESSION_ID', 'CLAUDE_SESSION_ID']),
    envTitleKeys: Object.freeze(['CLAUDE_CODE_SESSION_NAME']),
    metaSessionKeys: Object.freeze(['claude/session-id', 'claude/sessionId']),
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
  codex: Object.freeze({
    id: 'codex',
    aliases: Object.freeze([]),
    envSessionKeys: Object.freeze(['CODEX_THREAD_ID']),
    envTitleKeys: Object.freeze([]),
    metaSessionKeys: Object.freeze(['codex/thread-id', 'codex/threadId']),
    mcpClientPattern: /^(?:codex|codex[-_ ](?:cli|mcp[-_ ]client))$/,
    processPattern: /^codex(?:-cli)?$/,
    resolveTitle: (session, env) => codexTitle(session, env),
    sessionFromEvent: (event) => event?.session_id ?? event?.thread_id,
    titleFromEvent: (event) => event?.session_title ?? event?.session_name ?? event?.thread_title,
  }),
  antigravity: Object.freeze({
    id: 'antigravity',
    aliases: Object.freeze([]),
    envSessionKeys: Object.freeze(['ANTIGRAVITY_CONVERSATION_ID']),
    envTitleKeys: Object.freeze(['ANTIGRAVITY_CONVERSATION_TITLE']),
    metaSessionKeys: Object.freeze(['antigravity/conversation-id', 'antigravity/conversationId']),
    mcpClientPattern: /^antigravity(?:[-_ ](?:cli|mcp[-_ ]client))?$/,
    processPattern: /^antigravity$/,
    sessionFromEvent: (event) => event?.conversation_id ?? event?.session_id,
    titleFromEvent: (event) => event?.conversation_title ?? event?.session_title ?? event?.session_name,
  }),
});

export function normalizedHost(h) {
  if (typeof h !== 'string') return null;
  for (const adapter of Object.values(HARNESS_ADAPTERS)) {
    if (adapter.id === h || adapter.aliases?.includes(h)) return adapter.id;
  }
  return HOST_RE.test(h) ? h : null;
}

export function resolveHarnessAdapter(host) {
  const id = normalizedHost(host);
  if (!id) return null;
  if (Object.hasOwn(HARNESS_ADAPTERS, id)) return HARNESS_ADAPTERS[id];
  return Object.freeze({
    id,
    aliases: Object.freeze([]),
    envSessionKeys: Object.freeze([]),
    envTitleKeys: Object.freeze([]),
    metaSessionKeys: Object.freeze([]),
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
  const stateDir = path.join(config.root, 'identity', 'device');
  const suppliedHost = normalizedHost(host ?? env.AGENT_BUS_HOST);
  const explicitSession = session ?? env.AGENT_BUS_SESSION_ID;
  // Fast path for a plain CLI or an explicitly correlated host. The hook must
  // additionally publish its ancestor binding for MCP clients without an ID.
  const detectedEntries = Object.values(HARNESS_ADAPTERS)
    .map((adapter) => [adapter.id, firstEnvValue(env, adapter.envSessionKeys)])
    .filter(([, id]) => Boolean(id));
  const detected = Object.fromEntries(detectedEntries);
  const detectedHost = detectedEntries[0]?.[0] ?? null;
  const correlate = hook || suppliedHost || Boolean(detectedHost) || fs.existsSync(path.join(stateDir, 'hosts'));
  const parents = correlate && suppliedHost !== 'cli' ? ancestors() : [];
  const registered = parents.find((p) => fs.existsSync(path.join(stateDir, 'hosts', p.key + '.json')));
  host = suppliedHost ?? detectedHost ?? registered?.host ?? 'cli';
  const adapter = resolveHarnessAdapter(host);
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
export function mcpHostEnvironment(client, env = process.env) {
  const name = String(client?.name ?? '').toLowerCase();
  const matched = Object.values(HARNESS_ADAPTERS).find((a) => a.mcpClientPattern?.test(name));
  return matched && !env.AGENT_BUS_HOST ? { ...env, AGENT_BUS_HOST: matched.id } : env;
}

export function identityEnvironment(meta = {}, env = process.env) {
  for (const adapter of Object.values(HARNESS_ADAPTERS)) {
    for (const key of adapter.metaSessionKeys) {
      const value = meta?.[key];
      if (typeof value === 'string' && value.length > 0 && value.length <= 256) {
        return { ...env, AGENT_BUS_HOST: adapter.id, AGENT_BUS_SESSION_ID: value };
      }
    }
  }
  return env;
}
