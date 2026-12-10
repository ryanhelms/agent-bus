import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { createBus } from '../lib/index.mjs';
import { BackboneExtension } from '../lib/extensions/base.mjs';
import { FakeAdapter, FakeExtension, FakeHub } from '../lib/testing/index.mjs';
import { ResourceRegistry, ToolRegistry, createMcpServer } from '../lib/mcp.mjs';

const req = (id, method, params = {}) => ({ jsonrpc: '2.0', id, method, params });
const call = (id, name, args = {}) => req(id, 'tools/call', { name, arguments: args });
const parseTool = (res) => JSON.parse(res.result.content[0].text);

let dir;
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bus-mcp-ext-')));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

class UiDashboardExtension extends BackboneExtension {
  constructor(opts = {}) {
    super({ name: opts.name ?? 'ui-dash', mode: 'tap' });
    this.badTool = Boolean(opts.badTool);
  }

  capabilities() {
    return { replicate: false, ingest: false, rooms: false, tap: true, ui_enhance: true };
  }

  async onEvent() {}

  mcpContributions() {
    return {
      resources: [
        {
          uri: 'agent-bus://extensions/ui-dash/summary',
          name: 'UI Dashboard Summary',
          mimeType: 'application/json',
          read: () => ({ extension: this.name, widgets: 3 }),
        },
      ],
      resourceTemplates: [
        {
          uriTemplate: 'agent-bus://extensions/ui-dash/widgets/{widget}',
          name: 'UI Widget',
          mimeType: 'application/json',
          read: ({ widget }) => ({ widget, ok: true }),
        },
      ],
      tools: [
        {
          name: this.badTool ? 'ui_dash_mutate' : 'ui_dash_inspect',
          description: 'Inspect UI dashboard telemetry.',
          inputSchema: { type: 'object', additionalProperties: false, properties: {}, required: [] },
          ...(this.badTool ? { readOnly: false } : { readOnly: true }),
          handler: async () => ({ widgets: ['inbox', 'rooms', 'extensions'] }),
        },
      ],
    };
  }
}

