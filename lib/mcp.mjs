import { activeResource, protocolSubscription } from './protocol-resource.mjs';
import { inboxResource, inboxSubscription } from './inbox-resource.mjs';
import { protocolTools } from './protocol-command.mjs';
import { identityTools, identityEnvironment, mcpHostEnvironment } from './identity-command.mjs';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const PLUGIN_VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const CLI = fileURLToPath(new URL('../scripts/agent-bus', import.meta.url));
const MAX_FRAME_BYTES = 1024 * 1024;
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const string = { type: 'string' };
const boolean = { type: 'boolean' };
const integer = { type: 'integer', minimum: 1 };
const flag = (name, value) => (value === undefined || value === false ? [] : value === true ? ['--' + name] : ['--' + name, String(value)]);
const flagList = (name, values) => (Array.isArray(values) ? values.flatMap((v) => ['--' + name, String(v)]) : []);

function tool(name, description, properties, required, command) {
  return { name, description, inputSchema: { type: 'object', additionalProperties: false, properties, required }, command };
}

const room = (action) => (a) => ['room', '--', action, a.room];

export const busTools = [
  ...identityTools,
  ...protocolTools,
  tool('status', 'Show the active Agent Bus identity, routes, queue and workspace configuration.', {}, [], () => ['status']),
  tool(
    'inbox',
    'Read authorized messages for the configured agent (control/actionable messages prioritized ahead of informational chatter). An answer to a message you sent is closed once read; set peek to leave it open.',
    {
      thread: string,
      room: string,
      markers: { type: 'array', maxItems: 32, items: { type: 'string', minLength: 1, maxLength: 64 } },
      needs: { type: 'string', enum: ['none', 'ack', 'answer'] },
      info_only: boolean,
      metadata_only: boolean,
      all: boolean,
      limit: integer,
      peek: boolean,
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
    { id: string, body: string, marker: string, needs: { type: 'string', enum: ['none', 'ack', 'answer'] }, keep: boolean, submission_id: string },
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
      to: string,
      marker: string,
      subject: string,
      body: string,
      fields: { type: 'object' },
      submission_id: string,
      thread: string,
      room: string,
      needs: { type: 'string', enum: ['none', 'ack', 'answer'] },
      reply_to: string,
      record: boolean,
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
      id: string,
      all: boolean,
      info_only: boolean,
      markers: { type: 'array', maxItems: 32, items: { type: 'string', minLength: 1, maxLength: 64 } },
      needs: { type: 'string', enum: ['none', 'ack', 'answer'] },
      thread: string,
      room: string,
      no_reply: boolean,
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
  tool('requests', 'List outstanding replies to requests from this identity.', {}, [], () => ['requests']),
  tool(
    'room_list',
    'List tracked rooms, including opaque refs.',
    { state: { type: 'string', enum: ['open', 'archived'] }, idle: boolean },
    [],
    (a) => ['room', ...flag('state', a.state), ...flag('idle', a.idle), 'list'],
  ),
  tool(
    'room_create',
    'Create or reconcile a room with optional opaque Claim Check refs.',
    {
      room: string,
      purpose: string,
      subject: string,
      private: boolean,
      refs: { type: 'array', maxItems: 32, items: { type: 'string', minLength: 1, maxLength: 2048 } },
    },
    ['room'],
    (a) => ['room', ...flag('purpose', a.purpose), ...flag('subject', a.subject), ...flagList('ref', a.refs), ...flag('private', a.private), ...flag('public', a.private === false), '--', 'create', a.room],
  ),
  tool('room_show', 'Inspect one tracked room, including its opaque refs and adapter bindings.', { room: string }, ['room'], room('show')),
  tool(
    'room_update',
    'Update an open room purpose, subject or opaque refs.',
    {
      room: string,
      purpose: string,
      subject: string,
      refs: { type: 'array', maxItems: 32, items: { type: 'string', minLength: 1, maxLength: 2048 } },
      clear_refs: boolean,
    },
    ['room'],
    (a) => ['room', ...flag('purpose', a.purpose), ...flag('subject', a.subject), ...flagList('ref', a.refs), ...flag('clear-refs', a.clear_refs), '--', 'update', a.room],
  ),
  tool('room_invite', 'Invite an agent to a room.', { room: string, agent: string }, ['room', 'agent'], (a) => ['room', '--', 'invite', a.room, a.agent]),
  tool('room_join', 'Join a room as the configured identity.', { room: string }, ['room'], room('join')),
  tool('room_members', 'Show membership by adapter.', { room: string }, ['room'], room('members')),
  tool('room_leave', 'Leave a room.', { room: string }, ['room'], room('leave')),
  tool('room_archive', 'Archive a room as its owner or administrator.', { room: string }, ['room'], room('archive')),
  tool('extension_list', 'List configured NATS backbone extensions, modes, capabilities and pause state.', {}, [], () => ['extension', 'list']),
  tool(
    'extension_status',
    'Show NATS backbone summary and extension status, checkpoints and pause state (optionally for one extension).',
    { name: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{0,31}$' } },
    [],
    (a) => ['extension', 'status', ...(a.name ? ['--', a.name] : [])],
  ),
];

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
  for (const k of spec.required) if (!Object.hasOwn(args, k)) throw Error('missing ' + k);
  for (const [key, value] of Object.entries(args)) {
    const p = Object.hasOwn(spec.properties, key) ? spec.properties[key] : null;
    checkValue(p, value, key);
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

async function execute(command, env = process.env, { signal } = {}) {
  if (signal?.aborted) throw Error('Request cancelled');
  const args = Array.isArray(command) ? command : command.args;
  const stdin = Array.isArray(command) ? undefined : command.stdin;
  const child = spawn(process.execPath, [CLI, '--json', ...args], {
    env,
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

export async function rpc(request, invoke = execute, subscription, env = process.env, { signal } = {}) {
  const { method, id, params = {} } = request ?? {};
  if (id === undefined) return null;
  const ok = (result) => ({ jsonrpc: '2.0', id, result });
  const error = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
  if (request.jsonrpc !== '2.0') return error(-32600, 'Invalid JSON-RPC request');
  if (method === 'initialize') {
    const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
    return ok({
      protocolVersion: versions.includes(params.protocolVersion) ? params.protocolVersion : versions[0],
      capabilities: { tools: {}, resources: { subscribe: true } },
      serverInfo: { name: 'agent-bus', version: PLUGIN_VERSION },
    });
  }
  if (method === 'ping') return ok({});
  if (method === 'resources/list') return ok({ resources: [activeResource, inboxResource] });
  if (method === 'resources/templates/list') return ok({ resourceTemplates: [] });
  if (['resources/read', 'resources/subscribe', 'resources/unsubscribe'].includes(method)) {
    const resource = [activeResource, inboxResource].find((r) => r.uri === params.uri);
    if (!resource) return error(-32002, 'Unknown Agent Bus resource');
    try {
      if (method === 'resources/read') {
        const cmd = resource.uri === activeResource.uri ? ['protocol', 'show'] : ['inbox', '--peek', '--metadata-only'];
        const value = await invoke(cmd, identityEnvironment(params._meta, env), { signal });
        if (value.isError) return error(-32603, value.content[0].text);
        return ok({ contents: [{ uri: resource.uri, mimeType: resource.mimeType, text: value.content[0].text }] });
      }
      const sub = subscription instanceof Map
        ? subscription.get(resource.uri)
        : (resource.uri === activeResource.uri ? subscription : null);
      if (!sub) return error(-32603, 'Subscription requires a live MCP connection.');
      if (method === 'resources/subscribe') await sub.subscribe(identityEnvironment(params._meta, env));
      else sub.close();
      return ok({});
    } catch (e) {
      return error(-32603, e.message);
    }
  }
  if (method === 'tools/list') return ok({ tools: busTools.map(({ command, ...desc }) => desc) });
  if (method !== 'tools/call') return error(-32601, 'Unknown MCP method');
  const descriptor = busTools.find((t) => t.name === params.name);
  if (!descriptor) return error(-32602, 'Unknown tool');
  try {
    input(descriptor.inputSchema, params.arguments ?? {});
  } catch (e) {
    return error(-32602, e.message);
  }
  try {
    return ok(await invoke(descriptor.command(params.arguments ?? {}), identityEnvironment(params._meta, env), { signal }));
  } catch (e) {
    return ok({ content: [{ type: 'text', text: e.message }], isError: true });
  }
}

export async function serveMcp(stream = process.stdin, output = process.stdout) {
  const write = (msg) => output.write(JSON.stringify(msg) + '\n');
  const subscriptions = new Map([
    [
      activeResource.uri,
      protocolSubscription(CLI, () =>
        write({ jsonrpc: '2.0', method: 'notifications/resources/updated', params: { uri: activeResource.uri } }),
      ),
    ],
    [
      inboxResource.uri,
      inboxSubscription(() =>
        write({ jsonrpc: '2.0', method: 'notifications/resources/updated', params: { uri: inboxResource.uri } }),
      ),
    ],
  ]);
  let buffer = Buffer.alloc(0);
  let env = process.env;
  const active = new Map();
  const tasks = new Set();

  const dispatch = (msg) => {
    if (msg?.method === 'notifications/cancelled') {
      const targetId = msg.params?.requestId;
      if (targetId !== undefined && active.has(targetId)) active.get(targetId).abort();
      return;
    }
    if (msg?.method === 'initialize') env = mcpHostEnvironment(msg.params?.clientInfo);
    const controller = new AbortController();
    const key = msg?.id;
    if (key !== undefined) active.set(key, controller);
    const task = (async () => {
      try {
        const reply = await rpc(msg, execute, subscriptions, env, { signal: controller.signal });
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
