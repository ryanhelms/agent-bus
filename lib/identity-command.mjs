import { ensureIdentity, listIdentitySessions, publicIdentity, importIdentityBinding } from './identity.mjs';
import { BusError } from './errors.mjs';

export { identityEnvironment, mcpHostEnvironment } from './identity-host.mjs';

export function formatIdentityList(sessions) {
  if (!sessions.length) return 'no sessions';
  return sessions
    .map((s) => {
      const parts = [
        s.address,
        `alias=${s.alias}`,
        `host=${s.host ?? '-'}`,
        `repo=${s.repository ?? '-'}`,
        `mailbox=${s.mailbox}`,
        ...(s.principal ? [`principal=${s.principal}`] : []),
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
  tool('ensure', 'Register or resume this host session and return its stable mailbox address.'),
  {
    name: 'identity_list',
    description: 'List visible peer session mailboxes, optionally filtered by repository slug, host or active lease.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        repo: { type: 'string', minLength: 1, maxLength: 256 },
        host: { type: 'string', minLength: 1, maxLength: 256 },
        active: { type: 'boolean' },
      },
      required: [],
    },
    command: (a) => [
      'identity',
      ...(a.repo !== undefined ? ['--repo', a.repo] : []),
      ...(a.host !== undefined ? ['--host', a.host] : []),
      ...(a.active ? ['--active'] : []),
      '--',
      'list',
    ],
  },
  tool('lookup', 'Resolve one authorized address or alias. Ambiguous aliases require a full address.', 'name'),
  tool('rename', 'Change this session’s display alias while retaining its established address and mailbox.', 'name'),
  tool('join', 'Explicitly join an authorized shared mailbox.', 'name'),
  tool('takeover', 'Transfer the writable lease to this connection for the session whose binding it holds.'),
];
