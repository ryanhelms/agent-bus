// Subscribe before the initial read so a message arriving during startup still wakes
// the CLI. Adapters reconcile missed transport events themselves. Retry the router's
// full read on a timer only while a subscription or policy lookup is unavailable.
const MAX_TIMEOUT_MS = 2_147_483_647;

export async function watchInbox(router, {
  thread,
  room,
  markers,
  needs,
  deadline = Infinity,
  limit = Infinity,
  once = false,
  claim = true,
  dryRun = false,
  reconcileMs = 30000,
  signal,
  onReady,
  onRead,
  onBatch,
  onError,
  onProtocol,
}) {
  let generation = 0;
  let wake;
  let stopped = Boolean(signal?.aborted);
  let emitted = 0;
  const subscriptions = new Map();

  const nudge = () => {
    generation++;
    wake?.();
  };
  const stop = () => {
    stopped = true;
    nudge();
  };
  for (const event of ['SIGINT', 'SIGTERM']) process.once(event, stop);
  signal?.addEventListener('abort', stop, { once: true });

  async function attach() {
    let degraded = false;
    const routes = router.activeRoutes ? await router.activeRoutes() : router.config.routes;
    // A switch changes the routes while this watcher runs: stop listening on routes that are no longer active.
    for (const [name, sub] of subscriptions) {
      if (!routes.includes(name)) {
        sub.close();
        subscriptions.delete(name);
      }
    }
    for (const name of routes) {
      if (await router.state.isPaused(name)) {
        if (subscriptions.has(name)) {
          subscriptions.get(name).close();
          subscriptions.delete(name);
        }
        degraded = true;
        continue;
      }
      if (subscriptions.has(name)) continue;
      const adapter = router.adapters.get(name);
      const address = adapter && router.addressFor(router.self, adapter);
      if (!address) continue;
      try {
        const sub = await adapter.subscribe({ address, thread, room }, nudge);
        subscriptions.set(name, sub);
      } catch (err) {
        degraded = true;
        onError(err.message);
      }
    }
    return degraded;
  }

  async function nextWake(observed, until) {
    await new Promise((resolve) => {
      let timer;
      wake = () => {
        clearTimeout(timer);
        wake = null;
        resolve();
      };
      if (Number.isFinite(until)) {
        const delayMs = Math.min(MAX_TIMEOUT_MS, Math.max(1, until - Date.now()));
        timer = setTimeout(wake, delayMs);
      }
      if (stopped || observed !== generation) wake();
    });
  }

  let protocolSub;
  try {
    // Watch the protocol even when the caller wants no notices: a signed switch changes which routes to listen on.
    if (router.protocol?.watch) {
      protocolSub = await router.protocol.watch(
        async (head) => {
          await onProtocol?.(head);
          nudge();
        },
        { deliver: Boolean(onProtocol), onError: (e) => onError(e.message) },
      );
    }
    let initial = true;
    let readyFired = false;
    while (!stopped && emitted < limit && (initial || Date.now() < deadline)) {
      const wasInitial = initial;
      initial = false;
      let degraded = await attach();
      const observed = generation;
      let wakeAt = deadline;
      try {
        let batch;
        if (claim) {
          batch = await router.nextAnnouncements({ thread, room, markers, needs, limit: limit - emitted });
        } else {
          const res = await router.receive({ thread, room, markers, needs, dryRun });
          batch = {
            messages: res.messages.slice(0, limit - emitted),
            pending: res.messages,
            rejected: res.rejected,
            errors: res.errors,
            next_wake: null,
          };
        }
        if (batch.next_wake !== null) wakeAt = Math.min(wakeAt, batch.next_wake);
        if (onRead) {
          try {
            const nextRead = await onRead(batch);
            if (Number.isFinite(nextRead)) wakeAt = Math.min(wakeAt, nextRead);
          } catch (err) {
            degraded = true;
            onError(err.message);
          }
        }
        for (const err of batch.errors) onError(err.adapter + ': ' + err.code);
        for (const r of batch.rejected) onError('refused ' + r.id + ': ' + r.reason);
        degraded ||= batch.errors.length > 0;
        if (batch.messages.length) {
          onBatch?.(batch.messages);
          if (claim || Number.isFinite(limit)) emitted += batch.messages.length;
          if (once || emitted >= limit) break;
        }
      } catch (err) {
        degraded = true;
        onError(err.message);
      } finally {
        if (wasInitial && !readyFired) {
          readyFired = true;
          onReady?.();
        }
      }
      if (Date.now() >= deadline) break;
      if (degraded || !subscriptions.size) wakeAt = Math.min(wakeAt, Date.now() + reconcileMs);
      await nextWake(observed, wakeAt);
    }
    return emitted;
  } finally {
    protocolSub?.close();
    for (const sub of subscriptions.values()) sub.close();
    signal?.removeEventListener('abort', stop);
    for (const event of ['SIGINT', 'SIGTERM']) process.removeListener(event, stop);
  }
}
