import { agentToken } from './adapters/nats-subjects.mjs';
import { AGENT_RE } from './envelope.mjs';
import {
  authorityGrants,
  directoryGrants,
  extensionGrants,
  mailboxGrants,
  mergeGrants,
  messagingGrants,
  protocolPublisherGrants,
  protocolReaderGrants,
} from './nats-grants.mjs';

// Render a NATS server configuration for one shared Agent Bus deployment. Logins come from a small spec; their
// publish and subscribe lists come from nats-grants.mjs, which test/nats-broker-grants.test.mjs proves on a real broker.
// Passwords never appear: each login reads `$NATS_PASS_<LOGIN>` from the broker's environment.

const LOGIN_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const RESERVED = new Set(['ops', 'authority']);
const BUCKET_RE = /^[A-Za-z0-9_-]{1,64}$/;
const PATH_RE = /^\/[A-Za-z0-9_./-]+$/;
const PERSON_ROLES = new Set(['agent', 'extension']);
const bad = (msg) => {
  throw new Error('broker spec: ' + msg);
};

export const passwordVariable = (login) => 'NATS_PASS_' + login.toUpperCase().replace(/-/g, '_');
export const inboxPrefixFor = (login) => '_INBOX.' + login.replace(/-/g, '_');

/** Normalise and check a spec. Returns a frozen copy with defaults filled in. */
export function checkSpec(spec) {
  const namespaces = spec.namespaces ?? [spec.namespace ?? 'bus'];
  if (!Array.isArray(namespaces) || !namespaces.length || new Set(namespaces).size !== namespaces.length) {
    bad('namespaces must be a list of different names');
  }
  for (const n of namespaces) {
    if (!/^[A-Za-z][A-Za-z0-9_-]{0,47}$/.test(n)) bad(`namespace "${n}" is not a valid name`);
  }
  const port = spec.port ?? 4222;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    bad('port must be an integer between 1 and 65535');
  }
  const buckets = { mailbox: 'AGENT_BUS_MAILBOX', identity: 'AGENT_BUS_IDENTITIES', protocol: 'AGENT_BUS_PROTOCOL', ...spec.buckets };
  for (const [k, v] of Object.entries(buckets)) {
    if (!BUCKET_RE.test(v)) bad(`bucket ${k} is not a valid name`);
  }
  const tls = spec.tls;
  if (!tls || [tls.cert_file, tls.key_file].some((p) => !PATH_RE.test(p ?? ''))) {
    bad('tls.cert_file and tls.key_file must be absolute paths inside the broker container');
  }
  if (!PATH_RE.test(spec.store_dir ?? '/data')) bad('store_dir must be an absolute path');
  const rawPeople = spec.people ?? [];
  const rawExtensions = spec.extensions ?? [];
  if (!Array.isArray(rawPeople) || !Array.isArray(rawExtensions)) {
    bad('people and extensions must be lists');
  }
  if (!rawPeople.length && !rawExtensions.length) bad('list at least one person');
  const seen = new Set();
  const seenVars = new Set(['ops', 'authority'].map(passwordVariable));
  const seenInboxes = new Set(['ops', 'authority'].map(inboxPrefixFor));
  const agents = new Set();

  const checkLogin = (login) => {
    if (!LOGIN_RE.test(login ?? '') || RESERVED.has(login)) {
      bad(`login "${login}" must be lowercase letters, digits, - or _, and not ops or authority`);
    }
    if (seen.has(login)) bad(`login "${login}" is listed twice`);
    seen.add(login);
    const pwVar = passwordVariable(login);
    const inbox = inboxPrefixFor(login);
    if (seenVars.has(pwVar) || seenInboxes.has(inbox)) {
      bad(`login "${login}" collides with another login after normalization`);
    }
    seenVars.add(pwVar);
    seenInboxes.add(inbox);
  };

  const checkExtensionEntry = (e) => {
    checkLogin(e?.login);
    if (e.publisher) bad(`extension login "${e.login}" may not publish the protocol`);
    if (e.bridge !== undefined && typeof e.bridge !== 'boolean') {
      bad(`extension login "${e.login}" bridge must be a boolean`);
    }
    if (e.agents !== undefined) {
      if (!Array.isArray(e.agents) || e.agents.some((a) => !AGENT_RE.test(a))) {
        bad(`extension login "${e.login}" agents must be valid agent IDs`);
      }
    }
    if (e.namespaces !== undefined) {
      if (!Array.isArray(e.namespaces) || !e.namespaces.length || e.namespaces.some((n) => !namespaces.includes(n))) {
        bad(`extension login "${e.login}" namespaces must be a subset of deployment namespaces`);
      }
    }
  };

  const people = [];
  const extensions = [];
  for (const p of rawPeople) {
    const role = p?.role ?? 'agent';
    if (!PERSON_ROLES.has(role)) bad(`login "${p?.login}" has unknown role "${role}"`);
    if (role === 'extension') {
      checkExtensionEntry(p);
      extensions.push({
        login: p.login,
        role: 'extension',
        bridge: Boolean(p.bridge),
        ...(p.agents?.length ? { agents: [...p.agents] } : {}),
        ...(p.namespaces ? { namespaces: [...p.namespaces] } : {}),
      });
      continue;
    }
    checkLogin(p.login);
    if (!Array.isArray(p.agents) || !p.agents.length) bad(`login "${p.login}" needs at least one agent`);
    for (const a of p.agents) {
      if (!AGENT_RE.test(a)) bad(`agent "${a}" is not a valid agent ID`);
      if (agents.has(a)) bad(`agent "${a}" belongs to two logins`);
      agents.add(a);
    }
    people.push(p);
  }
  for (const e of rawExtensions) {
    checkExtensionEntry(e);
    extensions.push({
      login: e.login,
      role: 'extension',
      bridge: Boolean(e.bridge),
      ...(e.agents?.length ? { agents: [...e.agents] } : {}),
      ...(e.namespaces ? { namespaces: [...e.namespaces] } : {}),
    });
  }
  if (people.filter((p) => p.publisher).length > 1) bad('only one login may publish the protocol');
  return Object.freeze({
    namespace: namespaces[0],
    namespaces,
    buckets,
    tls,
    store_dir: spec.store_dir ?? '/data',
    port,
    ops: spec.ops !== false,
    people,
    extensions,
  });
}

