import { BusError } from './errors.mjs';

const DEFAULT_TTL_MS = 30_000;
const DEFAULT_RENEW_RATIO = 1 / 3;

function extractFence(result) {
  if (result === null || result === undefined || result === false) return null;
  if (typeof result === 'object' && 'token' in result) {
    if (result.ok === false || result.acquired === false || !result.token) return null;
    return result.token;
  }
  return result;
}

/**
 * Shared competing-consumer LeaseCoordinator (heartbeat renewal, fencing token,
 * abort-on-loss signaling, and guaranteed cleanup).
 */
export class LeaseCoordinator {
  #acquire;
  #renew;
  #release;
  #ttlMs;
  #renewRatio;
  #renewIntervalMs;
  #onLost;

  constructor(backend, options = {}) {
    if (!backend || typeof backend !== 'object') {
      throw new BusError('bad_config', 'LeaseCoordinator requires a backend with acquire, renew, and release');
    }
    const cfg = { ...backend, ...options };
    const {
      acquire,
      renew,
      release,
      ttlMs = DEFAULT_TTL_MS,
      renewRatio = DEFAULT_RENEW_RATIO,
      onLost = () => {},
    } = cfg;
    if (typeof acquire !== 'function' || typeof renew !== 'function' || typeof release !== 'function') {
      throw new BusError('bad_config', 'LeaseCoordinator requires acquire, renew, and release functions');
    }
    if (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new BusError('bad_config', 'LeaseCoordinator ttlMs must be a positive number');
    }
    if (typeof renewRatio !== 'number' || !Number.isFinite(renewRatio) || renewRatio <= 0 || renewRatio >= 1) {
      throw new BusError('bad_config', 'LeaseCoordinator renewRatio must be between 0 and 1 (exclusive)');
    }
    if (typeof onLost !== 'function') {
      throw new BusError('bad_config', 'LeaseCoordinator onLost must be a function');
    }
    this.#acquire = acquire;
    this.#renew = renew;
    this.#release = release;
    this.#ttlMs = ttlMs;
    this.#renewRatio = renewRatio;
    this.#renewIntervalMs = Math.max(1, Math.floor(ttlMs * renewRatio));
    this.#onLost = onLost;
  }

  get ttlMs() {
    return this.#ttlMs;
  }

  get renewRatio() {
    return this.#renewRatio;
  }

  get renewIntervalMs() {
    return this.#renewIntervalMs;
  }

