import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from './config.mjs';
import { createContext } from './context.mjs';
import { BusError } from './errors.mjs';
import { normalizeRule } from './enroll-auto.mjs';
import { ExtensionHost, FileExtensionStore, MemoryExtensionStore, selectNatsBackboneConfig } from './extensions/host.mjs';
import { hash, launchIdentity } from './identity-host.mjs';
import { scrubText } from './secrets.mjs';
import { asArray, readJson } from './util.mjs';

/**
 * `agent-bus doctor`: read-only checks of this machine's setup. It never enrols, never writes a
 * config file, and never prints a credential: not its value, not its length, only "present" or
 * "missing". Each problem comes with one fix line.
 *
 * Levels: ok, warn, fail (or skip, which is omitted from the report).
 * Exit code: 0 all ok, 1 any fail, 4 warnings only.
 */
export const DOCTOR_NEED_MARKERS = Object.freeze(['ACK', 'ANSWER', 'QUESTION', 'PROGRESS']);
export const SLOW_READ_MS = 5000;
export const STALE_RECORD_MIN = 30;

const rank = { ok: 0, warn: 1, fail: 2 };
const covers = (list, marker) => {
  const l = asArray(list);
  return l.includes('*') || l.includes(marker);
};

function inspectOpenSession({ config, env, cwd }) {
  const start = launchIdentity({ config, env, cwd });
  const file = path.join(start.stateDir, 'sessions', hash(start.slot + '\0') + '.json');
  let bind = null;
  try {
    bind = readJson(file, null);
  } catch {
    bind = null;
  }
  const address = typeof bind?.last?.address === 'string' ? bind.last.address : null;
  const mailbox = typeof bind?.last?.mailbox === 'string' ? bind.last.mailbox : address;
  return { start, address, mailbox };
}

function recordEntry(checks, entry) {
  if (!entry || typeof entry !== 'object') return;
  if (entry.level === 'skip') return;
  const level = entry.level === 'fail' || entry.level === 'warn' ? entry.level : 'ok';
  const id = typeof entry.id === 'string' && entry.id.trim() ? entry.id.trim() : 'check';
  const text = scrubText(entry.text ?? '');
  const fix = entry.fix ? scrubText(entry.fix) : undefined;
  checks.push({ level, id, text, ...(fix ? { fix } : {}) });
}

function normalizeCheckResult(checks, result) {
  if (!result) return;
  if (Array.isArray(result)) {
    for (const item of result) recordEntry(checks, item);
    return;
  }
  if (typeof result === 'object' && 'id' in result && 'level' in result) {
    recordEntry(checks, result);
  }
}

/**
 * Pluggable DoctorCheck registry (GoF Strategy + Fixed Registry Table).
 *
 * Allows core subsystems, transport adapters, extensions, and SDK callers to
 * register read-only diagnostic checks `{ name, category, run(ctx) }`.
 */
export class DoctorRegistry {
  #checks = new Map();