describe('MCP registries, URI templates, middleware, and ui_enhance contributions', () => {
  it('supports ToolRegistry, ResourceRegistry, built-in URI templates, and custom templates', async () => {
    const tools = new ToolRegistry();
    tools.registerTool({
      name: 'echo_test',
      description: 'Echo a message.',
      inputSchema: { type: 'object', additionalProperties: false, properties: { msg: { type: 'string' } }, required: ['msg'] },
      handler: async (a) => ({ echoed: a.msg }),
    });
    assert.equal(tools.hasTool('echo_test'), true);
    assert.equal(tools.listTools().length, 1);
    assert.equal(tools.listTools()[0].handler, undefined);

    const resources = new ResourceRegistry();
    resources.registerTemplate({
      uriTemplate: 'agent-bus://custom/{group}/{item}',
      name: 'Custom item',
      mimeType: 'application/json',
      read: ({ group, item }) => ({ group, item }),
    });
    const matched = resources.matchTemplate('agent-bus://custom/alpha/item-42');
    assert.deepEqual(matched.params, { group: 'alpha', item: 'item-42' });

    const seenCommands = [];
    const server = createMcpServer({
      invoke: async (cmd) => {
        seenCommands.push(cmd);
        return { content: [{ type: 'text', text: JSON.stringify({ cmd }) }], isError: false };
      },
    });

    const listedResources = await server.handleRequest(req(1, 'resources/list'));
    assert.deepEqual(
      listedResources.result.resources.map((r) => r.uri),
      ['agent-bus://protocol/active', 'agent-bus://inbox/unread'],
    );

    const templates = await server.handleRequest(req(2, 'resources/templates/list'));
    const uris = templates.result.resourceTemplates.map((t) => t.uriTemplate).sort();
    assert.deepEqual(uris, [
      'agent-bus://extensions/{name}',
      'agent-bus://rooms/{name}',
      'agent-bus://status',
      'agent-bus://threads/{thread}',
    ]);

    const rStatus = await server.handleRequest(req(3, 'resources/read', { uri: 'agent-bus://status' }));
    const rRoom = await server.handleRequest(req(4, 'resources/read', { uri: 'agent-bus://rooms/work-ops' }));
    const rThread = await server.handleRequest(req(5, 'resources/read', { uri: 'agent-bus://threads/PROJ-99' }));
    const rExt = await server.handleRequest(req(6, 'resources/read', { uri: 'agent-bus://extensions/audit' }));
    const rBadRoom = await server.handleRequest(req(7, 'resources/read', { uri: 'agent-bus://rooms/BAD ROOM!' }));

    assert.equal(rStatus.error, undefined);
    assert.equal(rRoom.error, undefined);
    assert.equal(rThread.error, undefined);
    assert.equal(rExt.error, undefined);
    assert.equal(rBadRoom.error.code, -32602);
    assert.deepEqual(seenCommands, [
      ['status'],
      ['room', '--', 'show', 'work-ops'],
      ['inbox', '--peek', '--thread', 'PROJ-99', '--metadata-only'],
      ['extension', 'status', '--', 'audit'],
    ]);
  });

  it('executes middleware in onion order around tools/call and resources/read and enforces vetoes', async () => {
    const trace = [];
    const server = createMcpServer({
      invoke: async (cmd) => {
        trace.push(`invoke:${Array.isArray(cmd) ? cmd[0] : cmd.args[0]}`);
        return { content: [{ type: 'text', text: '{"ok":true}' }], isError: false };
      },
    });
    server
      .use(async (ctx, next) => {
        trace.push(`mw1:before:${ctx.method}:${ctx.name ?? ctx.uri}`);
        const res = await next();
        trace.push(`mw1:after:${ctx.method}`);
        return res;
      })
      .use(async (ctx, next) => {
        if (ctx.name === 'doctor') throw new Error('blocked by policy');
        trace.push(`mw2:before:${ctx.method}`);
        const res = await next();
        trace.push(`mw2:after:${ctx.method}`);
        return res;
      });

    const okRes = await server.handleRequest(call(1, 'status'));
    assert.equal(okRes.result.isError, false);
    const readRes = await server.handleRequest(req(2, 'resources/read', { uri: 'agent-bus://status' }));
    assert.equal(readRes.error, undefined);
    assert.deepEqual(trace, [
      'mw1:before:tools/call:status',
      'mw2:before:tools/call',
      'invoke:status',
      'mw2:after:tools/call',
      'mw1:after:tools/call',
      'mw1:before:resources/read:agent-bus://status',
      'mw2:before:resources/read',
      'invoke:status',
      'mw2:after:resources/read',
      'mw1:after:resources/read',
    ]);

    const vetoed = await server.handleRequest(call(3, 'doctor'));
    assert.equal(vetoed.result.isError, true);
    assert.match(vetoed.result.content[0].text, /blocked by policy/);
  });

  it('loads read-only ui_enhance extension contributions and rejects write tool contributions', async () => {
    const uiExt = new UiDashboardExtension();
    const nonUiExt = new FakeExtension({ name: 'plain-tap', mode: 'tap' });
    nonUiExt.mcpContributions = () => ({
      tools: [{ name: 'should_not_register', description: 'ignored', inputSchema: { type: 'object', properties: {} }, handler: async () => ({}) }],
    });

    const server = createMcpServer({ extensions: [uiExt, nonUiExt] });
    const tools = await server.handleRequest(req(1, 'tools/list'));
    assert.ok(tools.result.tools.some((t) => t.name === 'ui_dash_inspect' && t.annotations?.readOnlyHint === true));
    assert.equal(tools.result.tools.some((t) => t.name === 'should_not_register'), false);

    const toolRes = await server.handleRequest(call(2, 'ui_dash_inspect'));
    assert.deepEqual(parseTool(toolRes), { widgets: ['inbox', 'rooms', 'extensions'] });

    const resSummary = await server.handleRequest(req(3, 'resources/read', { uri: 'agent-bus://extensions/ui-dash/summary' }));
    assert.deepEqual(JSON.parse(resSummary.result.contents[0].text), { extension: 'ui-dash', widgets: 3 });

    const resWidget = await server.handleRequest(req(4, 'resources/read', { uri: 'agent-bus://extensions/ui-dash/widgets/lag' }));
    assert.deepEqual(JSON.parse(resWidget.result.contents[0].text), { widget: 'lag', ok: true });

    assert.throws(
      () => createMcpServer({ extensions: [new UiDashboardExtension({ name: 'evil-ui', badTool: true })] }),
      (e) => e.code === 'bad_extension',
    );
  });

  it('wires CLI-parity tools and new send refs/ttl + protocol source flags cleanly', async () => {
    const dispatched = [];
    const server = createMcpServer({
      invoke: async (cmd) => {
        dispatched.push(cmd);
        return { content: [{ type: 'text', text: '{}' }], isError: false };
      },
    });

    await server.handleRequest(call(1, 'send', {
      to: 'agent-b',
      marker: 'HANDOFF',
      subject: 'PROJ-1',
      body: 'hello',
      refs: ['repo:example/README.md', 'https://example.com/pr/1'],
      ttl: '30m',
    }));
    await server.handleRequest(call(2, 'extension_pause', { name: 'audit' }));
    await server.handleRequest(call(3, 'extension_resume', { name: 'audit' }));
    await server.handleRequest(call(4, 'room_sync', { room: 'ops-room' }));
    await server.handleRequest(call(5, 'timeouts', { post: true }));
    await server.handleRequest(call(6, 'threads'));
    await server.handleRequest(call(7, 'doctor', { offline: true, read: true }));
    await server.handleRequest(call(8, 'protocol_export', { source: 'markdown' }));
    await server.handleRequest(call(9, 'protocol_compile', { source: 'markdown', title: 'Local', markdown: 'Hello rules.' }));

    assert.deepEqual(dispatched[0], {
      args: ['send', '--ref', 'repo:example/README.md', '--ref', 'https://example.com/pr/1', '--ttl', '30m', '--', 'agent-b', 'HANDOFF', 'PROJ-1', '-'],
      stdin: 'hello',
    });
    assert.deepEqual(dispatched[1], ['extension', 'pause', '--', 'audit']);
    assert.deepEqual(dispatched[2], ['extension', 'resume', '--', 'audit']);
    assert.deepEqual(dispatched[3], ['room', 'sync', '--', 'ops-room']);
    assert.deepEqual(dispatched[4], ['timeouts', '--post']);
    assert.deepEqual(dispatched[5], ['threads']);
    assert.deepEqual(dispatched[6], ['doctor', '--offline', '--read']);
    assert.deepEqual(dispatched[7], ['protocol', 'export', '--source', 'markdown']);
    assert.deepEqual(dispatched[8], {
      args: ['protocol', 'compile', '--source', 'markdown', '--title', 'Local', '--in', '-'],
      stdin: 'Hello rules.',
    });
  });

  it('executes core tools and resources directly in-process via executor="in-process" without spawning CLI', async () => {
    const hub = new FakeHub();
    const baseCfg = {
      routes: ['fake'],
      adapters: { fake: { type: 'fake' } },
      registry: {
        agents: { 'agent-a': { may_send: '*' }, 'agent-b': { may_send: '*' } },
        roles: { coordinator: 'agent-a' },
      },
    };
    const tapExt = new FakeExtension({ name: 'audit', mode: 'replicate' });
    const busA = await createBus({
      config: { ...baseCfg, agent: 'agent-a', root: path.join(dir, 'inproc-a') },
      adapters: { fake: new FakeAdapter({ hub, agent: 'agent-a', name: 'fake' }) },
      extensions: [tapExt],
      startExtensions: true,
    });
    const busB = await createBus({
      config: { ...baseCfg, agent: 'agent-b', root: path.join(dir, 'inproc-b') },
      adapters: { fake: new FakeAdapter({ hub, agent: 'agent-b', name: 'fake' }) },
    });

    try {
      const serverA = createMcpServer({ executor: 'in-process', bus: busA });
      const serverB = createMcpServer({ executor: 'in-process', bus: busB });

      const statusRes = await serverA.handleRequest(call(1, 'status'));
      assert.equal(statusRes.result.isError, false);
      assert.equal(parseTool(statusRes).agent, 'agent-a');

      const sendRes = await serverA.handleRequest(call(2, 'send', {
        to: 'agent-b',
        marker: 'QUESTION',
        subject: 'PROJ-77 in-process test',
        body: 'Fast path!',
        needs: 'answer',
      }));
      assert.equal(sendRes.result.isError, false);
      const sentId = parseTool(sendRes).envelope.id;

      const unreadRes = await serverB.handleRequest(req(3, 'resources/read', { uri: 'agent-bus://inbox/unread' }));
      const unread = JSON.parse(unreadRes.result.contents[0].text);
      assert.equal(unread.length, 1);
      assert.equal(unread[0].id, sentId);
      assert.equal('body' in unread[0], false);

      const threadRes = await serverB.handleRequest(req(4, 'resources/read', { uri: 'agent-bus://threads/PROJ-77' }));
      assert.equal(JSON.parse(threadRes.result.contents[0].text).length, 1);

      const roomCreate = await serverA.handleRequest(call(5, 'room_create', { room: 'inproc-room', purpose: 'fast room', private: false }));
      assert.equal(roomCreate.result.isError, false);
      const roomRes = await serverA.handleRequest(req(6, 'resources/read', { uri: 'agent-bus://rooms/inproc-room' }));
      assert.equal(JSON.parse(roomRes.result.contents[0].text).name, 'inproc-room');

      const paused = await serverA.handleRequest(call(7, 'extension_pause', { name: 'audit' }));
      assert.equal(parseTool(paused).paused, true);
      const extRes = await serverA.handleRequest(req(8, 'resources/read', { uri: 'agent-bus://extensions/audit' }));
      assert.equal(JSON.parse(extRes.result.contents[0].text).extensions.audit.paused, true);
      const resumed = await serverA.handleRequest(call(9, 'extension_resume', { name: 'audit' }));
      assert.equal(parseTool(resumed).paused, false);

      const replyRes = await serverB.handleRequest(call(10, 'reply', { id: sentId, body: 'Replied in-process' }));
      assert.equal(replyRes.result.isError, false);
      assert.deepEqual(parseTool(replyRes).acked, [sentId]);

      const threadsRes = await serverA.handleRequest(call(11, 'threads'));
      assert.ok(parseTool(threadsRes).some((t) => t.thread === 'PROJ-77'));
    } finally {
      await busA.close();
      await busB.close();
    }
  });

  it('surfaces subscription errors via onError and MCP notifications/message rather than swallowing them', async () => {
    const errors = [];
    const outputChunks = [];
    const inputStream = new PassThrough();
    const outputStream = new PassThrough();
    outputStream.on('data', (chunk) => outputChunks.push(chunk.toString('utf8')));

    let failedOnce = false;
    const failingSub = {
      async subscribe() {
        failedOnce = true;
        throw new Error('synthetic subscription failure');
      },
      close() {},
    };

    const server = createMcpServer({
      onError: (err, info) => errors.push({ message: err.message, info }),
      subscriptions: new Map([['agent-bus://inbox/unread', failingSub]]),
    });

    const serving = server.serve(inputStream, outputStream);
    inputStream.write(JSON.stringify(req(1, 'resources/subscribe', { uri: 'agent-bus://inbox/unread' })) + '\n');
    inputStream.end();
    await serving;

    assert.equal(failedOnce, true);
    assert.equal(errors.length, 1);
    assert.match(errors[0].message, /synthetic subscription failure/);
    const lines = outputChunks.join('').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(lines[0].error.code, -32603);
  });
});
