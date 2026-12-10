import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { BusError } from './errors.mjs';
import { identityTools, identityEnvironment, mcpHostEnvironment } from './identity-command.mjs';
import { inboxResource, inboxSubscription } from './inbox-resource.mjs';
import { waitMetadata } from './inbox-policy.mjs';
import { protocolTools } from './protocol-command.mjs';
import { activeResource, protocolSubscription } from './protocol-resource.mjs';
import { outstanding } from './requests.mjs';
import { redactDeep, scrubText } from './secrets.mjs';

const PLUGIN_VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const CLI = fileURLToPath(new URL('../scripts/agent-bus', import.meta.url));
const MAX_FRAME_BYTES = 1024 * 1024;
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const PROTOCOL_VERSIONS = Object.freeze(['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']);

const ROOM_PARAM_RE = /^[a-z0-9][a-z0-9-]{0,79}$/;
const EXT_PARAM_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const THREAD_PARAM_RE = /^[^\x00-\x1f\x7f]{1,200}$/;

const str = (description, extra = {}) => ({ type: 'string', ...(description ? { description } : {}), ...extra });
const bool = (description) => ({ type: 'boolean', ...(description ? { description } : {}) });
const int = (description, extra = {}) => ({ type: 'integer', minimum: 1, ...(description ? { description } : {}), ...extra });
const needsSchema = (description) => ({ type: 'string', enum: ['none', 'ack', 'answer'], ...(description ? { description } : {}) });
const refsSchema = (description) => ({
  type: 'array',
  maxItems: 32,
  items: { type: 'string', minLength: 1, maxLength: 2048 },
  ...(description ? { description } : {}),
});
const markersSchema = (description) => ({
  type: 'array',
  maxItems: 32,
  items: { type: 'string', minLength: 1, maxLength: 64 },
  ...(description ? { description } : {}),
});
const extNameSchema = (description) => ({
  type: 'string',
  pattern: '^[a-z0-9][a-z0-9-]{0,31}$',
  ...(description ? { description } : {}),
});

const flag = (name, value) => (value === undefined || value === false ? [] : value === true ? ['--' + name] : ['--' + name, String(value)]);
const flagList = (name, values) => (Array.isArray(values) ? values.flatMap((v) => ['--' + name, String(v)]) : []);

function tool(name, description, properties, required, command, annotations) {
  return {
    name,
    description,
    inputSchema: { type: 'object', additionalProperties: false, properties, required },
    ...(annotations ? { annotations } : {}),
    command,
  };
}

const room = (action) => (a) => ['room', '--', action, a.room];