/** The permissions of every login in the deployment, keyed by login name. `ops` has none: it is unrestricted. */
export function loginGrants(input) {
  const spec = checkSpec(input);
  const { namespaces, buckets } = spec;
  const out = {};
  if (spec.ops) out.ops = null;
  out.authority = mergeGrants(
    ...namespaces.map((namespace) => authorityGrants({ namespace, inboxPrefix: inboxPrefixFor('authority') })),
    directoryGrants({ bucket: buckets.identity, inboxPrefix: inboxPrefixFor('authority'), write: false }),
    protocolReaderGrants({ bucket: buckets.protocol, inboxPrefix: inboxPrefixFor('authority'), receipts: false }),
  );
  for (const p of spec.people) {
    const inboxPrefix = inboxPrefixFor(p.login);
    out[p.login] = mergeGrants(
      ...namespaces.flatMap((namespace) => p.agents.map((agent) => messagingGrants({ namespace, agent }))),
      ...p.agents.map((agent) => mailboxGrants({ bucket: buckets.mailbox, agent, records: true, inboxPrefix })),
      directoryGrants({ bucket: buckets.identity, inboxPrefix }),
      p.publisher
        ? protocolPublisherGrants({ bucket: buckets.protocol, inboxPrefix })
        : protocolReaderGrants({ bucket: buckets.protocol, session: '*', inboxPrefix }),
    );
  }
  for (const ext of spec.extensions) {
    const inboxPrefix = inboxPrefixFor(ext.login);
    const targetNamespaces = ext.namespaces ?? namespaces;
    out[ext.login] = mergeGrants(
      ...targetNamespaces.map((namespace) =>
        extensionGrants({
          namespace,
          inboxPrefix,
          bridge: Boolean(ext.bridge),
          agents: ext.agents ?? null,
          identityBucket: ext.bridge ? buckets.identity : null,
          protocolBucket: ext.bridge ? buckets.protocol : null,
        }),
      ),
    );
  }
  return out;
}

const list = (items) => '[' + items.map((s) => JSON.stringify(s)).join(', ') + ']';

/** The nats-server configuration text. */
export function renderBrokerConfig(input) {
  const spec = checkSpec(input);
  const grants = loginGrants(spec);
  const lines = [
    '# Generated by agent-bus from a deployment spec. Do not put passwords in this file:',
    '# each login reads its password from the broker environment variable shown beside it.',
    'host: 0.0.0.0',
    'port: ' + spec.port,
    'jetstream { store_dir: ' + JSON.stringify(spec.store_dir) + ' }',
    'tls { cert_file: ' + JSON.stringify(spec.tls.cert_file) + ', key_file: ' + JSON.stringify(spec.tls.key_file) + ', timeout: 5 }',
    'authorization {',
    '  users = [',
  ];
  for (const [login, g] of Object.entries(grants)) {
    const parts = ['user: ' + JSON.stringify(login), 'password: $' + passwordVariable(login)];
    if (g) parts.push(`permissions: { publish: { allow: ${list(g.publish.allow)} }, subscribe: { allow: ${list(g.subscribe.allow)} } }`);
    lines.push('    { ' + parts.join(', ') + ' },');
  }
  lines.push('  ]', '}');
  return lines.join('\n') + '\n';
}

/** What each client or the authority must set so its inbox matches its grant, and which agent tokens it covers. */
export function clientSettings(input) {
  const spec = checkSpec(input);
  return Object.fromEntries([
    ['authority', { inbox_prefix: inboxPrefixFor('authority') }],
    ...spec.people.map((p) => [
      p.login,
      { inbox_prefix: inboxPrefixFor(p.login), agents: Object.fromEntries(p.agents.map((a) => [a, agentToken(a)])) },
    ]),
    ...spec.extensions.map((ext) => [
      ext.login,
      {
        role: 'extension',
        bridge: Boolean(ext.bridge),
        inbox_prefix: inboxPrefixFor(ext.login),
        ...(ext.agents?.length ? { agents: Object.fromEntries(ext.agents.map((a) => [a, agentToken(a)])) } : {}),
      },
    ]),
  ]);
}
