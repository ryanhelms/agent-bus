import path from 'node:path';
import { loadConfig } from './config.mjs';
import { createContext } from './context.mjs';
import { hash, launchIdentity } from './identity-host.mjs';
import { scrubText } from './secrets.mjs';
import { asArray, readJson } from './util.mjs';

/**
 * `agent-bus doctor`: read-only checks of this machine's setup. It never enrols, never writes a
 * config file, and never prints a credential: not its value, not its length, only "present" or
 * "missing". Each problem comes with one fix line.
 *
 * Levels: ok, warn, fail. Exit code: 0 all ok, 1 any fail, 4 warnings only.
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
} = {}) {
  const checks = [];
  const add = (level, id, text, fix) => checks.push({ level, id, text, ...(fix ? { fix } : {}) });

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
    const { router } = ctx;

    const remote = ctx.mailbox?.type === 'nats';
    let checkState = !remote;
    if (remote && offline) {
      add('ok', 'mailbox.storage', 'NATS JetStream configured; offline mode skips remote checks');
    } else if (remote) {
      try {
        await ctx.mailbox.health();
        checkState = true;
        add('ok', 'mailbox.storage', 'NATS JetStream mailbox is readable');
      } catch (err) {
        add(
          'fail',
          'mailbox.storage',
          `NATS JetStream mailbox check failed: ${scrubText(err?.message ?? 'unknown error')}`,
          'verify the agent identity, its mailbox bucket and its broker permissions',
        );
      }
    } else {
      add('ok', 'mailbox.storage', 'filesystem mailbox storage');
    }

    const agents = router.agents;
    if (!router.closed) {
      add('warn', 'registry.mode', 'the registry is empty: every sender is allowed', 'add the agents to registry.agents in the user config or registry.json');
    } else {
      add('ok', 'registry.mode', `registry has ${Object.keys(agents).length} agent(s)`);
      if (self && !(self in agents)) {
        add('fail', 'registry.self', `${self} is not in the registry`, `add ${self} with its may_send list to registry.agents (the coordinator keeps the registry)`);
      } else if (self) {
        const mine = agents[self]?.may_send;
        const missing = DOCTOR_NEED_MARKERS.filter((m) => !covers(mine, m));
        if (missing.length) add('warn', 'registry.may_send', `${self} may not send ${missing.join(', ')}`, `add ${missing.join(', ')} to may_send for ${self}`);
        else add('ok', 'registry.may_send', `${self} may send ${DOCTOR_NEED_MARKERS.join(', ')}`);
      }
      const lacking = DOCTOR_NEED_MARKERS.filter((m) => !covers(config.enroll?.default_may_send, m));
      if (lacking.length) {
        add('warn', 'enroll.default_may_send', `a newly enrolled agent may not send ${lacking.join(', ')}`, `add ${lacking.join(', ')} to enroll.default_may_send`);
      }
    }
    const holders = asArray(router.roles.coordinator);
    if (!holders.length) {
      add('warn', 'roles.coordinator', 'no coordinator role is defined', 'set registry.roles.coordinator in the user config to the coordinator agent, as your role table says');
    } else if (router.closed && holders.some((h) => !(h in agents))) {
      add(
        'fail',
        'roles.coordinator',
        `the coordinator role names ${holders.filter((h) => !(h in agents)).join(', ')}, which is not in the registry`,
        'correct registry.roles.coordinator or add the agent to the registry',
      );
    } else {
      add('ok', 'roles.coordinator', `coordinator is ${holders.join(', ')} (compare with your role table)`);
    }

    for (const r of config.routes) if (!ctx.adapters.has(r)) add('fail', `route.${r}`, `route ${r} has no adapter`, `add adapters.${r} to the config`);

    for (const [name, adapter] of ctx.adapters) {
      for (const c of adapter.credentialSpec?.() ?? []) {
        const present = typeof env[c.env] === 'string' && env[c.env] !== '';
        if (present) add('ok', `credential.${name}.${c.name}`, `${c.name}: present`);
        else {
          add(
            c.required ? 'fail' : 'warn',
            `credential.${name}.${c.name}`,
            `${c.name}: missing`,
            `provide ${c.name} in the environment (run through \`agent-bus enroll exec\` or the wrapper that reads the keychain)${c.required ? '' : '; without it the adapter polls instead of using push'}`,
          );
        }
      }
      if (checkState && (await router.state.isPaused(name))) {
        add('warn', `adapter.${name}.paused`, `${name} is paused`, `run \`agent-bus resume ${name}\``);
      }
      const users = config.adapters[name]?.users;
      if (users && typeof users === 'object') {
        const unknown = Object.keys(users).filter((u) => router.closed && !(u in agents));
        if (unknown.length) {
          add(
            'warn',
            `adapter.${name}.users`,
            `${unknown.join(', ')} can write as a person on ${name} but ${unknown.length > 1 ? 'have' : 'has'} no registry entry, so their messages are refused`,
            `add ${unknown.join(', ')} to registry.agents with kind "person"`,
          );
        }
      }
    }

    if (checkState) {
      try {
        const stale = (await ctx.sink.list('pending')).filter((r) => now() - Date.parse(r.created_at) > STALE_RECORD_MIN * 60_000);
        if (stale.length) {
          add('warn', 'records.stale', `${stale.length} record(s) have waited over ${STALE_RECORD_MIN} minutes to be posted to Jira`, 'run `agent-bus records next --json`');
        } else {
          add('ok', 'records.stale', 'no record waits past ' + STALE_RECORD_MIN + ' minutes');
        }
      } catch {
        add('warn', 'records.storage', 'the record queue could not be inspected', 'check its separate record-worker grants and queue configuration');
      }
    }

    if (!offline) {
      for (const [name, adapter] of ctx.adapters) {
        if (typeof adapter.health !== 'function') continue;
        const h = await adapter.health();
        if (h.ok) add('ok', `health.${name}`, `${name} answered in ${h.ms} ms`);
        else {
          add(
            'fail',
            `health.${name}`,
            `${name} check failed (${h.code ?? 'error'}) after ${h.ms} ms`,
            `check the credentials and network for ${name}; ${scrubText(h.detail ?? '')}`.trim(),
          );
        }
      }
    }

    const hasNetworkAdapter = Object.entries(config.adapters ?? {}).some(([name, cfg]) => ['nats', 'slack'].includes(cfg?.type ?? name));
    if (effectiveSelf && read && checkState && !(offline && hasNetworkAdapter)) {
      const t = Date.now();
      try {
        const first = await router.receive({ includeHandled: false, dryRun: true });
        const ms = Date.now() - t;
        add(
          ms > SLOW_READ_MS ? 'warn' : 'ok',
          'inbox.read',
          `one inbox read took ${ms} ms (nothing was marked handled)`,
          ms > SLOW_READ_MS ? 'the read is slow: narrow it with --thread, or check the adapter log' : undefined,
        );
        // Symptom detector: an unhandled message the floor has passed is never shown by `inbox` (a full read finds it).
        const normal = new Set(first.messages.map((m) => m.envelope.id));
        const below = (await router.receive({ unhandled: true, dryRun: true })).messages.filter((m) => !normal.has(m.envelope.id));
        if (below.length) {
          add(
            'warn',
            'inbox.below_floor',
            `${below.length} unhandled message${below.length > 1 ? 's' : ''} sit below the floor, so \`inbox\` does not show ${below.length > 1 ? 'them' : 'it'} (${below.slice(0, 3).map((m) => `${m.envelope.from}: ${m.envelope.marker}`).join('; ')}${below.length > 3 ? '; ...' : ''})`,
            'run `agent-bus inbox --unhandled` to read them and `agent-bus ack <id>` to clear them',
          );
        } else {
          add('ok', 'inbox.below_floor', 'no unhandled message sits below the floor');
        }
      } catch (e) {
        add('fail', 'inbox.read', `an inbox read failed: ${scrubText(e.message)}`, 'fix the adapter error above');
      }
    }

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