export const busTools = [
  ...identityTools,
  ...protocolTools,
  tool('status', 'Show the active Agent Bus identity, routes, queue and workspace configuration.', {}, [], () => ['status'], { readOnlyHint: true }),
  tool(
    'inbox',
    'Read authorized messages for the configured agent (control/actionable messages prioritized ahead of informational chatter). An answer to a message you sent is closed once read; set peek to leave it open.',
    {
      thread: str('Filter messages by thread identifier.'),
      room: str('Filter messages by room name.'),
      markers: markersSchema('Filter messages by one or more uppercase marker names.'),
      needs: needsSchema('Filter messages by requested response type.'),
      info_only: bool('Return only informational messages.'),
      metadata_only: bool('Return metadata-only rows omitting message bodies.'),
      all: bool('Include already handled messages.'),
      limit: int('Maximum number of messages to return.'),
      peek: bool('Inspect messages without auto-closing replies to your own sends.'),
    },
    [],
    (a) => [
      'inbox',
      ...flag('thread', a.thread),
      ...flag('room', a.room),
      ...flagList('marker', a.markers),
      ...flag('needs', a.needs),
      ...flag('info-only', a.info_only),
      ...flag('metadata-only', a.metadata_only),
      ...flag('all', a.all),
      ...flag('limit', a.limit),
      ...flag('peek', a.peek),
    ],
  ),
  tool(
    'reply',
    'Answer one message by its ID: same sender, thread and subject, marker ANSWER unless you give one. The original is marked handled unless keep is set.',
    {
      id: str('Message ID (or unique prefix) to answer.'),
      body: str('Reply message body text.'),
      marker: str('Optional uppercase marker (defaults to ANSWER).'),
      needs: needsSchema('Optional response expectation for the reply.'),
      keep: bool('Leave the original message unhandled after replying.'),
      submission_id: str('Optional idempotency key for safe retries.'),
    },
    ['id', 'body'],
    (a) => ({
      args: ['reply', ...flag('marker', a.marker), ...flag('needs', a.needs), ...flag('keep', a.keep), ...flag('submission-id', a.submission_id), '--', a.id, '-'],
      stdin: a.body,
    }),
  ),
  tool(
    'send',
    'Send through the configured routes. To answer a message, prefer reply. A submission ID is optional: give one, and reuse it, to make a retry of the same message safe.',
    {
      to: str('Recipient agent id, role name, or room name.'),
      marker: str('Uppercase message marker (e.g. PROGRESS, QUESTION, HANDOFF).'),
      subject: str('Message subject line.'),
      body: str('Optional message body text.'),
      fields: { type: 'object', description: 'Optional structured protocol_fields object.' },
      submission_id: str('Optional idempotency key reused across retries.'),
      thread: str('Optional explicit thread identifier.'),
      room: str('Optional room name when targeting a room.'),
      needs: needsSchema('Whether sender requests ack, answer, or none.'),
      reply_to: str('Optional message ID this send responds to.'),
      refs: refsSchema('Optional opaque Claim Check reference URIs.'),
      ttl: str('Optional message TTL duration (e.g. 30m, 2h, 300).', { pattern: '^\\d+[smhd]?$' }),
      record: bool('Queue a record for external tracker mirroring.'),
    },
    ['to', 'marker', 'subject'],
    (a) => ({
      args: [
        'send',
        ...flag('fields', a.fields && JSON.stringify(a.fields)),
        ...flag('submission-id', a.submission_id),
        ...flag('thread', a.thread),
        ...flag('room', a.room),
        ...flag('needs', a.needs),
        ...flag('reply-to', a.reply_to),
        ...flagList('ref', a.refs),
        ...flag('ttl', a.ttl),
        ...flag('record', a.record),
        '--',
        a.to,
        a.marker,
        a.subject,
        '-',
      ],
      stdin: a.body ?? '',
    }),
  ),
  tool(
    'ack',
    'Acknowledge one message by ID, all unhandled messages, or a selective subset (--marker, --needs, --info-only).',
    {
      id: str('Specific unhandled message ID (or unique prefix) to acknowledge.'),
      all: bool('Acknowledge all unhandled messages.'),
      info_only: bool('Acknowledge only informational messages.'),
      markers: markersSchema('Acknowledge messages matching these markers.'),
      needs: needsSchema('Acknowledge messages matching this needs value.'),
      thread: str('Acknowledge messages in a specific thread.'),
      room: str('Acknowledge messages in a specific room.'),
      no_reply: bool('Mark handled without sending ACK replies.'),
    },
    [],
    (a) => [
      'ack',
      ...flag('all', a.all),
      ...flag('info-only', a.info_only),
      ...flagList('marker', a.markers),
      ...flag('needs', a.needs),
      ...flag('thread', a.thread),
      ...flag('room', a.room),
      ...flag('no-reply', a.no_reply),
      ...(a.id ? ['--', a.id] : []),
    ],
  ),
  tool('requests', 'List outstanding replies to requests from this identity.', {}, [], () => ['requests'], { readOnlyHint: true }),
  tool('threads', 'List conversations with total and unhandled message counts.', {}, [], () => ['threads'], { readOnlyHint: true }),
  tool(
    'timeouts',
    'List needs=answer messages whose TTL expired without an ANSWER; optionally post TIMEOUT lines once.',
    { post: bool('Send one TIMEOUT line per expired message.') },
    [],
    (a) => ['timeouts', ...flag('post', a.post)],
  ),
  tool(
    'doctor',
    'Run read-only diagnostic checks on the current Agent Bus configuration and adapters.',
    {
      offline: bool('Skip network health checks.'),
      read: bool('Run a read-only inbox check and detect messages below the floor.'),
    },
    [],
    (a) => ['doctor', ...flag('offline', a.offline), ...flag('read', a.read)],
    { readOnlyHint: true },
  ),
  tool(
    'room_list',
    'List tracked rooms, including opaque refs.',
    {
      state: { type: 'string', enum: ['open', 'archived'], description: 'Filter rooms by lifecycle state.' },
      idle: bool('Include idle duration metadata for rooms.'),
    },
    [],
    (a) => ['room', ...flag('state', a.state), ...flag('idle', a.idle), 'list'],
    { readOnlyHint: true },
  ),
  tool(
    'room_create',
    'Create or reconcile a room with optional opaque Claim Check refs.',
    {
      room: str('Room name (lowercase slug).'),
      purpose: str('Short description of the room purpose.'),
      subject: str('Optional subject key associated with the room.'),
      private: bool('Whether the room requires an invitation to join.'),
      refs: refsSchema('Optional opaque Claim Check reference URIs.'),
    },
    ['room'],
    (a) => ['room', ...flag('purpose', a.purpose), ...flag('subject', a.subject), ...flagList('ref', a.refs), ...flag('private', a.private), ...flag('public', a.private === false), '--', 'create', a.room],
  ),
  tool('room_show', 'Inspect one tracked room, including its opaque refs and adapter bindings.', { room: str('Room name to inspect.') }, ['room'], room('show'), { readOnlyHint: true }),
  tool(
    'room_update',
    'Update an open room purpose, subject or opaque refs.',
    {
      room: str('Room name to update.'),
      purpose: str('Updated room purpose.'),
      subject: str('Updated room subject key.'),
      refs: refsSchema('Replacement opaque Claim Check reference URIs.'),
      clear_refs: bool('Remove all existing refs from the room.'),
    },
    ['room'],
    (a) => ['room', ...flag('purpose', a.purpose), ...flag('subject', a.subject), ...flagList('ref', a.refs), ...flag('clear-refs', a.clear_refs), '--', 'update', a.room],
  ),
  tool('room_invite', 'Invite an agent to a room.', { room: str('Room name.'), agent: str('Agent id or session address to invite.') }, ['room', 'agent'], (a) => ['room', '--', 'invite', a.room, a.agent]),
  tool('room_join', 'Join a room as the configured identity.', { room: str('Room name to join.') }, ['room'], room('join')),
  tool('room_members', 'Show membership by adapter.', { room: str('Room name to inspect.') }, ['room'], room('members'), { readOnlyHint: true }),
  tool('room_leave', 'Leave a room.', { room: str('Room name to leave.') }, ['room'], room('leave')),
  tool('room_archive', 'Archive a room as its owner or administrator.', { room: str('Room name to archive.') }, ['room'], room('archive')),
  tool(
    'room_sync',
    'Synchronize local room metadata from configured adapters (optionally for a single room).',
    { room: str('Optional single room name to synchronize.') },
    [],
    (a) => ['room', 'sync', ...(a.room ? ['--', a.room] : [])],
  ),
  tool('extension_list', 'List configured NATS backbone extensions, modes, capabilities and pause state.', {}, [], () => ['extension', 'list'], { readOnlyHint: true }),
  tool(
    'extension_status',
    'Show NATS backbone summary and extension status, checkpoints and pause state (optionally for one extension).',
    { name: extNameSchema('Optional extension name filter.') },
    [],
    (a) => ['extension', 'status', ...(a.name ? ['--', a.name] : [])],
    { readOnlyHint: true },
  ),
  tool(
    'extension_pause',
    'Pause a configured NATS backbone extension (kill switch).',
    { name: extNameSchema('Extension name to pause.') },
    ['name'],
    (a) => ['extension', 'pause', '--', a.name],
  ),
  tool(
    'extension_resume',
    'Resume a paused NATS backbone extension.',
    { name: extNameSchema('Extension name to resume.') },
    ['name'],
    (a) => ['extension', 'resume', '--', a.name],
  ),
];