  register(descriptor) {
    if (!descriptor || typeof descriptor !== 'object' || Array.isArray(descriptor)) {
      throw new BusError('bad_config', 'Doctor check descriptor must be an object');
    }
    const { name, category = 'custom', run } = descriptor;
    if (typeof name !== 'string' || !name.trim()) {
      throw new BusError('bad_config', 'Doctor check requires a non-empty name');
    }
    if (typeof category !== 'string' || !category.trim()) {
      throw new BusError('bad_config', `Doctor check "${name}" requires a non-empty category`);
    }
    if (typeof run !== 'function') {
      throw new BusError('bad_config', `Doctor check "${name}" requires a run(ctx) function`);
    }
    this.#checks.set(name.trim(), Object.freeze({
      name: name.trim(),
      category: category.trim(),
      run,
    }));
    return this;
  }

  unregister(name) {
    return this.#checks.delete(name);
  }

  has(name) {
    return this.#checks.has(name);
  }

  get(name) {
    return this.#checks.get(name);
  }

  list(category = null) {
    const all = [...this.#checks.values()];
    return category ? all.filter((entry) => entry.category === category) : all;
  }

  /**
   * Return a new child DoctorRegistry layering `extraChecks` without mutating this registry.
   */
  extend(extraChecks = []) {
    const next = new DoctorRegistry();
    for (const entry of this.#checks.values()) next.register(entry);
    for (const entry of extraChecks) next.register(entry);
    return next;
  }

  async runAll(doctorCtx) {
    for (const entry of this.#checks.values()) {
      try {
        const result = await entry.run(doctorCtx);
        normalizeCheckResult(doctorCtx.checks, result);
      } catch (err) {
        doctorCtx.add(
          'fail',
          `doctor.${entry.name}`,
          `check "${entry.name}" threw an error: ${scrubText(err?.message ?? 'unknown error')}`,
          'inspect the check configuration or run with --offline',
        );
      }
    }
  }
}

function isNetworkAdapter(name, adapter, config) {
  const cap = adapter?.capabilities?.()?.network;
  if (typeof cap === 'boolean') return cap;
  return ['nats', 'slack'].includes(config.adapters?.[name]?.type ?? name);
}

/**
 * Build the default read-only DoctorRegistry covering storage, registry/roles,
 * routes/adapters (+ adapter.doctorChecks), records, extensions, protocol keys,
 * identity directory, enrollment auto-approval, online health, and inbox read checks.
 */
export function createDefaultDoctorRegistry() {
  const registry = new DoctorRegistry();

  registry.register({
    name: 'mailbox',
    category: 'storage',
    async run(d) {
      const remote = d.ctx.mailbox?.type === 'nats';
      if (remote && d.offline) {
        d.checkState = false;
        d.add('ok', 'mailbox.storage', 'NATS JetStream configured; offline mode skips remote checks');
      } else if (remote) {
        try {
          await d.ctx.mailbox.health();
          d.checkState = true;
          d.add('ok', 'mailbox.storage', 'NATS JetStream mailbox is readable');
        } catch (err) {
          d.checkState = false;
          d.add(
            'fail',
            'mailbox.storage',
            `NATS JetStream mailbox check failed: ${scrubText(err?.message ?? 'unknown error')}`,
            'verify the agent identity, its mailbox bucket and its broker permissions',
          );
        }
      } else {
        d.checkState = true;
        d.add('ok', 'mailbox.storage', 'filesystem mailbox storage');
      }
    },
  });

  registry.register({
    name: 'registry',
    category: 'registry',
    async run(d) {
      const { router, config, self } = d;
      const agents = router.agents;
      if (!router.closed) {
        d.add('warn', 'registry.mode', 'the registry is empty: every sender is allowed', 'add the agents to registry.agents in the user config or registry.json');
      } else {
        d.add('ok', 'registry.mode', `registry has ${Object.keys(agents).length} agent(s)`);
        if (self && !(self in agents)) {
          d.add('fail', 'registry.self', `${self} is not in the registry`, `add ${self} with its may_send list to registry.agents (the coordinator keeps the registry)`);
        } else if (self) {
          const mine = agents[self]?.may_send;
          const missing = DOCTOR_NEED_MARKERS.filter((m) => !covers(mine, m));
          if (missing.length) d.add('warn', 'registry.may_send', `${self} may not send ${missing.join(', ')}`, `add ${missing.join(', ')} to may_send for ${self}`);
          else d.add('ok', 'registry.may_send', `${self} may send ${DOCTOR_NEED_MARKERS.join(', ')}`);
        }
        const lacking = DOCTOR_NEED_MARKERS.filter((m) => !covers(config.enroll?.default_may_send, m));
        if (lacking.length) {
          d.add('warn', 'enroll.default_may_send', `a newly enrolled agent may not send ${lacking.join(', ')}`, `add ${lacking.join(', ')} to enroll.default_may_send`);
        }
      }
      const holders = asArray(router.roles.coordinator);
      if (!holders.length) {
        d.add('warn', 'roles.coordinator', 'no coordinator role is defined', 'set registry.roles.coordinator in the user config to the coordinator agent, as your role table says');
      } else if (router.closed && holders.some((h) => !(h in agents))) {
        d.add(
          'fail',
          'roles.coordinator',
          `the coordinator role names ${holders.filter((h) => !(h in agents)).join(', ')}, which is not in the registry`,
          'correct registry.roles.coordinator or add the agent to the registry',
        );
      } else {
        d.add('ok', 'roles.coordinator', `coordinator is ${holders.join(', ')} (compare with your role table)`);
      }
    },
  });

  registry.register({
    name: 'adapters',
    category: 'adapters',
    async run(d) {
      const { config, ctx, router, env } = d;
      const agents = router.agents;
      for (const r of config.routes) {
        if (!ctx.adapters.has(r)) d.add('fail', `route.${r}`, `route ${r} has no adapter`, `add adapters.${r} to the config`);
      }

      for (const [name, adapter] of ctx.adapters) {
        for (const c of (await adapter.credentialSpec?.()) ?? []) {
          const present = typeof env[c.env] === 'string' && env[c.env] !== '';
          if (present) d.add('ok', `credential.${name}.${c.name}`, `${c.name}: present`);
          else {
            d.add(
              c.required ? 'fail' : 'warn',
              `credential.${name}.${c.name}`,
              `${c.name}: missing`,
              `provide ${c.name} in the environment (run through \`agent-bus enroll exec\` or the wrapper that reads the keychain)${c.required ? '' : '; without it the adapter polls instead of using push'}`,
            );
          }
        }
        if (d.checkState && (await router.state.isPaused(name))) {
          d.add('warn', `adapter.${name}.paused`, `${name} is paused`, `run \`agent-bus resume ${name}\``);
        }
        const users = config.adapters[name]?.users;
        if (users && typeof users === 'object') {
          const unknown = Object.keys(users).filter((u) => router.closed && !(u in agents));
          if (unknown.length) {
            d.add(
              'warn',
              `adapter.${name}.users`,
              `${unknown.join(', ')} can write as a person on ${name} but ${unknown.length > 1 ? 'have' : 'has'} no registry entry, so their messages are refused`,
              `add ${unknown.join(', ')} to registry.agents with kind "person"`,
            );
          }
        }
        if (typeof adapter.doctorChecks === 'function') {
          try {
            const custom = await adapter.doctorChecks({
              name,
              adapter,
              config,
              env,
              offline: d.offline,
              now: d.now,
              add: d.add,
            });
            normalizeCheckResult(d.checks, custom);
          } catch (err) {
            d.add(
              'fail',
              `adapter.${name}.checks`,
              `${name} doctorChecks failed: ${scrubText(err?.message ?? 'unknown error')}`,
              `inspect the ${name} adapter configuration`,
            );
          }
        }
      }
    },
  });

  registry.register({
    name: 'records',
    category: 'records',
    async run(d) {
      if (!d.checkState) return;
      try {
        const stale = (await d.ctx.sink.list('pending')).filter((r) => d.now() - Date.parse(r.created_at) > STALE_RECORD_MIN * 60_000);
        if (stale.length) {
          d.add('warn', 'records.stale', `${stale.length} record(s) have waited over ${STALE_RECORD_MIN} minutes to be flushed to the external record tracker`, 'run `agent-bus records next --json`');
        } else {
          d.add('ok', 'records.stale', 'no record waits past ' + STALE_RECORD_MIN + ' minutes');
        }
      } catch {
        d.add('warn', 'records.storage', 'the record queue could not be inspected', 'check its separate record-worker grants and queue configuration');
      }
    },
  });

  registry.register({
    name: 'extensions',
    category: 'extensions',
    async run(d) {
      const entries = Object.entries(d.config.extensions ?? {});
      if (entries.length === 0) return { level: 'skip', id: 'extensions' };

      const enabled = entries.filter(([, cfg]) => cfg?.enabled !== false);
      const backbone = selectNatsBackboneConfig(d.config);
      if (!backbone && enabled.length > 0) {
        d.add(
          'warn',
          'extensions.backbone',
          `${enabled.length} extension(s) configured without a NATS backbone adapter`,
          'configure a NATS adapter in adapters.<name> so extensions attach to the canonical NATS JetStream backbone',
        );
      } else if (backbone) {
        d.add('ok', 'extensions.backbone', `extensions bound to NATS backbone ${backbone.name} (${entries.length} configured)`);
      }

      const stateDir = path.join(d.config.root, 'state');
      if (fs.existsSync(stateDir)) {
        const store = new FileExtensionStore(stateDir, { readOnly: true });
        for (const [name, cfg] of entries) {
          if (cfg?.enabled === false) continue;
          if (await store.isPaused(name)) {
            d.add('warn', `extension.${name}.paused`, `extension ${name} is paused`, `run \`agent-bus extension resume ${name}\``);
          }
        }
      }

      if (d.offline) {
        d.add('ok', 'extensions.health', `${entries.length} extension(s) configured; offline mode skips live health checks`);
        return;
      }

      let host;
      try {
        host = new ExtensionHost({
          config: d.config,
          store: fs.existsSync(stateDir) ? new FileExtensionStore(stateDir, { readOnly: true }) : new MemoryExtensionStore(),
          env: d.env,
          pollMs: 0,
        });
        const health = await host.health();
        for (const [name, status] of Object.entries(health.extensions ?? {})) {
          if (status?.ok) {
            d.add('ok', `extension.${name}.health`, `extension ${name} (${status.mode ?? 'unknown'}) is healthy`);
          } else {
            d.add(
              'fail',
              `extension.${name}.health`,
              `extension ${name} health check failed: ${scrubText(status?.detail ?? status?.code ?? 'unhealthy')}`,
              `inspect extension ${name} configuration and credentials`,
            );
          }
        }
        for (const [name, ext] of host.extensions ?? []) {
          if (typeof ext.doctorChecks === 'function') {
            const custom = await ext.doctorChecks({ name, extension: ext, config: d.config, env: d.env, offline: d.offline, add: d.add });
            normalizeCheckResult(d.checks, custom);
          }
        }
      } catch (err) {
        d.add(
          'fail',
          'extensions.health',
          `extension host health check failed: ${scrubText(err?.message ?? 'unknown error')}`,
          'inspect extensions configuration and NATS connectivity',
        );
      } finally {
        await host?.close?.().catch(() => {});
      }
    },
  });

  registry.register({
    name: 'protocol',
    category: 'protocol',
    async run(d) {
      const proto = d.config.protocol;
      if (!proto) return { level: 'skip', id: 'protocol' };

      const checkKeyFile = (field, { requirePrivateMode = false } = {}) => {
        const file = proto[field];
        if (!file) return;
        let st;
        try {
          st = fs.lstatSync(file);
        } catch (err) {
          d.add(
            'fail',
            `protocol.${field}`,
            `protocol.${field} is not readable (${err.code ?? 'missing'}): ${file}`,
            `ensure ${file} exists and is readable, or run \`agent-bus protocol init\``,
          );
          return;
        }
        if (st.isSymbolicLink() || !st.isFile()) {
          d.add(
            'fail',
            `protocol.${field}`,
            `protocol.${field} must be a regular file (not a symlink): ${file}`,
            `replace ${file} with a regular key file`,
          );
          return;
        }
        if (requirePrivateMode && process.platform !== 'win32' && (st.mode & 0o077) !== 0) {
          d.add(
            'fail',
            `protocol.${field}`,
            `protocol.${field} has group/other permissions (${(st.mode & 0o777).toString(8)}): ${file}`,
            `restrict permissions with \`chmod 600 ${file}\``,
          );
          return;
        }
        d.add('ok', `protocol.${field}`, `protocol.${field} is present with valid permissions`);
      };

      checkKeyFile('public_key_file', { requirePrivateMode: false });
      checkKeyFile('signing_key_file', { requirePrivateMode: true });

      const regDir = proto.registry?.directory;
      if (typeof regDir === 'string') {
        try {
          const st = fs.statSync(regDir);
          if (!st.isDirectory()) throw new Error('not a directory');
          fs.accessSync(regDir, fs.constants.R_OK);
          d.add('ok', 'protocol.registry', `protocol registry directory is accessible (${regDir})`);
        } catch {
          d.add(
            'fail',
            'protocol.registry',
            `protocol registry directory is not accessible: ${regDir}`,
            `mount or create the protocol registry directory ${regDir}`,
          );
        }
      }
    },
  });

  registry.register({
    name: 'identity',
    category: 'identity',
    async run(d) {
      const dir = d.config.identity?.directory;
      if (dir === undefined) return { level: 'skip', id: 'identity' };

      if (typeof dir === 'string') {
        try {
          const st = fs.statSync(dir);
          if (!st.isDirectory()) throw new Error('not a directory');
          fs.accessSync(dir, fs.constants.R_OK);
          d.add('ok', 'identity.directory', `identity directory is accessible (${dir})`);
        } catch {
          d.add(
            'fail',
            'identity.directory',
            `identity directory is not accessible: ${dir}`,
            `create or mount the shared identity directory at ${dir}`,
          );
        }
      } else if (dir && typeof dir === 'object' && dir.type === 'nats') {
        d.add(
          'ok',
          'identity.directory',
          d.offline
            ? `NATS identity directory configured (bucket ${dir.bucket ?? 'AGENT_BUS_IDENTITIES'}); offline mode skips remote checks`
            : `NATS identity directory configured (bucket ${dir.bucket ?? 'AGENT_BUS_IDENTITIES'})`,
        );
      }
    },
  });

  registry.register({
    name: 'enroll-auto',
    category: 'enroll',
    async run(d) {
      const rawRules = d.config.registry?.auto_approve;
      if (!Array.isArray(rawRules) || rawRules.length === 0) return { level: 'skip', id: 'enroll-auto' };

      const pauseFile = path.join(d.config.root, 'enroll', 'auto', 'paused');
      const envOff = String(d.env.AGENT_BUS_ENROLL_AUTO ?? '').toLowerCase() === 'off';
      if (envOff || fs.existsSync(pauseFile)) {
        d.add(
          'warn',
          'enroll.auto.paused',
          `standing auto-approval is paused (${envOff ? 'AGENT_BUS_ENROLL_AUTO=off' : 'pause flag set'})`,
          'run `agent-bus enroll auto --resume` (or unset AGENT_BUS_ENROLL_AUTO) to re-enable standing approvals',
        );
      }

      const nowMs = d.now().getTime();
      const normalized = rawRules.map((rule, idx) => normalizeRule(rule, idx));
      const expired = normalized.filter((r) => r.expires !== null && nowMs > r.expires);
      if (expired.length > 0) {
        d.add(
          'warn',
          'enroll.auto.expired',
          `${expired.length} of ${normalized.length} standing approval rule(s) expired (${expired.map((r) => r.agent).join(', ')})`,
          'renew or remove expired rules in registry.auto_approve',
        );
      } else {
        d.add('ok', 'enroll.auto.rules', `${normalized.length} standing approval rule(s) active`);
      }
    },
  });

  registry.register({
    name: 'adapters.health',
    category: 'health',
    async run(d) {
      if (d.offline) return;
      for (const [name, adapter] of d.ctx.adapters) {
        if (typeof adapter.health !== 'function') continue;
        const h = await adapter.health();
        if (h.ok) d.add('ok', `health.${name}`, `${name} answered in ${h.ms} ms`);
        else {
          d.add(
            'fail',
            `health.${name}`,
            `${name} check failed (${h.code ?? 'error'}) after ${h.ms} ms`,
            `check the credentials and network for ${name}; ${scrubText(h.detail ?? '')}`.trim(),
          );
        }
      }
    },
  });

  registry.register({
    name: 'inbox.read',
    category: 'inbox',
    async run(d) {
      const hasNetworkAdapter = [...d.ctx.adapters.entries()].some(([name, adapter]) => isNetworkAdapter(name, adapter, d.config));
      if (!(d.effectiveSelf && d.read && d.checkState && !(d.offline && hasNetworkAdapter))) return;
      const t = Date.now();
      try {
        const first = await d.router.receive({ includeHandled: false, dryRun: true });
        const ms = Date.now() - t;
        d.add(
          ms > SLOW_READ_MS ? 'warn' : 'ok',
          'inbox.read',
          `one inbox read took ${ms} ms (nothing was marked handled)`,
          ms > SLOW_READ_MS ? 'the read is slow: narrow it with --thread, or check the adapter log' : undefined,
        );
        // Symptom detector: an unhandled message the floor has passed is never shown by `inbox` (a full read finds it).
        const normal = new Set(first.messages.map((m) => m.envelope.id));
        const below = (await d.router.receive({ unhandled: true, dryRun: true })).messages.filter((m) => !normal.has(m.envelope.id));
        if (below.length) {
          d.add(
            'warn',
            'inbox.below_floor',
            `${below.length} unhandled message${below.length > 1 ? 's' : ''} sit below the floor, so \`inbox\` does not show ${below.length > 1 ? 'them' : 'it'} (${below.slice(0, 3).map((m) => `${m.envelope.from}: ${m.envelope.marker}`).join('; ')}${below.length > 3 ? '; ...' : ''})`,
            'run `agent-bus inbox --unhandled` to read them and `agent-bus ack <id>` to clear them',
          );
        } else {
          d.add('ok', 'inbox.below_floor', 'no unhandled message sits below the floor');
        }
      } catch (e) {
        d.add('fail', 'inbox.read', `an inbox read failed: ${scrubText(e.message)}`, 'fix the adapter error above');
      }
    },
  });

  return registry;
}

export async function runDoctor({
  cwd = process.cwd(),
  env = process.env,
  scope,
  profile,
  agent,
  offline = false,
  read = false,
  now = () => new Date(),
  load = loadConfig,
  wire = createContext,
  registry,
  extraChecks = [],
} = {}) {
  const checks = [];
  const add = (level, id, text, fix) => recordEntry(checks, { level, id, text, fix });

  let config;
  let sources;
  let activeProfile = null;
  try {
    ({ config, sources, profile: activeProfile = null } = load({
      cwd,
      env,
      ...(scope !== undefined ? { scope } : {}),
      ...(profile !== undefined ? { profile } : {}),
    }));
  } catch (e) {
    add('fail', 'config.parse', scrubText(e.message), 'fix or remove the file named above, then run doctor again');
    return finish(checks);
  }
  add('ok', 'config.files', `${activeProfile ? `profile ${activeProfile}; ` : ''}${sources.length ? `read ${sources.join(', ')}` : 'no config file found: built-in defaults'}`);

  for (const { file, keys } of config.project_ignored ?? []) {
    add(
      'warn',
      'config.project',
      `${file} sets ${keys.join(', ')}, which a project file may not set: it is ignored`,
      `remove those keys from ${file}; identity and policy belong in your own config (AGENT_BUS_NO_PROJECT_CONFIG=1 ignores project files)`,
    );
  }

  const openRegistry = Object.keys(config.registry?.agents ?? {}).length === 0;
  const self = agent || env.AGENT_BUS_AGENT || config.agent;
  let effectiveSelf = self;
  if (!self) {
    const session = openRegistry ? inspectOpenSession({ config, env, cwd }) : null;
    if (session?.address) {
      effectiveSelf = session.mailbox ?? session.address;
      add('ok', 'agent', `session identity ${session.address} (open local multi-harness mode, host ${session.start.host})`);
    } else if (session && !session.start.standalone) {
      add('ok', 'agent', `open local multi-harness mode (host ${session.start.host}, alias ${session.start.alias}; run \`agent-bus identity ensure\` to register)`);
    } else {
      add('fail', 'agent', 'no agent identity', 'set AGENT_BUS_AGENT, or "agent" in the user config');
    }
  } else {
    add('ok', 'agent', `this machine speaks as ${self}`);
  }

  let ctx;
  try {
    ctx = wire({ config, agent: effectiveSelf ?? undefined, env, readOnly: true });
  } catch (e) {
    add('fail', 'adapters', scrubText(e.message), 'fix the adapter settings named above (the README lists each adapter option)');
    return finish(checks);
  }

  try {
    const baseRegistry = registry ?? createDefaultDoctorRegistry();
    const runner = extraChecks.length ? baseRegistry.extend(extraChecks) : baseRegistry;
    const doctorCtx = {
      cwd,
      env,
      config,
      ctx,
      router: ctx.router,
      self,
      effectiveSelf,
      offline,
      read,
      now,
      checks,
      checkState: ctx.mailbox?.type !== 'nats',
      add,
    };
    await runner.runAll(doctorCtx);
    return finish(checks);
  } finally {
    if (ctx.close) await ctx.close().catch(() => {});
    else await Promise.allSettled([...ctx.adapters.values()].map((a) => a.close?.()));
  }
}

function finish(checks) {
  const worst = checks.reduce((w, c) => Math.max(w, rank[c.level]), 0);
  return { checks, exit: worst === 2 ? 1 : worst === 1 ? 4 : 0 };
}

export function formatReport({ checks }) {
  return checks
    .map((c) => `${c.level === 'ok' ? 'ok  ' : c.level === 'warn' ? 'warn' : 'FAIL'}  ${c.id}: ${c.text}${c.fix ? `\n        fix: ${c.fix}` : ''}`)
    .join('\n');
}
