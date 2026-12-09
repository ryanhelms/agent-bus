import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

export const activeResource = {
  uri: 'agent-bus://protocol/active',
  name: 'Active Agent Bus protocol',
  mimeType: 'application/json',
};

// The stream carries revision identifiers. Reading the resource through the CLI
// delivers the verified instructions and records the receipt for that endpoint.
export function protocolSubscription(cli, notify, { onError = () => {} } = {}) {
  let current;
  let closed = false;
  let restartTimer = null;
  let lastEnv = null;
  let lastRevision = null;
  let backoffMs = 1000;

  function clearRestart() {
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
  }

  function close() {
    closed = true;
    clearRestart();
    if (!current) return;
    const { child } = current;
    current = undefined;
    child.kill();
  }

  function start(env, initial) {
    const child = spawn(process.execPath, [cli, '--json', 'protocol', 'watch', '--notify'], {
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
      if (current === slot) current = undefined;
      if (!settled) {
        settled = true;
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
          c.kill();
          finish(Error('The active protocol could not be verified for this subscription.'));
        }
      }, 10000);
      timer.unref?.();
      ready.finally(() => clearTimeout(timer)).catch(() => {});
    }
    return slot;
  }

  async function subscribe(env) {
    closed = false;
    lastEnv = env;
    clearRestart();
    if (current) return current.ready;
    return start(env, true).ready;
  }

  return { subscribe, close };
}