export const statusResource = Object.freeze({
  uri: 'agent-bus://status',
  name: 'Agent Bus live status',
  description: 'Live Agent Bus identity, routes, adapters, extensions, and queue summary.',
  mimeType: 'application/json',
});

export const defaultResourceTemplates = Object.freeze([
  Object.freeze({
    uriTemplate: 'agent-bus://status',
    name: 'Agent Bus live status',
    description: 'Live Agent Bus identity, routes, adapters, extensions, and queue summary.',
    mimeType: 'application/json',
  }),
  Object.freeze({
    uriTemplate: 'agent-bus://rooms/{name}',
    name: 'Agent Bus room',
    description: 'Room metadata, refs, and adapter bindings for a tracked room.',
    mimeType: 'application/json',
  }),
  Object.freeze({
    uriTemplate: 'agent-bus://threads/{thread}',
    name: 'Agent Bus thread metadata',
    description: 'Metadata-only inbox messages for a specific thread (non-consuming peek).',
    mimeType: 'application/json',
  }),
  Object.freeze({
    uriTemplate: 'agent-bus://extensions/{name}',
    name: 'Agent Bus extension status',
    description: 'Checkpoint, mode, and pause status for a configured backbone extension.',
    mimeType: 'application/json',
  }),
]);

function checkValue(schema, value, key) {
  const invalid = () => {
    throw Error('invalid argument ' + key);
  };
  if (!schema) invalid();
  if (schema.type === 'array') {
    if (!Array.isArray(value)) invalid();
    if (schema.minItems !== undefined && value.length < schema.minItems) invalid();
    if (schema.maxItems !== undefined && value.length > schema.maxItems) invalid();
    if (schema.items) {
      for (let i = 0; i < value.length; i++) checkValue(schema.items, value[i], `${key}[${i}]`);
    }
    return;
  }
  if (schema.type === 'object') {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) invalid();
    const entries = Object.entries(value);
    if (schema.maxProperties !== undefined && entries.length > schema.maxProperties) invalid();
    if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
      for (const [k, v] of entries) checkValue(schema.additionalProperties, v, `${key}.${k}`);
    }
    return;
  }
  if (schema.type === 'integer') {
    if (!Number.isSafeInteger(value)) invalid();
    if (schema.minimum !== undefined && value < schema.minimum) invalid();
    if (schema.maximum !== undefined && value > schema.maximum) invalid();
  } else if (typeof value !== schema.type) {
    invalid();
  }
  if (schema.type === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) invalid();
    if (schema.maxLength !== undefined && value.length > schema.maxLength) invalid();
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) invalid();
  }
  if (schema.enum && !schema.enum.includes(value)) invalid();
}

function input(spec, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw Error('arguments must be an object');
  const required = Array.isArray(spec.required) ? spec.required : [];
  const properties = spec.properties ?? {};
  for (const k of required) if (!Object.hasOwn(args, k)) throw Error('missing ' + k);
  for (const [key, value] of Object.entries(args)) {
    const p = Object.hasOwn(properties, key) ? properties[key] : null;
    checkValue(p, value, key);
  }
}

/**
 * Registry of MCP tools (`tools/list` + `tools/call`).
 */
export class ToolRegistry {
  #tools = new Map();

  constructor(initialTools = []) {
    for (const def of initialTools) this.registerTool(def);
  }

  registerTool(def) {
    if (!def || typeof def !== 'object' || Array.isArray(def)) {
      throw new BusError('bad_config', 'MCP tool definition must be an object');
    }
    if (typeof def.name !== 'string' || !def.name.trim()) {
      throw new BusError('bad_config', 'MCP tool requires a non-empty name');
    }
    if (typeof def.description !== 'string' || !def.description.trim()) {
      throw new BusError('bad_config', `MCP tool "${def.name}" requires a description`);
    }
    if (!def.inputSchema || typeof def.inputSchema !== 'object' || def.inputSchema.type !== 'object') {
      throw new BusError('bad_config', `MCP tool "${def.name}" requires an object inputSchema`);
    }
    if (typeof def.command !== 'function' && typeof def.handler !== 'function') {
      throw new BusError('bad_config', `MCP tool "${def.name}" requires a command or handler function`);
    }
    this.#tools.set(def.name, { ...def });
    return this;
  }

  unregisterTool(name) {
    return this.#tools.delete(name);
  }

  hasTool(name) {
    return this.#tools.has(name);
  }

  getTool(name) {
    return this.#tools.get(name);
  }

  listTools() {
    return [...this.#tools.values()].map(({ command, handler, readOnly, ...desc }) => desc);
  }
}

function compileUriTemplate(uriTemplate) {
  const vars = [];
  const escaped = uriTemplate.replace(/[.*+?^${}()|[\]\\]/g, (ch) => {
    if (ch === '{' || ch === '}') return ch;
    return '\\' + ch;
  });
  const pattern = escaped.replace(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, name) => {
    vars.push(name);
    return '([^/]+)';
  });
  return {
    vars,
    regex: new RegExp(`^${pattern}$`),
  };
}

/**
 * Registry of MCP static resources and URI resource templates.
 */
export class ResourceRegistry {
  #resources = new Map();
  #templates = new Map();