  /**
   * Acquire a lease for `(key, owner)`, run `fn({ token, signal, renewNow })` while
   * heartbeating at `ttlMs * renewRatio`, abort `signal` immediately if renewal fails
   * (`lease_lost`), and always clear the timer and release the lease in `finally`.
   */
  async withLease(key, owner, fn, { signal } = {}) {
    if (typeof key !== 'string' || !key.length) {
      throw new BusError('bad_config', 'Lease key must be a non-empty string');
    }
    if (typeof owner !== 'string' || !owner.length) {
      throw new BusError('bad_config', 'Lease owner must be a non-empty string');
    }
    if (typeof fn !== 'function') {
      throw new BusError('bad_config', 'LeaseCoordinator.withLease requires a work callback');
    }
    if (signal?.aborted) {
      throw signal.reason ?? new BusError('aborted', 'Operation aborted before acquiring lease');
    }

    const acquired = await this.#acquire(key, owner, this.#ttlMs);
    let fence = extractFence(acquired);
    if (fence === null) {
      throw new BusError('lease_busy', `Lease "${key}" is already held by another owner`);
    }

    const leaseController = new AbortController();
    let lostError = null;
    let finished = false;
    let pendingRenew = Promise.resolve();
    let heartbeat = null;

    const markLost = (err) => {
      if (lostError) return;
      lostError = err;
      if (heartbeat) {
        clearInterval(heartbeat);
        heartbeat = null;
      }
      if (!leaseController.signal.aborted) {
        leaseController.abort(err);
      }
      try {
        const info = { key, owner, error: err };
        info.token = fence;
        this.#onLost(info);
      } catch {
        // Never allow an onLost hook to break lease teardown.
      }
    };

    const onExternalAbort = () => {
      if (!leaseController.signal.aborted) {
        leaseController.abort(signal.reason ?? new BusError('aborted', 'Lease aborted by caller signal'));
      }
    };
    if (signal) {
      if (signal.aborted) onExternalAbort();
      else signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const doRenew = () => {
      const run = pendingRenew.catch(() => {}).then(async () => {
        if (finished) return false;
        if (lostError) throw lostError;
        let ok;
        try {
          ok = await this.#renew(key, owner, fence, this.#ttlMs);
        } catch (err) {
          const lost = err instanceof BusError && err.code === 'lease_lost'
            ? err
            : new BusError('lease_lost', err?.message || `Lease "${key}" renewal failed`, { key, owner });
          markLost(lost);
          throw lost;
        }
        if (ok === false || ok === null) {
          const lost = new BusError('lease_lost', `Lease "${key}" was lost during renewal`, { key, owner });
          markLost(lost);
          throw lost;
        }
        if (ok !== true && ok !== undefined) {
          const rotated = extractFence(ok);
          if (rotated !== null) fence = rotated;
        }
        return true;
      });
      pendingRenew = run.catch(() => {});
      return run;
    };

    heartbeat = setInterval(() => {
      doRenew().catch(() => {});
    }, this.#renewIntervalMs);
    heartbeat.unref?.();

    const ctx = {
      get token() {
        return fence;
      },
      signal: leaseController.signal,
      renewNow: () => doRenew(),
    };

    let fnErr;
    let hasFnErr = false;
    let result;
    try {
      result = await fn(ctx);
      if (heartbeat) {
        clearInterval(heartbeat);
        heartbeat = null;
      }
      await pendingRenew;
      if (lostError) throw lostError;
    } catch (err) {
      fnErr = err;
      hasFnErr = true;
    } finally {
      if (heartbeat) {
        clearInterval(heartbeat);
        heartbeat = null;
      }
      finished = true;
      signal?.removeEventListener('abort', onExternalAbort);
      await pendingRenew.catch(() => {});
      try {
        await this.#release(key, owner, fence);
      } catch (releaseErr) {
        if (!hasFnErr && !lostError) {
          fnErr = releaseErr;
          hasFnErr = true;
        }
      }
    }

    if (hasFnErr) throw fnErr;
    return result;
  }
}

/**
 * Deterministic in-memory lease backend for unit tests and single-process coordination.
 */
export function createMemoryLeaseBackend({ clock = Date.now } = {}) {
  const leases = new Map();
  let seq = 0;

  return {
    async acquire(key, owner, ttlMs) {
      const now = Number(clock());
      const cur = leases.get(key);
      if (cur && cur.expiresAt > now) return null;
      const fence = `lease-${++seq}`;
      leases.set(key, { owner, fence, expiresAt: now + ttlMs });
      return fence;
    },

    async renew(key, owner, fence, ttlMs) {
      const now = Number(clock());
      const cur = leases.get(key);
      if (!cur || cur.owner !== owner || cur.fence !== fence || cur.expiresAt <= now) {
        return false;
      }
      cur.expiresAt = now + ttlMs;
      return true;
    },

    async release(key, owner, fence) {
      const cur = leases.get(key);
      if (cur && cur.owner === owner && cur.fence === fence) {
        leases.delete(key);
        return true;
      }
      return false;
    },

    inspect(key) {
      const cur = leases.get(key);
      if (!cur) return null;
      const now = Number(clock());
      const { owner, fence, expiresAt } = cur;
      const view = { owner, expiresAt, expired: expiresAt <= now };
      view.token = fence;
      return view;
    },

    evict(key) {
      return leases.delete(key);
    },
  };
}
