import { BusError } from './errors.mjs';

const DAY = 86_400_000;

function mergeReport(target, partial) {
  if (!partial) return;
  target.files += partial.files ?? 0;
  target.bytes += partial.bytes ?? 0;
  for (const [kind, count] of Object.entries(partial.by_kind ?? {})) {
    target.by_kind[kind] = (target.by_kind[kind] ?? 0) + count;
  }
}

export async function compact({ router, sink, adapters }, {
  days = router.config.retention.days,
  replayDays = router.config.retention.replay_days,
  apply = false,
} = {}) {
  if (router.config.mailbox?.type === 'nats' || typeof router.state?.compactState !== 'function') {
    throw new BusError('unsupported_retention', 'file compaction requires filesystem mailbox storage; set retention on the JetStream streams');
  }
  const self = router._needSelf();
  if (!Number.isInteger(days) || days < 0 || !Number.isInteger(replayDays) || replayDays < 1) {
    throw new BusError('bad_retention', 'set a nonnegative retention.days or pass --days. replay_days must be at least one.');
  }
  const now = router.now().getTime();
  const cutoff = now - days * DAY;
  const replayCutoff = now - replayDays * DAY;
  const report = { applied: apply, files: 0, bytes: 0, by_kind: {} };

  async function clean() {
    const rawProtected = sink?.unresolvedIds ? await sink.unresolvedIds() : [];
    const protectedIds = rawProtected instanceof Set ? rawProtected : new Set(rawProtected);
    const retained = new Set(protectedIds);
    const visited = new Set();

    async function isMessageHandled(id) {
      if (await router.state.isHandled(self, id)) return true;
      if (router.identity?.handled && await router.identity.handled(id)) return true;
      return false;
    }

    const adapterList = [...adapters.values()];
    for (const adapter of adapterList) {
      if (!adapter.capabilities?.().local_compaction || typeof adapter.compactMailbox !== 'function') continue;
      const res = await adapter.compactMailbox({
        self,
        cutoff,
        replayCutoff,
        protectedIds,
        isHandled: isMessageHandled,
        isRejected: (cursor) => router.state.rejection(self, adapter.name, cursor),
        apply,
        visited,
      });
      mergeReport(report, res);
      for (const id of res?.retained ?? []) retained.add(id);
    }

    // A remote transport might still replay the message. Only local-only configurations
    // can establish that the last retained delivery has disappeared from every route.
    if (adapterList.every((a) => Boolean(a.capabilities?.().local_compaction))) {
      const stateRes = await router.state.compactState({
        self,
        replayCutoff,
        retained,
        apply,
      });
      mergeReport(report, stateRes);
    }

    if (typeof router.emitEvent === 'function') {
      router.emitEvent({
        type: 'retention.compacted',
        source: 'router',
        actor: self,
        data: {
          applied: report.applied,
          files: report.files,
          bytes: report.bytes,
          by_kind: report.by_kind,
          days,
          replay_days: replayDays,
        },
      });
    } else if (router.events) {
      router.events.emit({
        type: 'retention.compacted',
        source: 'router',
        actor: self,
        data: {
          applied: report.applied,
          files: report.files,
          bytes: report.bytes,
          by_kind: report.by_kind,
          days,
          replay_days: replayDays,
        },
      });
    }

    return report;
  }

  // A concurrent ticket claim or send must not change whether an envelope is protected
  // during deletion. A preview uses only read operations and can run on legacy data.
  return apply ? (sink.lockedAsync ? sink.lockedAsync(clean) : sink.locked(clean)) : clean();
}