  registerResource(def) {
    if (!def || typeof def !== 'object' || Array.isArray(def)) {
      throw new BusError('bad_config', 'MCP resource definition must be an object');
    }
    if (typeof def.uri !== 'string' || !def.uri.trim()) {
      throw new BusError('bad_config', 'MCP resource requires a non-empty uri');
    }
    if (typeof def.name !== 'string' || !def.name.trim()) {
      throw new BusError('bad_config', `MCP resource "${def.uri}" requires a name`);
    }
    this.#resources.set(def.uri, {
      mimeType: 'application/json',
      ...def,
    });
    return this;
  }

  registerTemplate(def) {
    if (!def || typeof def !== 'object' || Array.isArray(def)) {
      throw new BusError('bad_config', 'MCP resource template definition must be an object');
    }
    if (typeof def.uriTemplate !== 'string' || !def.uriTemplate.trim()) {
      throw new BusError('bad_config', 'MCP resource template requires a non-empty uriTemplate');
    }
    if (typeof def.name !== 'string' || !def.name.trim()) {
      throw new BusError('bad_config', `MCP resource template "${def.uriTemplate}" requires a name`);
    }
    const compiled = compileUriTemplate(def.uriTemplate);
    this.#templates.set(def.uriTemplate, {
      mimeType: 'application/json',
      ...def,
      _compiled: compiled,
    });
    return this;
  }

  listResources() {
    return [...this.#resources.values()].map(({ read, command, subscribable, ...desc }) => desc);
  }

  listTemplates() {
    return [...this.#templates.values()].map(({ read, command, match, validateParams, _compiled, ...desc }) => desc);
  }

  getResource(uri) {
    return this.#resources.get(uri);
  }

  matchTemplate(uri) {
    if (typeof uri !== 'string') return null;
    for (const tmpl of this.#templates.values()) {
      if (typeof tmpl.match === 'function') {
        const matched = tmpl.match(uri);
        if (matched) return { template: tmpl, params: matched };
        continue;
      }
      const m = tmpl._compiled.regex.exec(uri);
      if (!m) continue;
      const params = {};
      let decodeFailed = false;
      for (let i = 0; i < tmpl._compiled.vars.length; i++) {
        try {
          params[tmpl._compiled.vars[i]] = decodeURIComponent(m[i + 1]);
        } catch {
          decodeFailed = true;
          break;
        }
      }
      if (decodeFailed) continue;
      if (typeof tmpl.validateParams === 'function' && !tmpl.validateParams(params)) {
        return { template: tmpl, params, invalid: true };
      }
      return { template: tmpl, params };
    }
    return null;
  }

  async readResource(uri, ctx) {
    const exact = this.#resources.get(uri);
    if (exact) {
      if (typeof exact.read === 'function') {
        const raw = await exact.read(ctx);
        const text = typeof raw === 'string' ? raw : JSON.stringify(raw);
        return { contents: [{ uri, mimeType: exact.mimeType, text }] };
      }
      if (typeof exact.command === 'function') {
        const value = await ctx.invoke(exact.command(ctx), ctx.env, { signal: ctx.signal, uri });
        if (value.isError) throw new Error(value.content?.[0]?.text ?? 'Resource read failed');
        return { contents: [{ uri, mimeType: exact.mimeType, text: value.content[0].text }] };
      }
      throw new Error(`Resource ${uri} has no read handler`);
    }

    const hit = this.matchTemplate(uri);
    if (!hit) return null;
    if (hit.invalid) {
      const err = new Error(`Invalid parameters for resource ${uri}`);
      err.mcpCode = -32602;
      throw err;
    }
    const { template, params } = hit;
    if (typeof template.read === 'function') {
      const raw = await template.read(params, ctx);
      const text = typeof raw === 'string' ? raw : JSON.stringify(raw);
      return { contents: [{ uri, mimeType: template.mimeType, text }] };
    }
    if (typeof template.command === 'function') {
      const value = await ctx.invoke(template.command(params, ctx), ctx.env, { signal: ctx.signal, uri, templateParams: params });
      if (value.isError) throw new Error(value.content?.[0]?.text ?? 'Resource read failed');
      return { contents: [{ uri, mimeType: template.mimeType, text: value.content[0].text }] };
    }
    throw new Error(`Resource template ${template.uriTemplate} has no read handler`);
  }
}

function terminateChild(child) {
  if (child.exitCode !== null || child.killed) return;
  try {
    child.kill('SIGTERM');
  } catch {}
  const killer = setTimeout(() => {
    if (child.exitCode === null) {
      try {
        child.kill('SIGKILL');
      } catch {}
    }
  }, 2000);
  killer.unref?.();
}

async function execute(command, env = process.env, { signal, cwd } = {}) {
  if (signal?.aborted) throw Error('Request cancelled');
  const args = Array.isArray(command) ? command : command.args;
  const stdin = Array.isArray(command) ? undefined : command.stdin;
  const child = spawn(process.execPath, [CLI, '--json', ...args], {
    env,
    ...(cwd ? { cwd } : {}),
    stdio: [stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  if (stdin !== undefined) {
    child.stdin.on('error', (err) => {
      if (err.code !== 'EPIPE') terminateChild(child);
    });
    child.stdin.end(stdin);
  }
  const outChunks = [];
  const errChunks = [];
  let size = 0;
  let aborted = false;
  let cancelled = false;
  const onAbort = () => {
    cancelled = true;
    terminateChild(child);
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  const collect = (list, chunk) => {
    size += chunk.length;
    if (size > MAX_OUTPUT_BYTES) {
      aborted = true;
      terminateChild(child);
      return;
    }
    list.push(chunk);
  };
  child.stdout.on('data', (d) => collect(outChunks, d));
  child.stderr.on('data', (d) => collect(errChunks, d));
  const timer = setTimeout(() => {
    aborted = true;
    terminateChild(child);
  }, 120000);
  try {
    const code = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    if (cancelled) throw Error('Request cancelled');
    if (aborted) throw Error('Agent Bus CLI exceeded its execution or output limit');
    const stdout = Buffer.concat(outChunks).toString('utf8');
    const stderr = Buffer.concat(errChunks).toString('utf8');
    let value;
    try {
      value = JSON.parse(stdout);
    } catch {
      value = { error: stderr.trim() || 'CLI returned no result', exit_code: code };
    }
    const content = [{ type: 'text', text: JSON.stringify(value) }];
    if (code === 4 && stderr.trim()) content.push({ type: 'text', text: stderr.trim() });
    return { content, isError: code !== 0 };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

function parseDurationSeconds(v) {
  if (v === undefined || v === null) return undefined;
  const m = /^(\d+)([smhd]?)$/.exec(String(v));
  if (!m) throw new BusError('usage', `Invalid ttl "${v}"`);
  return Number(m[1]) * { '': 1, s: 1, m: 60, h: 3600, d: 86400 }[m[2]];
}

function okContent(value, isError = false) {
  return { content: [{ type: 'text', text: JSON.stringify(redactDeep(value)) }], isError };
}

function formatBusErrorContent(err) {
  const payload = err instanceof BusError
    ? { ok: false, code: err.code, message: scrubText(err.message) }
    : { ok: false, code: err?.code ?? 'internal', message: scrubText(err?.message ?? String(err)) };
  return okContent(payload, true);
}

/**
 * In-process executor backed directly by a `createBus()` instance (zero subprocess spawn overhead).
 */
function createBusInProcessExecutor(bus) {
  const router = bus.router;

  async function buildStatus() {
    const routeState = await router.routeState();
    const open = (await router.listRooms({ state: 'open' })).length;
    const archived = (await router.listRooms({ state: 'archived' })).length;
    const adapters = Object.fromEntries(
      await Promise.all(
        [...bus.adapters].map(async ([name, adapter]) => [
          name,
          { paused: await router.state.isPaused(name), capabilities: adapter.capabilities() },
        ]),
      ),
    );
    return {
      agent: bus.agent ?? router.self,
      root: bus.config?.root ?? null,
      routes: routeState.routes,
      route_source: routeState.source,
      adapters,
      registry: {
        mode: router.closed ? 'closed (allowlist enforced)' : 'open (no agents registered: every sender allowed)',
        agents: Object.keys(router.agents ?? {}),
      },
      rooms: { open, archived },
      extensions: bus.extensionHost ? (await bus.extensionHost.status()).extensions : {},
    };
  }

  async function invokeTool(name, a = {}) {
    try {
      switch (name) {
        case 'status':
          return okContent(await buildStatus());
        case 'send': {
          const result = await bus.send({
            to: a.to,
            marker: a.marker.toUpperCase(),
            subject: a.subject,
            body: a.body ?? '',
            thread: a.thread,
            room: a.room,
            needs: a.needs,
            reply_to: a.reply_to,
            refs: a.refs ?? [],
            ttl: parseDurationSeconds(a.ttl),
            record: Boolean(a.record),
            submission_id: a.submission_id,
            protocol_fields: a.fields,
          });
          const partial = Boolean(result.missing?.length || result.failed?.length);
          return okContent(result, partial);
        }
        case 'inbox': {
          const { messages } = await bus.receive({
            includeHandled: Boolean(a.all),
            thread: a.thread,
            room: a.room,
            markers: a.markers?.map((m) => m.toUpperCase()),
            needs: a.needs ? [a.needs] : undefined,
            infoOnly: Boolean(a.info_only),
            limit: a.limit ?? Infinity,
            dryRun: Boolean(a.peek),
          });
          const rows = a.metadata_only
            ? messages.map((m) => waitMetadata(m))
            : messages.map((m) => ({
              ...m.envelope,
              adapter: m.adapter,
              cursor: m.cursor,
              held: m.held,
              handled: m.handled,
              kind: m.kind === 'person' ? 'person' : 'agent',
            }));
          return okContent(rows);
        }
        case 'reply': {
          const result = await bus.reply({
            id: a.id,
            body: a.body,
            marker: a.marker,
            needs: a.needs,
            keep: Boolean(a.keep),
            submission_id: a.submission_id,
          });
          return okContent(result, Boolean(result.missing?.length || result.failed?.length));
        }
        case 'ack': {
          const result = await bus.ack({
            id: a.id,
            all: Boolean(a.all),
            infoOnly: Boolean(a.info_only),
            markers: a.markers?.map((m) => m.toUpperCase()),
            needs: a.needs ? [a.needs] : undefined,
            thread: a.thread,
            room: a.room,
            noReply: Boolean(a.no_reply),
          });
          return okContent(result, Boolean(result.failed?.length));
        }
        case 'requests': {
          const result = await outstanding(router);
          return okContent(result, Boolean(result.errors?.length));
        }
        case 'threads': {
          const { messages } = await bus.receive({ includeHandled: true });
          const rows = new Map();
          const add = (e, handled, sent) => {
            const key = `${e.room ?? '-'}/${e.thread}`;
            const r = rows.get(key) ?? { room: e.room ?? '-', thread: e.thread, messages: 0, unhandled: 0, last_ts: '', last: '' };
            r.messages += 1;
            if (!sent && !handled) r.unhandled += 1;
            if (e.ts >= r.last_ts) {
              r.last_ts = e.ts;
              r.last = `${e.from}: ${e.marker}`;
            }
            rows.set(key, r);
          };
          for (const m of messages) add(m.envelope, m.handled, false);
          for (const adapter of bus.adapters.values()) {
            if (await router.state.isPaused(adapter.name)) continue;
            const addr = router.addressFor(router.self, adapter);
            for (const item of await adapter.history({ address: addr, box: 'outbox' })) add(item.envelope, true, true);
          }
          const list = [...rows.values()].sort((x, y) => y.last_ts.localeCompare(x.last_ts));
          return okContent(list);
        }
        case 'timeouts': {
          const { timeouts: list } = await router.timeouts({ post: Boolean(a.post) });
          return okContent(list, list.some((t) => Boolean(t.error)));
        }
        case 'doctor': {
          const report = await bus.doctor({ offline: Boolean(a.offline), read: Boolean(a.read) });
          return okContent(report, report.exit !== 0);
        }
        case 'room_list':
          return okContent(await router.listRooms({ state: a.state }));
        case 'room_create':
          return okContent(await router.createRoom({
            name: a.room,
            purpose: a.purpose,
            subject: a.subject,
            private: a.private,
            refs: a.refs,
          }));
        case 'room_show':
          return okContent(await router.showRoom(a.room));
        case 'room_update':
          return okContent(await router.updateRoom({
            name: a.room,
            purpose: a.purpose,
            subject: a.subject,
            refs: a.clear_refs ? [] : a.refs,
          }));
        case 'room_invite':
          return okContent(await router.invite(a.room, [a.agent]));
        case 'room_join':
          return okContent(await router.join(a.room));
        case 'room_members':
          return okContent(await router.members(a.room));
        case 'room_leave':
          return okContent(await router.leave(a.room));
        case 'room_archive':
          return okContent(await router.archive(a.room));
        case 'room_sync':
          return okContent(await router.syncRooms(a.room));
        case 'extension_list': {
          const st = bus.extensionHost ? await bus.extensionHost.status() : { extensions: {} };
          const list = Object.entries(st.extensions ?? {}).map(([extName, info]) => ({ name: extName, ...info }));
          return okContent(list);
        }
        case 'extension_status': {
          const st = bus.extensionHost
            ? await bus.extensionHost.status()
            : { backbone: { type: 'local' }, extensions: {} };
          if (a.name) {
            if (!Object.hasOwn(st.extensions ?? {}, a.name)) {
              throw new BusError('not_found', `Unknown extension "${a.name}"`);
            }
            return okContent({ backbone: st.backbone, extensions: { [a.name]: st.extensions[a.name] } });
          }
          return okContent(st);
        }
        case 'extension_pause': {
          if (!bus.extensionHost) throw new BusError('not_found', 'No ExtensionHost is attached to this bus');
          await bus.extensionHost.pause(a.name);
          return okContent({ extension: a.name, paused: true });
        }
        case 'extension_resume': {
          if (!bus.extensionHost) throw new BusError('not_found', 'No ExtensionHost is attached to this bus');
          await bus.extensionHost.resume(a.name);
          return okContent({ extension: a.name, paused: false });
        }
        default:
          return null;
      }
    } catch (err) {
      return formatBusErrorContent(err);
    }
  }

  async function readResource(uri, templateParams = null) {
    if (uri === statusResource.uri) return buildStatus();
    if (uri === inboxResource.uri) {
      const { messages } = await bus.receive({ dryRun: true });
      return messages.map((m) => waitMetadata(m));
    }
    if (uri === activeResource.uri) {
      if (router.protocol?.reload) return router.protocol.reload({ deliver: true });
      throw new BusError('not_found', 'Protocol runtime is not available');
    }
    if (uri.startsWith('agent-bus://rooms/') && templateParams?.name) {
      return router.showRoom(templateParams.name);
    }
    if (uri.startsWith('agent-bus://threads/') && templateParams?.thread) {
      const { messages } = await bus.receive({ thread: templateParams.thread, dryRun: true });
      return messages.map((m) => waitMetadata(m));
    }
    if (uri.startsWith('agent-bus://extensions/') && templateParams?.name) {
      if (!bus.extensionHost) throw new BusError('not_found', `Extension "${templateParams.name}" not found`);
      const st = await bus.extensionHost.status();
      if (!Object.hasOwn(st.extensions ?? {}, templateParams.name)) {
        throw new BusError('not_found', `Extension "${templateParams.name}" not found`);
      }
      return { backbone: st.backbone, extensions: { [templateParams.name]: st.extensions[templateParams.name] } };
    }
    return undefined;
  }

  return { invokeTool, readResource };
}

function registerDefaultResources(registry, { inProcess } = {}) {
  registry.registerResource({
    ...activeResource,
    subscribable: true,
    command: () => ['protocol', 'show'],
    ...(inProcess ? { read: () => inProcess.readResource(activeResource.uri) } : {}),
  });
  registry.registerResource({
    ...inboxResource,
    subscribable: true,
    command: () => ['inbox', '--peek', '--metadata-only'],
    ...(inProcess ? { read: () => inProcess.readResource(inboxResource.uri) } : {}),
  });

  registry.registerTemplate({
    ...defaultResourceTemplates[0],
    command: () => ['status'],
    ...(inProcess ? { read: () => inProcess.readResource(statusResource.uri) } : {}),
  });
  registry.registerTemplate({
    ...defaultResourceTemplates[1],
    validateParams: ({ name }) => ROOM_PARAM_RE.test(name),
    command: ({ name }) => ['room', '--', 'show', name],
    ...(inProcess ? { read: (params) => inProcess.readResource(`agent-bus://rooms/${params.name}`, params) } : {}),
  });
  registry.registerTemplate({
    ...defaultResourceTemplates[2],
    validateParams: ({ thread }) => THREAD_PARAM_RE.test(thread),
    command: ({ thread }) => ['inbox', '--peek', '--thread', thread, '--metadata-only'],
    ...(inProcess ? { read: (params) => inProcess.readResource(`agent-bus://threads/${params.thread}`, params) } : {}),
  });
  registry.registerTemplate({
    ...defaultResourceTemplates[3],
    validateParams: ({ name }) => EXT_PARAM_RE.test(name),
    command: ({ name }) => ['extension', 'status', '--', name],
    ...(inProcess ? { read: (params) => inProcess.readResource(`agent-bus://extensions/${params.name}`, params) } : {}),
  });
}

function registerExtensionContributions(extensions, toolRegistry, resourceRegistry) {
  if (!extensions) return;
  const list = extensions instanceof Map ? [...extensions.values()] : Array.isArray(extensions) ? extensions : [];
  for (const ext of list) {
    const caps = ext?.capabilities?.();
    if (!caps?.ui_enhance || typeof ext.mcpContributions !== 'function') continue;
    const contributed = ext.mcpContributions() ?? {};
    for (const res of contributed.resources ?? []) {
      resourceRegistry.registerResource(res);
    }
    for (const tmpl of contributed.resourceTemplates ?? []) {
      resourceRegistry.registerTemplate(tmpl);
    }
    for (const t of contributed.tools ?? []) {
      if (t.readOnly === false || t.annotations?.readOnlyHint === false || t.annotations?.destructiveHint === true) {
        throw new BusError(
          'bad_extension',
          `ui_enhance extension "${ext.name ?? 'unknown'}" may only contribute read-only MCP tools (rejected "${t.name}")`,
        );
      }
      toolRegistry.registerTool({
        ...t,
        annotations: { ...(t.annotations ?? {}), readOnlyHint: true, destructiveHint: false },
      });
    }
  }
}

async function runMiddlewareChain(middlewares, ctx, terminal) {
  let index = -1;
  async function dispatch(i) {
    if (i <= index) throw new Error('MCP middleware called next() multiple times');
    index = i;
    if (i === middlewares.length) return terminal(ctx);
    return middlewares[i](ctx, () => dispatch(i + 1));
  }
  return dispatch(0);
}

/**
 * Create a registry- and middleware-driven MCP server instance.
 *
 * Supports:
 *  - Declarative `ToolRegistry` and `ResourceRegistry` (including URI Resource Templates)
 *  - `ui_enhance` read-only extension contributions (`ext.mcpContributions()`)
 *  - Onion middleware (`use(async (ctx, next) => ...)`) around `tools/call` and `resources/read`
 *  - Pluggable execution mode (`executor: 'cli'` default or `executor: 'in-process'` with `bus`/`inProcessInvoke`)
 *  - Explicit error surfacing via `onError` and MCP `notifications/message`
 */
export function createMcpServer({
  tools,
  resources = [],
  resourceTemplates = [],
  middleware = [],
  invoke,
  executor = 'cli',
  bus = null,
  inProcessInvoke = null,
  extensions = null,
  env: defaultEnv = process.env,
  cwd,
  onError = null,
  subscriptions: customSubscriptions = null,
} = {}) {
  if (!['cli', 'in-process'].includes(executor)) {
    throw new BusError('bad_config', `Unknown MCP executor "${String(executor)}" (expected "cli" or "in-process")`);
  }
  const inProcess = executor === 'in-process' && bus ? createBusInProcessExecutor(bus) : null;
  const toolRegistry = new ToolRegistry(tools ?? busTools);
  const resourceRegistry = new ResourceRegistry();
  registerDefaultResources(resourceRegistry, { inProcess });
  for (const res of resources) resourceRegistry.registerResource(res);
  for (const tmpl of resourceTemplates) resourceRegistry.registerTemplate(tmpl);
  registerExtensionContributions(extensions, toolRegistry, resourceRegistry);

  const middlewares = [];
  for (const mw of middleware) {
    if (typeof mw !== 'function') throw new BusError('bad_config', 'MCP middleware must be a function');
    middlewares.push(mw);
  }

  const baseInvoke = invoke ?? ((command, runEnv, opts) => execute(command, runEnv, { ...opts, cwd }));

  function use(fn) {
    if (typeof fn !== 'function') throw new BusError('bad_config', 'MCP middleware must be a function');
    middlewares.push(fn);
    return server;
  }

  async function handleRequest(request, { invoke: overrideInvoke, subscription, env = defaultEnv, signal } = {}) {
    const { method, id, params = {} } = request ?? {};
    if (id === undefined) return null;
    const ok = (result) => ({ jsonrpc: '2.0', id, result });
    const error = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
    if (request.jsonrpc !== '2.0') return error(-32600, 'Invalid JSON-RPC request');

    if (method === 'initialize') {
      return ok({
        protocolVersion: PROTOCOL_VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : PROTOCOL_VERSIONS[0],
        capabilities: { tools: {}, resources: { subscribe: true }, logging: {} },
        serverInfo: { name: 'agent-bus', version: PLUGIN_VERSION },
      });
    }
    if (method === 'ping') return ok({});
    if (method === 'resources/list') return ok({ resources: resourceRegistry.listResources() });
    if (method === 'resources/templates/list') return ok({ resourceTemplates: resourceRegistry.listTemplates() });

    if (method === 'resources/read') {
      const uri = params.uri;
      const exact = resourceRegistry.getResource(uri);
      const matched = exact ? null : resourceRegistry.matchTemplate(uri);
      if (!exact && !matched) return error(-32002, 'Unknown Agent Bus resource');
      if (matched?.invalid) return error(-32602, `Invalid resource URI parameters for ${uri}`);

      const runEnv = identityEnvironment(params._meta, env);
      const runInvoke = overrideInvoke ?? baseInvoke;
      const mwCtx = {
        method,
        uri,
        params,
        templateParams: matched?.params ?? null,
        env: runEnv,
        signal,
        request,
      };
      try {
        const result = await runMiddlewareChain(middlewares, mwCtx, async () => {
          if (executor === 'in-process' && inProcessInvoke && !exact?.read && !matched?.template?.read) {
            const raw = await inProcessInvoke({ method, uri, templateParams: matched?.params ?? null }, runEnv, { signal });
            const text = typeof raw === 'string' ? raw : JSON.stringify(raw);
            const mimeType = exact?.mimeType ?? matched?.template?.mimeType ?? 'application/json';
            return { contents: [{ uri, mimeType, text }] };
          }
          return resourceRegistry.readResource(uri, {
            invoke: runInvoke,
            env: runEnv,
            signal,
            bus,
            params,
          });
        });
        return ok(result);
      } catch (e) {
        onError?.(e, { method, uri });
        return error(e?.mcpCode ?? -32603, scrubText(e?.message ?? String(e)));
      }
    }

    if (method === 'resources/subscribe' || method === 'resources/unsubscribe') {
      const exact = resourceRegistry.getResource(params.uri);
      if (!exact) return error(-32002, 'Unknown Agent Bus resource');
      const subSource = subscription ?? customSubscriptions;
      const sub = subSource instanceof Map
        ? subSource.get(exact.uri)
        : (exact.uri === activeResource.uri ? subSource : null);
      if (!sub) return error(-32603, 'Subscription requires a live MCP connection.');
      try {
        if (method === 'resources/subscribe') await sub.subscribe(identityEnvironment(params._meta, env));
        else sub.close();
        return ok({});
      } catch (e) {
        onError?.(e, { method, uri: exact.uri });
        return error(-32603, scrubText(e?.message ?? String(e)));
      }
    }

    if (method === 'tools/list') {
      return ok({ tools: toolRegistry.listTools() });
    }
    if (method !== 'tools/call') return error(-32601, 'Unknown MCP method');

    const descriptor = toolRegistry.getTool(params.name);
    if (!descriptor) return error(-32602, 'Unknown tool');
    const args = params.arguments ?? {};
    try {
      input(descriptor.inputSchema, args);
    } catch (e) {
      return error(-32602, e.message);
    }

    const runEnv = identityEnvironment(params._meta, env);
    const runInvoke = overrideInvoke ?? baseInvoke;
    const mwCtx = {
      method,
      name: descriptor.name,
      arguments: args,
      params,
      env: runEnv,
      signal,
      request,
    };
    try {
      const result = await runMiddlewareChain(middlewares, mwCtx, async () => {
        if (typeof descriptor.handler === 'function') {
          const out = await descriptor.handler(args, { env: runEnv, signal, bus, invoke: runInvoke, meta: params._meta });
          if (out && typeof out === 'object' && Array.isArray(out.content)) return out;
          return okContent(out);
        }
        if (executor === 'in-process') {
          if (inProcessInvoke) {
            const out = await inProcessInvoke(descriptor.name, args, { env: runEnv, signal, bus });
            if (out && typeof out === 'object' && Array.isArray(out.content)) return out;
            return okContent(out);
          }
          if (inProcess) {
            const direct = await inProcess.invokeTool(descriptor.name, args);
            if (direct !== null) return direct;
          }
        }
        return runInvoke(descriptor.command(args), runEnv, { signal });
      });
      return ok(result);
    } catch (e) {
      onError?.(e, { method, name: descriptor.name });
      return ok({ content: [{ type: 'text', text: scrubText(e?.message ?? String(e)) }], isError: true });
    }
  }

  async function serve(stream = process.stdin, output = process.stdout) {
    const write = (msg) => output.write(JSON.stringify(msg) + '\n');
    const reportSubscriptionError = (uri, err) => {
      const message = scrubText(err?.message ?? String(err));
      try {
        onError?.(err, { uri, phase: 'subscription' });
      } catch {}
      try {
        write({
          jsonrpc: '2.0',
          method: 'notifications/message',
          params: { level: 'error', logger: 'agent-bus', data: `${uri}: ${message}` },
        });
      } catch {}
    };

    const subscriptions = customSubscriptions ?? new Map([
      [
        activeResource.uri,
        protocolSubscription(
          CLI,
          () => write({ jsonrpc: '2.0', method: 'notifications/resources/updated', params: { uri: activeResource.uri } }),
          { cwd, onError: (err) => reportSubscriptionError(activeResource.uri, err) },
        ),
      ],
      [
        inboxResource.uri,
        inboxSubscription(
          () => write({ jsonrpc: '2.0', method: 'notifications/resources/updated', params: { uri: inboxResource.uri } }),
          { cwd, onError: (err) => reportSubscriptionError(inboxResource.uri, err) },
        ),
      ],
    ]);

    let buffer = Buffer.alloc(0);
    let env = defaultEnv;
    const active = new Map();
    const tasks = new Set();

    const dispatch = (msg) => {
      if (msg?.method === 'notifications/cancelled') {
        const targetId = msg.params?.requestId;
        if (targetId !== undefined && active.has(targetId)) active.get(targetId).abort();
        return;
      }
      if (msg?.method === 'initialize') env = mcpHostEnvironment(msg.params?.clientInfo, env);
      const controller = new AbortController();
      const key = msg?.id;
      if (key !== undefined) active.set(key, controller);
      const task = (async () => {
        try {
          const reply = await handleRequest(msg, {
            subscription: subscriptions,
            env,
            signal: controller.signal,
          });
          if (reply && !controller.signal.aborted) write(reply);
        } finally {
          if (key !== undefined && active.get(key) === controller) active.delete(key);
        }
      })().finally(() => tasks.delete(task));
      tasks.add(task);
    };

    try {
      for await (const chunk of stream) {
        const piece = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
        buffer = Buffer.concat([buffer, piece]);
        for (;;) {
          const n = buffer.indexOf(0x0a);
          if (n < 0) break;
          if (n > MAX_FRAME_BYTES) throw Error('MCP frame is too large');
          const line = buffer.subarray(0, n).toString('utf8').trim();
          buffer = buffer.subarray(n + 1);
          if (!line) continue;
          let msg;
          try {
            msg = JSON.parse(line);
          } catch {
            write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON' } });
            continue;
          }
          dispatch(msg);
        }
        if (buffer.length > MAX_FRAME_BYTES) throw Error('MCP frame is too large');
      }
      await Promise.allSettled(tasks);
    } finally {
      for (const c of active.values()) c.abort();
      await Promise.allSettled(tasks);
      for (const sub of subscriptions.values()) sub.close();
    }
  }

  const server = {
    toolRegistry,
    resourceRegistry,
    registerTool: (def) => {
      toolRegistry.registerTool(def);
      return server;
    },
    registerResource: (def) => {
      resourceRegistry.registerResource(def);
      return server;
    },
    registerTemplate: (def) => {
      resourceRegistry.registerTemplate(def);
      return server;
    },
    use,
    handleRequest,
    serve,
  };
  return server;
}

const defaultMcpServer = createMcpServer();

export async function rpc(request, invoke = execute, subscription, env = process.env, { signal } = {}) {
  return defaultMcpServer.handleRequest(request, { invoke, subscription, env, signal });
}

export async function serveMcp(stream = process.stdin, output = process.stdout, opts = {}) {
  const server = createMcpServer(opts);
  return server.serve(stream, output);
}
