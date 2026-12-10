import fs from 'node:fs';
import path from 'node:path';
import { LocalAdapter } from './adapters/local.mjs';
import { mailBounds, mailLockAsync, moveFirst, sequenceFile, snapshotBounds } from './mail-log.mjs';
import { BusError } from './errors.mjs';
import { ID_RE } from './envelope.mjs';
import { readJson, seqString } from './util.mjs';

const DAY = 86_400_000;
const names = (dir) => {
  try { return fs.readdirSync(dir); } catch { return []; }
};

function statOrNull(file) {
  try { return fs.statSync(file); } catch { return null; }
}

export async function compact({ router, sink, adapters }, {
  days = router.config.retention.days,
  replayDays = router.config.retention.replay_days,
  apply = false,
} = {}) {
  if (router.config.mailbox?.type === 'nats') {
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

  function remove(file, kind) {
    const stat = statOrNull(file);
    if (!stat) return;
    report.bytes += stat.size;
    report.files++;
    report.by_kind[kind] = (report.by_kind[kind] ?? 0) + 1;
    if (apply) fs.rmSync(file, { force: true });
  }

  async function clean() {
    const protectedIds = sink.unresolvedIds();
    const retained = new Set(protectedIds);
    const visited = new Set();

    async function isMessageHandled(id) {
      if (await router.state.isHandled(self, id)) return true;
      if (router.identity?.handled && await router.identity.handled(id)) return true;
      return false;
    }

    async function scan(dir, box, adapter) {
      const index = snapshotBounds(dir);
      const surviving = new Set();
      let first = index.first;
      for (let seq = first; seq <= index.last; seq++) {
        const file = sequenceFile(dir, seq);
        if (!statOrNull(file)) {
          if (seq === first) first++;
          continue;
        }
        let record;
        try { record = readJson(file); } catch { continue; }
        const e = record?.envelope;
        if (typeof e?.id !== 'string' || !ID_RE.test(e.id)) continue;
        const time = Date.parse(e.ts);
        const eligible = box === 'outbox'
          ? e.needs === 'none'
          : (await isMessageHandled(e.id)) || Boolean(await router.state.rejection(self, adapter.name, seqString(seq)));
        if (!Number.isFinite(time) || time >= cutoff || protectedIds.has(e.id) || !eligible) {
          surviving.add(e.id);
          retained.add(e.id);
          continue;
        }
        remove(file, box);
        if (seq === first) first++;
      }
      if (apply && first > index.first) moveFirst(dir, first);
      const markers = path.join(dir, '.ids');
      for (const id of names(markers)) {
        const file = path.join(markers, id);
        const stat = statOrNull(file);
        if (stat && !surviving.has(id) && !protectedIds.has(id) && stat.mtimeMs < replayCutoff) {
          remove(file, 'delivery-id');
        }
      }
    }

    for (const adapter of adapters.values()) {
      if (!(adapter instanceof LocalAdapter)) continue;
      for (const box of ['inbox', 'outbox']) {
        const dir = path.join(adapter.root, 'agents', self, box);
        if (!statOrNull(dir) || visited.has(dir)) continue;
        visited.add(dir);
        if (apply) {
          mailBounds(dir); // Recover interrupted appends before changing the retention floor.
          await mailLockAsync(dir, () => scan(dir, box, adapter));
        } else {
          await scan(dir, box, adapter);
        }
      }
    }

    // A remote transport might still replay the message. Only local-only configurations
    // can establish that the last retained delivery has disappeared from every route.
    if ([...adapters.values()].every((a) => a instanceof LocalAdapter)) {
      for (const kind of ['handled', 'announced', 'timed-out', 'receipted']) {
        const dir = path.join(router.state.dir, kind, self);
        for (const id of names(dir)) {
          const file = path.join(dir, id);
          const stat = statOrNull(file);
          if (stat && stat.isFile() && !retained.has(id) && stat.mtimeMs < replayCutoff) {
            remove(file, kind);
          }
        }
      }
      // Compact old rejection markers and stale announcement locks beyond the replay window.
      const rejRoot = path.join(router.state.dir, 'rejections', self);
      for (const adapterName of names(rejRoot)) {
        const dir = path.join(rejRoot, adapterName);
        for (const cursor of names(dir)) {
          const file = path.join(dir, cursor);
          const stat = statOrNull(file);
          if (stat && stat.isFile() && stat.mtimeMs < replayCutoff) remove(file, 'rejections');
        }
      }
      for (const lockKind of ['announcement-locks']) {
        const dir = path.join(router.state.dir, lockKind, self);
        for (const name of names(dir)) {
          const file = path.join(dir, name);
          const stat = statOrNull(file);
          if (stat && stat.isFile() && stat.mtimeMs < replayCutoff) remove(file, lockKind);
        }
      }
      const outDir = path.join(router.state.dir, 'outbound', self);
      for (const name of names(outDir)) {
        if (!name.endsWith('.json')) continue;
        const file = path.join(outDir, name);
        const stat = statOrNull(file);
        if (!stat || !stat.isFile() || stat.mtimeMs >= replayCutoff) continue;
        let saved;
        try { saved = readJson(file); } catch { continue; }
        const envId = saved?.envelope?.id;
        if (envId && retained.has(envId)) continue;
        if (saved?.envelope?.needs !== 'none') continue;
        remove(file, 'outbound');
      }
    }
    return report;
  }

  // A concurrent ticket claim or send must not change whether an envelope is protected
  // during deletion. A preview uses only read operations and can run on legacy data.
  return apply ? (sink.lockedAsync ? sink.lockedAsync(clean) : sink.locked(clean)) : clean();
}
