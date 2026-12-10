import { loadConfig } from './config.mjs';
import { createContext } from './context.mjs';
import { ensureIdentity } from './identity.mjs';
import { watchInbox } from './watch.mjs';

export const inboxResource = {
  uri: 'agent-bus://inbox/unread',
  name: 'Unread Agent Bus inbox',
  mimeType: 'application/json',
};

/**
 * Observer-backed MCP subscription for `agent-bus://inbox/unread`.
 * Uses `watchInbox` in non-claiming dry-run mode so push wakeups fire
 * `notifications/resources/updated` without consuming announcements or
 * advancing inbox floors.
 */
export function inboxSubscription(notify, { cwd = process.cwd(), onError = () => {} } = {}) {
  let controller = null;
  let running = null;
  let closed = false;
  let activeKey = null;

  async function subscribe(env = process.env) {
    closed = false;
    const key = JSON.stringify([
      env.AGENT_BUS_CONFIG ?? null,
      env.AGENT_BUS_PROFILE ?? null,
      env.AGENT_BUS_ROOT ?? null,
      env.AGENT_BUS_AGENT ?? null,
      env.AGENT_BUS_HOST ?? null,
      env.AGENT_BUS_SESSION_ID ?? null,
      cwd,
    ]);
    if (running && activeKey === key) return running.ready;
    if (running) {
      controller?.abort();
      await running.done.catch(() => {});
    }

    const abort = new AbortController();
    let ctx;
    let config;
    try {
      ({ config } = loadConfig({ cwd, env }));
      const principal = config.agent;
      const identity = await ensureIdentity({ config, env, cwd, principal });
      ctx = createContext({ config, agent: principal, identity, env, readOnly: true });
    } catch (err) {
      activeKey = null;
      throw err;
    }
    controller = abort;
    activeKey = key;

    let readyResolve;
    let readyReject;
    let settled = false;
    const ready = new Promise((resolve, reject) => {
      readyResolve = resolve;
      readyReject = reject;
    });

    const seenIds = new Set();
    let initialized = false;

    const done = (async () => {
      try {
        await watchInbox(ctx.router, {
          claim: false,
          dryRun: true,
          reconcileMs: config.poll_ms,
          signal: abort.signal,
          onError: (msg) => onError(new Error(msg)),
          onRead: (batch) => {
            const currentIds = new Set(batch.pending.map((m) => m.envelope.id));
            if (!initialized) {
              for (const id of currentIds) seenIds.add(id);
              return;
            }
            let hasNew = false;
            for (const id of currentIds) {
              if (!seenIds.has(id)) {
                hasNew = true;
                break;
              }
            }
            seenIds.clear();
            for (const id of currentIds) seenIds.add(id);
            if (hasNew && !closed && !abort.signal.aborted) notify();
          },
          onReady: () => {
            initialized = true;
            if (!settled) {
              settled = true;
              readyResolve();
            }
          },
        });
      } catch (err) {
        if (!settled) {
          settled = true;
          readyReject(err);
        } else if (!closed && !abort.signal.aborted) {
          onError(err);
        }
      } finally {
        await ctx.close().catch(() => {});
      }
    })();

    running = { ready, done };
    return ready;
  }

  function close() {
    closed = true;
    activeKey = null;
    controller?.abort();
    controller = null;
    running = null;
  }

  return { subscribe, close };
}
