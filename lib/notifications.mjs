import { createHash } from 'node:crypto';
import { BusError } from './errors.mjs';
import { localDay, nextOpen, withinHours } from './hours.mjs';
import { formatLine, parseLine } from './machine-line.mjs';
import { CONTROL_PRIORITY_MARKERS } from './inbox-policy.mjs';
import { DEFAULT_RECEIPT_MARKERS, ENROLL_MARKERS, NEVER_RECORD_MARKERS } from './markers.mjs';

const RECEIPT_MAX_PER_CALL = 5;
const RECEIPT_MAX_AGE_MS = 10 * 60_000;
const RECEIPT_MAX_TRIES = 3;
const RECEIPT_BACKOFF_MS = 2000;

/**
 * NotificationCoordinator (EIP Aggregator, Correlation Identifier, Request-Reply).
 *
 * Manages quiet hours, PROGRESS digest batching for watchers, automatic ACK receipts,
 * and answer-deadline timeout detection/notifications.
 */
export class NotificationCoordinator {
  constructor(router) {
    this.router = router;
  }

  isUrgent(env) {
    return this.router.config.urgent_markers.includes(env.marker);
  }

  isHeld(env, agent = this.router.self) {
    const { router } = this;
    const hours = router.agents[router.principalOf(agent)]?.hours;
    return Boolean(hours && !this.isUrgent(env) && !withinHours(hours, router.now()));
  }

  async quietNotice(agent, env) {
    const { router } = this;
    const hours = router.agents[router.principalOf(agent)]?.hours;
    if (!hours || this.isUrgent(env) || withinHours(hours, router.now())) return null;
    if (!await router.state.once(`quiet.${router.self}.${agent}.${localDay(hours, router.now())}`)) return null;
    const open = nextOpen(hours, router.now());
    router.emitEvent({
      type: 'message.held',
      source: 'router',
      actor: router.self,
      data: {
        id: env.id,
        from: env.from,
        to: env.to,
        marker: env.marker,
        agent,
        side: 'sender',
        next_open: open ? open.toISOString() : null,
      },
    });
    return `${agent} is outside quiet hours (${hours.start}-${hours.end} ${hours.tz ?? 'UTC'}). The message is delivered and will wake ${agent} ${open ? `from ${open.toISOString()}` : 'when its hours open'}. Silence until then is not a refusal.`;
  }

  async nextAnnouncements({ thread, room, markers, needs, limit = Infinity } = {}) {
    const { router } = this;
    const { messages, rejected, errors } = await router.receive({ thread, room, markers, needs });
    const digest = router.config.digest ?? { markers: [], interval_minutes: 15 };
    const interval = digest.interval_minutes * 60_000;
    const now = router.now().getTime();
    const grouped = new Map();
    const candidates = [];
    let nextWake = Infinity;

    for (const m of messages) {
      const e = m.envelope;
      if (await router.state.isAnnounced(router.self, e.id)) continue;
      if (m.held) {
        const opens = nextOpen(router.agents[router.principalOf(router.self)]?.hours, router.now());
        if (opens) nextWake = Math.min(nextWake, opens.getTime());
        router.emitEvent({
          type: 'message.held',
          source: 'router',
          actor: router.self,
          data: {
            id: e.id,
            from: e.from,
            to: e.to,
            marker: e.marker,
            agent: router.self,
            side: 'receiver',
            next_open: opens ? opens.toISOString() : null,
          },
        });
        continue;
      }
      if (!this.isUrgent(e) && !CONTROL_PRIORITY_MARKERS.includes(e.marker) && digest.markers.includes(e.marker)) {
        const end = (Math.floor(Date.parse(e.ts) / interval) + 1) * interval;
        if (now < end) {
          nextWake = Math.min(nextWake, end);
          continue;
        }
        const key = JSON.stringify([e.room, e.thread, end]);
        if (!grouped.has(key)) {
          const group = [];
          grouped.set(key, group);
          candidates.push({ group, digest: true });
        }
        grouped.get(key).push(m);
      } else {
        candidates.push({ group: [m], digest: false });
      }
    }

    const groups = candidates.length ? await router.state.claimAnnouncements(router.self, candidates, limit) : [];
    const out = groups.map(({ digest: isDigest, fresh }) => {
      if (!isDigest) return fresh[0];
      const ids = fresh.map((m) => m.envelope.id);
      router.emitEvent({
        type: 'message.digest_flushed',
        source: 'router',
        actor: router.self,
        data: {
          count: fresh.length,
          ids,
          room: fresh[0].envelope.room,
          thread: fresh[0].envelope.thread,
          marker: fresh[0].envelope.marker,
        },
      });
      return { ...fresh[0], digest: { count: fresh.length, ids } };
    });
    return { messages: out, pending: messages, rejected, errors, next_wake: Number.isFinite(nextWake) ? nextWake : null };
  }

  async sendNotification(kind, id, options) {
    const { router } = this;
    const self = router._needSelf();
    const digest = createHash('sha256').update(id).digest('hex');
    const submission = `${kind}-${digest}`;
    return router.state.notificationLock(self, kind, digest, async () => {
      const isReceipt = kind === 'receipt';
      if (isReceipt ? await router.state.isReceipted(self, id) : await router.state.isTimedOut(self, id)) {
        return false;
      }
      const saved = await router.state.outbox(self).get(submission);
      const result = saved
        ? await router.retrySubmission(submission)
        : await router.send({ ...options, submission_id: submission });
      if (result.failed.length || result.missing.length) {
        throw new BusError('partial_delivery', 'the notification still has unconfirmed recipients');
      }
      if (isReceipt) await router.state.markReceipted(self, id);
      else await router.state.markTimedOut(self, id);
      return true;
    });
  }

