import crypto from 'node:crypto';

export function queueAck(router, envelope) {
  const agent = router._needSelf();
  const hash = crypto.createHash('sha256').update(envelope.id).digest('hex');
  return router.state.queueAck(agent, envelope.id, {
    submission_id: `ack-${hash}`,
    to: envelope.from,
    marker: 'ACK',
    subject: envelope.subject,
    thread: envelope.thread,
    room: envelope.room && envelope.to === envelope.room ? envelope.room : null,
    reply_to: envelope.id,
  });
}

export async function flushAcks(router) {
  const agent = router._needSelf();
  const sent = [];
  const failed = [];
  for (const input of await router.state.pendingAcks(agent)) {
    try {
      const result = await router.send(input);
      if (result.failed.length || result.missing.length) {
        failed.push({ id: input.reply_to, code: 'partial' });
        continue;
      }
      await router.state.removeAck(agent, input.reply_to);
      sent.push({ id: input.reply_to, to: input.to });
    } catch (err) {
      failed.push({ id: input.reply_to, code: err.code ?? 'error', message: err.message });
    }
  }
  return { sent, failed };
}

export async function outstanding(router) {
  const { messages, errors } = await router.receive({ includeHandled: true, dryRun: true });
  const replies = new Map();
  for (const { envelope: e } of messages) {
    if (!e.reply_to) continue;
    if (!replies.has(e.reply_to)) replies.set(e.reply_to, []);
    replies.get(e.reply_to).push(e);
  }
  const pending = [];
  for (const saved of await router.state.outbox(router._needSelf()).list()) {
    const e = saved.envelope;
    if (e.needs === 'none') continue;
    const recipients = new Set();
    for (const [name, dest] of Object.entries(saved.destinations)) {
      const adapter = router.adapters.get(name);
      for (const agent of dest.unresolved ?? []) recipients.add(agent);
      for (const address of dest.recipients) {
        recipients.add(adapter ? router.agentForAddress(address, adapter) ?? address : address);
      }
    }
    if (!recipients.size && !e.room) {
      for (const a of router.resolveAgents(e.to)) recipients.add(a);
    }
    const expected = e.needs === 'ack' ? 'ACK' : 'ANSWER';
    for (const reply of replies.get(e.id) ?? []) {
      if (reply.marker !== expected || reply.thread !== e.thread) continue;
      const replyPrincipal = router.principalOf(reply.from);
      for (const candidate of [...recipients]) {
        if (candidate === reply.from || router.principalOf(candidate) === replyPrincipal) {
          recipients.delete(candidate);
        }
      }
    }
    if (recipients.size) {
      pending.push({
        id: e.id,
        thread: e.thread,
        subject: e.subject,
        needs: e.needs,
        from: e.from,
        awaiting: [...recipients],
        ts: e.ts,
      });
    }
  }
  return { pending, errors };
}
