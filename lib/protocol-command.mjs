import fs from 'node:fs';
import path from 'node:path';
import { BusError } from './errors.mjs';
import { validateBundle, checkCapabilities } from './protocol-bundle.mjs';
import { canonical, hash, initProtocolKeys } from './protocol-keys.mjs';
import { parseProtocolMarkdown, renderProtocolMarkdown } from './protocol-markdown.mjs';
import { protocolRuntime } from './protocol-runtime.mjs';
import { ProtocolSource } from './protocol-source.mjs';
import { DEFAULT_SOURCE, PROTOCOL_SOURCE_TYPES, createProtocolSource } from './protocol-sources.mjs';

class MarkdownFallbackSource extends ProtocolSource {
  get type() {
    return 'markdown';
  }

  compile({ address, id, version = 1, title, bundleId, content }) {
    if (typeof content !== 'string') usage('Supply the source markdown.');
    const ref = address || id || bundleId || 'markdown';
    const parsedVersion = version === undefined || version === null || version === ''
      ? 1
      : (/^\d+$/.test(String(version)) ? Number(version) : String(version));
    const sourceTitle = title || ref;
    return parseProtocolMarkdown(content, {
      title,
      bundleId,
      source: { type: 'markdown', ref, version: parsedVersion, title: sourceTitle },
    });
  }

  render(head) {
    return renderProtocolMarkdown(head);
  }
}

function resolveProtocolSource(type = DEFAULT_SOURCE) {
  if (Object.hasOwn(PROTOCOL_SOURCE_TYPES, type)) {
    return createProtocolSource(type);
  }
  if (type === 'markdown') {
    return new MarkdownFallbackSource();
  }
  return createProtocolSource(type);
}

const LIMIT_BYTES = 256 * 1024;
const usage = (message) => {
  throw new BusError('usage', message);
};

