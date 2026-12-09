import { BusError } from './errors.mjs';

export async function recordsCommand({ sink }, rest, flags, print, { EXIT, Usage, positive }) {
  const [sub, id] = rest;
  const need = (v) => {
    if (!v) throw new Usage(`records ${sub} needs an id`);
    return v;
  };

  switch (sub) {
    case 'list': {
      const list = await sink.list(flags.status ?? 'pending');
      print(
        list,
        list.map((r) => `${r.id}  ${r.marker}  ${r.target?.issue ?? '(no ticket)'}  ${r.created_at}`).join('\n') || 'none',
      );
      return EXIT.OK;
    }

    case 'claim': {
      const list = await sink.claim({ limit: flags.limit === undefined ? 20 : positive(flags.limit, 'limit') });
      print(
        list.map(({ id: i, target, marker, from, thread, subject, text, attempts, lease, lease_until }) => ({
          id: i,
          target,
          marker,
          from,
          thread,
          subject,
          text,
          attempts,
          lease,
          lease_until,
        })),
        list.length
          ? list.map((r) => `${r.id}  ${r.marker}  ${r.target?.issue ?? '(no ticket)'}  lease ${r.lease} until ${r.lease_until}`).join('\n')
          : 'no pending records',
      );
      return EXIT.OK;
    }

    case 'next': {
      const n = await sink.next();
      print(
        n,
        n ? `${n.id}  ${n.marker}  ${n.issue ?? '(no ticket)'}  lease ${n.lease} until ${n.lease_until}\n${n.body}` : 'no pending records',
      );
      return EXIT.OK;
    }

    case 'done':
      print(await sink.done(need(id), { ref: flags.ref?.[0] ?? null, lease: flags.lease }), `done ${id}`);
      return EXIT.OK;

    case 'skip':
      print(await sink.skip(need(id), flags.reason, flags.lease), `skipped ${id}`);
      return EXIT.OK;

    case 'fail':
      print(await sink.fail(need(id), flags.reason ?? 'failed', flags.lease), `returned ${id} to the queue`);
      return EXIT.OK;

    case 'show': {
      const r = await sink.get(need(id));
      if (!r) throw new BusError('not_found', `no record ${id}`);
      print(r, `${r.state}\n${r.record.text}`);
      return EXIT.OK;
    }

    default:
      throw new Usage('usage: records list|claim|next|done|skip|fail|show');
  }
}