  async sendReceipts(
    messages,
    {
      agentMarkers = DEFAULT_RECEIPT_MARKERS,
      now = this.router.now,
      attempts = null,
      max = RECEIPT_MAX_PER_CALL,
      maxAgeMs = RECEIPT_MAX_AGE_MS,
    } = {},
  ) {
    const { router } = this;
    const self = router._needSelf();
    const sent = [];
    const failed = [];
    const t = now().getTime();

    for (const m of messages) {
      if (sent.length + failed.length >= max) break;
      const e = m.envelope;
      if (e.from === self || e.marker === 'ACK' || m.handled || m.held) continue;
      if (e.marker.startsWith('ENROLL') || ENROLL_MARKERS.includes(e.marker) || NEVER_RECORD_MARKERS.includes(e.marker)) continue;
      if (!(m.kind === 'person' || agentMarkers.includes(e.marker))) continue;
      const line = m.kind === 'person' ? null : parseLine(e.body);
      if (line?.extra?.turn === 'none') continue;
      if (t - Date.parse(e.ts) > maxAgeMs) continue;
      if (await router.state.isReceipted(self, e.id)) continue;
      const tries = attempts?.get(e.id);
      if (tries && (tries.n >= RECEIPT_MAX_TRIES || t < tries.next)) continue;

      const brief = String(e.subject).replace(/\s+/g, ' ').slice(0, 100);
      try {
        const posted = await this.sendNotification('receipt', e.id, {
          to: e.from,
          marker: 'ACK',
          subject: `received ${e.marker}: ${brief}`,
          thread: e.thread,
          reply_to: e.id,
          room: e.room ?? undefined,
          adapters: [m.adapter],
          body: `${line ? `${formatLine(self, 'ACK', { key: line.key, pr: line.pr, head: null, state: 'queued', extra: {} })}\n\n` : ''}Receipt only, from the watcher script: ${self} has this message and will reply in this thread. No model has read it yet.`,
        });
        if (posted) {
          sent.push(e.id);
          router.emitEvent({
            type: 'message.receipt_sent',
            source: 'router',
            actor: self,
            data: {
              id: e.id,
              to: e.from,
              adapter: m.adapter,
              marker: e.marker,
              thread: e.thread,
              room: e.room,
            },
          });
        }
      } catch (err) {
        const n = (tries?.n ?? 0) + 1;
        attempts?.set(e.id, { n, next: t + RECEIPT_BACKOFF_MS * 2 ** (n - 1) });
        failed.push({ id: e.id, code: err.code ?? 'error' });
      }
    }
    return { sent, failed };
  }

  async timeouts({ post = false, now = this.router.now() } = {}) {
    const { router } = this;
    const self = router._needSelf();
    const skipped = [];
    const sent = new Map();
    const selfPrincipal = router.principalOf(self);

    for (const adapter of await router._activeAdapters(await router.activeRoutes(), null, skipped)) {
      const address = router.addressFor(self, adapter);
      if (!address) continue;
      for (const item of await adapter.history({ address, box: 'outbox', dryRun: true })) {
        const e = item.envelope;
        if (e && (e.from === self || router.principalOf(e.from) === selfPrincipal) && e.needs === 'answer' && e.ttl && !sent.has(e.id)) {
          sent.set(e.id, e);
        }
      }
    }

    const due = [...sent.values()].filter((e) => Date.parse(e.ts) + e.ttl * 1000 <= now.getTime());
    const answered = new Set();
    if (due.length) {
      const { messages, errors } = await router.receive({ includeHandled: true, dryRun: true });
      if (errors.length) {
        throw new BusError('incomplete_history', 'cannot determine unanswered requests while part of the inbox is unavailable', { errors });
      }
      for (const m of messages) {
        const r = m.envelope;
        if (!r.reply_to || r.marker === 'ACK') continue;
        const e = sent.get(r.reply_to);
        const fromPrincipal = router.principalOf(r.from);
        if (
          e
          && r.from !== self
          && fromPrincipal !== selfPrincipal
          && (
            r.from === e.to
            || fromPrincipal === router.principalOf(e.to)
            || router.holdsRole(r.from, e.to)
            || (e.room && e.to === e.room && r.room === e.room)
          )
        ) {
          answered.add(r.reply_to);
        }
      }
    }

    const out = [];
    for (const e of due.sort((a, b) => a.ts.localeCompare(b.ts))) {
      if (answered.has(e.id)) continue;
      const after = Math.round((now.getTime() - Date.parse(e.ts)) / 60_000);
      const item = {
        id: e.id,
        to: e.to,
        thread: e.thread,
        room: e.room,
        marker: e.marker,
        subject: e.subject,
        ts: e.ts,
        ttl: e.ttl,
        after_minutes: after,
        posted: await router.state.isTimedOut(self, e.id),
      };
      if (post && !item.posted) {
        try {
          const posted = await this.sendNotification('timeout', e.id, {
            to: e.to,
            room: e.room ?? undefined,
            thread: e.thread,
            marker: 'TIMEOUT',
            subject: e.subject,
            reply_to: e.id,
            body: `No answer after ${after}m to your ${e.marker} "${e.subject}". The message is in reply_to; it is still open, and a late answer is welcome.`,
          });
          item.posted = true;
          if (posted) {
            item.sent_now = true;
            router.emitEvent({
              type: 'message.timeout',
              source: 'router',
              actor: self,
              data: {
                id: e.id,
                to: e.to,
                thread: e.thread,
                room: e.room,
                marker: e.marker,
                after_minutes: after,
                posted: true,
              },
            });
          }
        } catch (err) {
          item.error = err.message;
        }
      }
      out.push(item);
    }
    return { timeouts: out, skipped };
  }
}
