import { ensureIdentity, listIdentitySessions, publicIdentity, importIdentityBinding, parseMetadataList, META_KEY_RE } from './identity.mjs';
import { BusError } from './errors.mjs';

export { identityEnvironment, mcpHostEnvironment } from './identity-host.mjs';

export function formatIdentityList(sessions) {
  if (!sessions.length) return 'no sessions';
  return sessions
    .map((s) => {
      const metaEntries = Object.entries(s.metadata ?? {});
      const parts = [
        s.address,
        `alias=${s.alias}`,
        `host=${s.host ?? '-'}`,
        `repo=${s.repository ?? '-'}`,
        `mailbox=${s.mailbox}`,
        ...(s.principal ? [`principal=${s.principal}`] : []),
        ...(metaEntries.length ? [`meta=${metaEntries.map(([k, v]) => `${k}=${v}`).join(',')}`] : []),
        `lease=${s.lease_active ? 'active' : 'inactive'}`,
        ...(s.lease_until ? [`until=${s.lease_until}`] : []),
      ];
      return parts.join('  ');
    })
    .join('\n');
}

export async function identityCommand({ args = [], flags = {}, config, env, cwd, principal = config.agent, now }) {
  const [op = 'status', arg, ...extra] = args;
  if (extra.length) throw new BusError('usage', 'Unexpected identity argument.');
  const meta = flags.meta !== undefined ? parseMetadataList(flags.meta) : undefined;
  const clearMeta = flags['clear-meta'] === true;
  if (meta !== undefined && !['ensure', 'list'].includes(op)) {
    throw new BusError('usage', '--meta applies only to identity ensure or identity list.');
  }
  if (clearMeta && op !== 'ensure') {
    throw new BusError('usage', '--clear-meta applies only to identity ensure.');
  }
  const opts = {
    config,
    env,
    cwd,
    principal,
    hook: env?.AGENT_BUS_STARTUP_HOOK === '1',
    host: op === 'list' ? undefined : flags.host,
    session: flags.session,
    title: flags.title,
    repository: flags.repository,
    ...(op === 'ensure' && meta !== undefined ? { metadata: meta } : {}),
    ...(op === 'ensure' && clearMeta ? { clearMeta: true } : {}),
  };
  switch (op) {
    case 'status':
    case 'ensure':
    case 'takeover':
    case 'list':
      if (arg !== undefined) throw new BusError('usage', 'Unexpected identity argument.');
      if (op === 'takeover') opts.takeover = true;
      break;
    case 'rename':
    case 'join':
    case 'lookup':
      if (typeof arg !== 'string' || !arg.trim()) throw new BusError('usage', 'Supply the mailbox name.');
      if (op !== 'lookup') opts[op] = arg;
      break;
    case 'export-binding':
    case 'import-binding':
      if (!arg) throw new BusError('usage', 'Supply a private absolute binding file.');
      if (op === 'import-binding') importIdentityBinding(opts, arg, flags.replace === true);
      break;
    default:
      throw new BusError('usage', 'Choose identity ensure, status, list, lookup, rename, join, takeover, export-binding or import-binding.');
  }

  if (op === 'list') {
    return await listIdentitySessions({
      config,
      env,
      principal,
      repo: flags.repo,
      host: flags.host,
      active: flags.active === true,
      ...(meta !== undefined ? { meta } : {}),
      ...(now ? { now } : {}),
    });
  }

  const id = await ensureIdentity(opts);
  if (op === 'lookup') {
    if (!id.online) throw new BusError('directory_offline', 'Lookup needs the authoritative directory.');
    const result = id.lookup(arg);
    if (!result) throw new BusError('unknown_recipient', 'No eligible session matches this name.');
    return result;
  }
  if (op === 'export-binding') id.exportBinding(arg);

  const result = publicIdentity(id);
  if (op === 'ensure' && id.writable) {
    const { protocolRuntime } = await import('./protocol-runtime.mjs');
    const runtime = await protocolRuntime({ config, env, identity: id });
    try {
      const loaded = await runtime.reload({ deliver: true });
      result.protocol_revision = loaded.revision;
      result.protocol_instructions = loaded.bundle.instructions;
    } finally {
      await runtime.close();
    }
  }
  return result;
}

function metaArgs(meta) {
  if (!meta || typeof meta !== 'object') return [];
  return Object.entries(meta).flatMap(([k, v]) => {
    if (typeof k !== 'string' || !META_KEY_RE.test(k) || typeof v !== 'string') {
      throw new BusError('bad_metadata', `Invalid metadata entry "${String(k).slice(0, 32)}".`);
    }
    return ['--meta', `${k}=${v}`];
  });
}

function tool(verb, description, field) {
  return {
    name: `identity_${verb}`,
    description,
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: field ? { [field]: { type: 'string', minLength: 1, maxLength: 256 } } : {},
      required: field ? [field] : [],
    },
    command: (a) => ['identity', '--', verb, ...(field ? [a[field]] : [])],
  };
}

export const identityTools = [
  {
    name: 'identity_ensure',
    description: 'Register or resume this host session and return its stable mailbox address. Optional metadata is strictly advisory display data and grants zero permissions.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        metadata: { type: 'object', maxProperties: 8, additionalProperties: { type: 'string', minLength: 1, maxLength: 64 } },
        clear_meta: { type: 'boolean' },
      },
      required: [],
    },
    command: (a) => [
      'identity',
      ...(a.clear_meta || (a.metadata !== undefined && !Object.keys(a.metadata).length) ? ['--clear-meta'] : []),
      ...(a.metadata && Object.keys(a.metadata).length ? metaArgs(a.metadata) : []),
      '--',
      'ensure',
    ],
  },
  {
    name: 'identity_list',
    description: 'List visible peer session mailboxes, optionally filtered by repository slug, host, active lease or advisory metadata.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        repo: { type: 'string', minLength: 1, maxLength: 256 },
        host: { type: 'string', minLength: 1, maxLength: 256 },
        active: { type: 'boolean' },
        metadata: { type: 'object', maxProperties: 8, additionalProperties: { type: 'string', minLength: 1, maxLength: 64 } },
      },
      required: [],
    },
    command: (a) => [
      'identity',
      ...(a.repo !== undefined ? ['--repo', a.repo] : []),
      ...(a.host !== undefined ? ['--host', a.host] : []),
      ...(a.active ? ['--active'] : []),
      ...metaArgs(a.metadata),
      '--',
      'list',
    ],
  },
  tool('lookup', 'Resolve one authorized address or alias. Ambiguous aliases require a full address.', 'name'),
  tool('rename', 'Change this session’s display alias while retaining its established address and mailbox.', 'name'),
  tool('join', 'Explicitly join an authorized shared mailbox.', 'name'),
  tool('takeover', 'Transfer the writable lease to this connection for the session whose binding it holds.'),
];