async function readInput(file, cwd, what) {
  if (typeof file !== 'string' || !file) usage(`Supply ${what} using --in FILE or --in - for stdin.`);
  const stream = file === '-' ? process.stdin : fs.createReadStream(path.resolve(cwd, file));
  let size = 0;
  const chunks = [];
  for await (const data of stream) {
    const chunk = Buffer.from(data);
    size += chunk.length;
    if (size > LIMIT_BYTES) throw new BusError('invalid_protocol', 'The input exceeds 256 KiB.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function readBundle(file, cwd) {
  const text = await readInput(file, cwd, 'a JSON bundle');
  try {
    return JSON.parse(text);
  } catch {
    throw new BusError('invalid_protocol', 'The protocol bundle must be a single JSON object.');
  }
}

function writer(identity) {
  if (!identity?.writable) {
    throw new BusError('protocol_forbidden', 'A writable session must publish protocol changes.');
  }
  return identity.principal ?? identity.agent;
}

export async function protocolCommand({
  args = [],
  flags = {},
  config,
  env,
  cwd = process.cwd(),
  identity,
  emit,
  onError = () => {},
}) {
  const [op = 'show', target, ...extra] = args;
  if (op !== 'switch' && (extra.length || (target !== undefined && op !== 'rollback'))) {
    usage('Unexpected protocol argument.');
  }
  if (op === 'init') {
    const actor = writer(identity);
    if (config.protocol?.publishers && !config.protocol.publishers.includes(actor)) {
      throw new BusError('protocol_forbidden', 'Protocol key initialization requires a configured publisher.');
    }
    return initProtocolKeys({ config });
  }
  if (op === 'compile') {
    const sourceType = flags.source ?? DEFAULT_SOURCE;
    const isConfluence = sourceType === 'confluence';
    const inferredRef = !isConfluence && !flags.url && !flags['page-id']
      ? (flags.ref ?? (flags.in && flags.in !== '-' ? path.basename(flags.in) : 'inline'))
      : undefined;
    const result = resolveProtocolSource(sourceType).compile({
      address: flags.url,
      id: flags['page-id'],
      ...(inferredRef !== undefined ? { ref: inferredRef } : {}),
      version: flags['page-version'],
      title: flags.title,
      bundleId: flags['bundle-id'],
      content: await readInput(flags.in, cwd, isConfluence ? 'the page markdown' : 'the source markdown'),
    });
    const { bundle, ...summary } = result;
    if (flags.out === undefined) return { valid: true, ...summary, source: bundle.source, bundle };
    const file = path.resolve(cwd, flags.out);
    fs.writeFileSync(file, JSON.stringify(bundle, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    return { valid: true, ...summary, source: bundle.source, out: file };
  }
  if (op === 'validate') {
    const bundle = validateBundle(await readBundle(flags.in, cwd));
    checkCapabilities(bundle);
    return { valid: true, id: bundle.id, digest: hash(canonical(bundle)) };
  }

  const runtime = await protocolRuntime({ config, env, identity });
  try {
    const registry = runtime.registry;
    switch (op) {
      case 'watch': {
        const controller = new AbortController();
        const stop = () => controller.abort();
        const done = new Promise((resolve) => controller.signal.addEventListener('abort', resolve, { once: true }));
        const seconds = flags.timeout === undefined ? undefined : Number(flags.timeout);
        if (seconds !== undefined && (!Number.isFinite(seconds) || seconds < 0 || seconds > 2_147_483)) {
          usage('Supply a finite, nonnegative --timeout in seconds.');
        }
        process.once('SIGTERM', stop);
        process.once('SIGINT', stop);
        if (process.connected) process.once('disconnect', stop);
        const timer = seconds === undefined ? null : setTimeout(stop, seconds * 1000);
        let subscription;
        try {
          subscription = await runtime.watch(
            (head) => {
              if (flags.notify) emit({ revision: head.revision, sequence: head.sequence });
              else emit(head);
            },
            { signal: controller.signal, deliver: !flags.notify, onError: (e) => onError(e.message) },
          );
          await done;
        } finally {
          subscription?.close();
          clearTimeout(timer);
          process.removeListener('SIGTERM', stop);
          process.removeListener('SIGINT', stop);
          process.removeListener('disconnect', stop);
        }
        return;
      }

      case 'show':
      case 'reload':
        return await runtime.reload({ deliver: true });

      case 'versions':
        return await registry.versions();

      case 'export': {
        const page = resolveProtocolSource(flags.source).render(await registry.current());
        if (flags.out === undefined) return { ...page };
        const file = path.resolve(cwd, flags.out);
        const { markdown, ...summary } = page;
        fs.writeFileSync(file, markdown, { flag: 'wx', mode: 0o644 });
        return { ...summary, out: file };
      }

      case 'status': {
        const versions = await registry.versions();
        const active = versions[0];
        const result = { active, staged: await registry.staged() };
        if (flags.agents) {
          result.agents = await registry.receipts();
          const sessions = await identity?.visibleSessions?.() ?? [];
          const latest = new Map();
          for (const row of result.agents) {
            if (!latest.has(row.session)) latest.set(row.session, row);
          }
          result.coverage = sessions.map((session) => {
            const last = latest.get(session.address);
            return {
              session: session.address,
              agent: session.agent,
              lease_active: session.lease_active ?? session.online ?? false,
              status: last?.revision === active.revision ? last.status : 'pending',
              last_revision: last?.revision ?? null,
            };
          });
        }
        return result;
      }

      case 'publish': {
        const actor = writer(identity);
        const bundle = validateBundle(await readBundle(flags.in, cwd));
        checkCapabilities(bundle);
        return await registry.publish(bundle, { actor, expectedRevision: flags.expected });
      }

      case 'switch': {
        const actor = writer(identity);
        const head = await registry.current();
        const routes = [target, ...extra].filter(Boolean);
        if (flags.clear ? routes.length : !routes.length) {
          usage(flags.clear ? 'Use --clear without route names.' : 'Name at least one route, for example: protocol switch slack.');
        }
        for (const name of routes) {
          if (!config.adapters?.[name] && !flags.force) {
            usage(`Route ${name} is not an adapter in this configuration. Add it first, or pass --force to publish it for agents that have it.`);
          }
        }
        const next = { ...head.bundle, capabilities: [...new Set([...head.bundle.capabilities, 'routes-v1'])] };
        if (flags.clear) delete next.routes;
        else next.routes = routes;
        const bundle = validateBundle(next);
        checkCapabilities(bundle);
        return await registry.publish(bundle, { actor, expectedRevision: flags.expected ?? head.revision });
      }

      case 'rollback':
        if (Boolean(target) === Boolean(flags.revision)) usage('Choose one rollback revision.');
        return await registry.rollback(target ?? flags.revision, {
          actor: writer(identity),
          expectedRevision: flags.expected,
        });

      case 'resume':
        return await registry.resume({ actor: writer(identity), expectedRevision: flags.expected });

      case 'abort':
        return await registry.abortStage({
          actor: writer(identity),
          expectedRevision: flags.expected,
          reason: flags.reason,
        });

      default:
        usage('Choose protocol show, reload, compile, export, validate, init, publish, switch, rollback, resume, abort, versions or status.');
    }
  } finally {
    await runtime.close();
  }
}

const rev = { type: 'string', pattern: '^[a-f0-9]{64}$' };
const bundleSchema = { type: 'object' };

function tool(name, description, properties, required, command) {
  return {
    name: `protocol_${name}`,
    description,
    inputSchema: { type: 'object', additionalProperties: false, properties, required },
    command,
  };
}

const simple = (name, description) => tool(name, description, {}, [], () => ['protocol', name]);
const input = (args, data) => ({ args, stdin: JSON.stringify(data) });

export const protocolTools = [
  simple('show', 'Read the active verified revision, enforceable rules and written instructions into this session.'),
  simple('reload', 'Reload the current protocol into this session and record delivery of its written instructions.'),
  simple('versions', 'List the signed protocol history, newest activation first.'),
  tool(
    'export',
    'Render the active revision as markdown for a backup copy using a registered protocol source (default: confluence). Returns the markdown; nothing is written.',
    {
      source: { type: 'string', pattern: '^[a-z][a-z0-9_-]{0,31}$', description: 'Protocol source type (default: confluence).' },
    },
    [],
    (a) => ['protocol', 'export', ...(a.source ? ['--source', a.source] : [])],
  ),
  simple('init', 'Initialize the local publisher signing keys and return their paths and public fingerprint.'),
  tool(
    'status',
    'Show the active and staged revisions. Include signed session receipts when agents is true.',
    { agents: { type: 'boolean', description: 'Include per-session delivery receipts and coverage.' } },
    [],
    (a) => ['protocol', 'status', ...(a.agents ? ['--agents'] : [])],
  ),
  tool(
    'compile',
    'Build and validate a bundle from markdown content this session has already read (supports registered protocol sources such as confluence or markdown). Returns the bundle for protocol_publish. Nothing is published.',
    {
      source: { type: 'string', pattern: '^[a-z][a-z0-9_-]{0,31}$', description: 'Protocol source type (default: confluence).' },
      url: { type: 'string', maxLength: 2048, description: 'Source document URL or reference.' },
      page_version: { type: 'integer', minimum: 1, description: 'Source document version number.' },
      title: { type: 'string', maxLength: 200, description: 'Protocol document title.' },
      markdown: { type: 'string', maxLength: 262144, description: 'Protocol document markdown body.' },
      page_id: { type: 'string', pattern: '^[0-9]{1,24}$', description: 'Optional numeric page identifier.' },
      bundle_id: { type: 'string', pattern: '^[a-z][a-z0-9.-]{0,63}$', description: 'Optional explicit protocol bundle id.' },
    },
    ['title', 'markdown'],
    (a) => ({
      args: [
        'protocol',
        'compile',
        ...(a.source ? ['--source', a.source] : []),
        ...(a.url !== undefined ? ['--url', a.url] : []),
        ...(a.page_version !== undefined ? ['--page-version', String(a.page_version)] : []),
        '--title',
        a.title,
        '--in',
        '-',
        ...(a.page_id ? ['--page-id', a.page_id] : []),
        ...(a.bundle_id ? ['--bundle-id', a.bundle_id] : []),
      ],
      stdin: a.markdown,
    }),
  ),
  tool(
    'validate',
    'Validate a proposed bundle without publishing it.',
    { bundle: bundleSchema },
    ['bundle'],
    (a) => input(['protocol', 'validate', '--in', '-'], a.bundle),
  ),
  tool(
    'publish',
    'Validate, sign and publish a bundle if the active revision matches expected_revision.',
    { bundle: bundleSchema, expected_revision: rev },
    ['bundle', 'expected_revision'],
    (a) => input(['protocol', 'publish', '--expected', a.expected_revision, '--in', '-'], a.bundle),
  ),
  tool(
    'switch',
    'Switch every agent that follows this protocol to the named routes (adapters each machine already has configured), or return to each machine\'s own routes with clear. Needs the publisher key.',
    { routes: { type: 'array', items: { type: 'string', pattern: '^[a-z][a-z0-9_-]{0,31}$' }, maxItems: 8 }, clear: { type: 'boolean' } },
    [],
    (a) => ['protocol', 'switch', ...(a.routes ?? []), ...(a.clear ? ['--clear'] : [])],
  ),
  tool(
    'rollback',
    'Reactivate an earlier verified bundle as a new signed revision.',
    { revision: rev, expected_revision: rev },
    ['revision', 'expected_revision'],
    (a) => ['protocol', 'rollback', '--expected', a.expected_revision, '--revision', a.revision],
  ),
  tool(
    'resume',
    'Complete an interrupted signed publication after the messaging authorities recover.',
    { expected_revision: rev },
    ['expected_revision'],
    (a) => ['protocol', 'resume', '--expected', a.expected_revision],
  ),
];
