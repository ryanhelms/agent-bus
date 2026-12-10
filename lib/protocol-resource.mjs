import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

export const activeResource = {
  uri: 'agent-bus://protocol/active',
  name: 'Active Agent Bus protocol',
  mimeType: 'application/json',
};

// The stream carries revision identifiers. Reading the resource through the CLI
// delivers the verified instructions and records the receipt for that endpoint.
export function protocolSubscription(cli, notify, { cwd = process.cwd(), onError = () => {} } = {}) {
  let current;
  let closed = false;
  let restartTimer = null;
  let lastEnv = null;
  let activeKey = null;
  let lastRevision = null;
  let backoffMs = 1000;

  const envKey = (env = {}) => JSON.stringify([
    env.AGENT_BUS_CONFIG ?? null,
    env.AGENT_BUS_PROFILE ?? null,
    env.AGENT_BUS_ROOT ?? null,
    env.AGENT_BUS_AGENT ?? null,
    env.AGENT_BUS_HOST ?? null,
    env.AGENT_BUS_SESSION_ID ?? null,
    env.CLAUDE_CODE_SESSION_ID ?? null,
    env.CLAUDE_SESSION_ID ?? null,
    env.CODEX_THREAD_ID ?? null,
    env.ANTIGRAVITY_CONVERSATION_ID ?? null,
    cwd,
  ]);

  function clearRestart() {
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
  }

  function close() {
    closed = true;
    activeKey = null;
    lastRevision = null;
    clearRestart();
    if (!current) return;
    const { child } = current;
    current = undefined;
    child.kill();
  }

  function start(env, initial) {
    const child = spawn(process.execPath, [cli, '--json', 'protocol', 'watch', '--notify'], {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'ignore', 'ipc'],
      windowsHide: true,
    });
    let resolve;
    let reject;
    let settled = false;
    const ready = new Promise((yes, no) => {
      resolve = yes;
      reject = no;
    });
    const slot = { child, ready };
    current = slot;
    const finish = (err) => {
      if (current !== slot) {
        if (!settled) {
          settled = true;
          reject(err ?? Error('Protocol subscription superseded.'));
        }
        return;
      }
      current = undefined;
      if (!settled) {
        settled = true;
        activeKey = null;
        reject(err ?? Error('The active protocol could not be verified for this subscription.'));
        return;
      }
      // If the watcher died unexpectedly after becoming ready, surface and restart with backoff.
      if (!closed && lastEnv) {
        onError(err ?? Error('Protocol subscription watcher exited unexpectedly'));
        const delay = backoffMs;
        backoffMs = Math.min(backoffMs * 2, 10000);
        clearRestart();
        restartTimer = setTimeout(() => {
          restartTimer = null;
          if (!closed && !current && lastEnv) {
            start(lastEnv, false).ready.catch((e) => onError(e));
          }
        }, delay);
        restartTimer.unref?.();
      }
    };
    const lines = createInterface({ input: child.stdout });
    lines.on('line', (line) => {
      if (current !== slot) return;
      let update;
      try {
        update = JSON.parse(line);
      } catch {
        return;
      }
      if (typeof update.revision !== 'string' || !/^[0-9a-f]{64}$/.test(update.revision) || !Number.isSafeInteger(update.sequence)) return;
      if (lastRevision && lastRevision !== update.revision) notify();
      lastRevision = update.revision;
      backoffMs = 1000;
      if (!settled) {
        settled = true;
        resolve();
      }
    });
    child.once('error', finish);
    child.once('close', () => {
      lines.close();
      finish();
    });
    if (initial) {
      const timer = setTimeout(() => {
        if (current === slot && !settled) {
          const c = current.child;
          current = undefined;
          activeKey = null;
          c.kill();
          if (!settled) {
            settled = true;
            reject(Error('The active protocol could not be verified for this subscription.'));
          }
        }
      }, 10000);
      timer.unref?.();
      ready.finally(() => clearTimeout(timer)).catch(() => {});
    }
    return slot;
  }

  async function subscribe(env = process.env) {
    closed = false;
    const key = envKey(env);
    lastEnv = env;
    clearRestart();
    if (current && activeKey === key) return current.ready;
    if (current) {
      const prev = current;
      current = undefined;
      activeKey = null;
      lastRevision = null;
      prev.child.kill();
    }
    activeKey = key;
    return start(env, true).ready;
  }

  return { subscribe, close };
}
