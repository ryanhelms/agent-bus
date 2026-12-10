export async function roomCommand(router, rest, flags, print, { EXIT, Usage }) {
  const [sub, ...a] = rest;
  const line = (r) => `${r.name}  ${r.state}${r.private ? '  private' : ''}${r.subject ? `  subject ${r.subject}` : ''}  owner ${r.owner}${r.idle ? '  IDLE' : ''}${r.refs?.length ? `  refs=${r.refs.join(',')}` : ''}${r.purpose ? `  - ${r.purpose}` : ''}`;

  switch (sub) {
    case 'sync': {
      const result = await router.syncRooms(a[0]);
      print(result, `reconciled ${result.merged.length} room bindings`);
      return result.errors.length ? EXIT.PARTIAL : EXIT.OK;
    }

    case 'create': {
      const res = await router.createRoom({
        name: a[0],
        purpose: flags.purpose ?? '',
        subject: flags.subject ?? null,
        private: flags.public === true ? false : flags.private !== undefined ? flags.private : flags.public === false ? true : undefined,
        refs: flags.ref ?? [],
      });
      const lines = [
        `${res.created ? 'created' : 'exists'}: ${line(res.room)}`,
        ...Object.entries(res.adapters).map(([n, v]) => `  on ${n}: ${v.address}`),
        ...res.skipped.map((s) => `  not on ${s.adapter}: ${s.reason}${s.message ? ` (${s.message})` : ''}`),
      ];
      print(res, lines.join('\n'));
      return EXIT.OK;
    }

    case 'show':
    case 'info': {
      if (!a[0]) throw new Usage(`usage: room ${sub} <room>`);
      const room = await router.showRoom(a[0]);
      const lines = [
        line(room),
        ...(room.refs?.length ? [`refs: ${room.refs.join(' ')}`] : []),
        ...Object.entries(room.adapters ?? {}).map(([n, v]) => `  on ${n}: ${v.address}`),
      ];
      print(room, lines.join('\n'));
      return EXIT.OK;
    }

    case 'update': {
      if (!a[0]) throw new Usage('usage: room update <room> [--purpose T] [--subject KEY] [--ref LINK]... [--clear-refs]');
      if (flags['clear-refs'] && flags.ref !== undefined) {
        throw new Usage('cannot combine --clear-refs with --ref');
      }
      const refs = flags['clear-refs'] ? [] : flags.ref;
      if (flags.purpose === undefined && flags.subject === undefined && refs === undefined) {
        throw new Usage('usage: room update <room> [--purpose T] [--subject KEY] [--ref LINK]... [--clear-refs]');
      }
      const updated = await router.updateRoom({
        name: a[0],
        ...(flags.purpose !== undefined ? { purpose: flags.purpose } : {}),
        ...(flags.subject !== undefined ? { subject: flags.subject } : {}),
        ...(refs !== undefined ? { refs } : {}),
      });
      print(updated, `updated: ${line(updated)}`);
      return EXIT.OK;
    }

    case 'invite': {
      if (a.length < 2) throw new Usage('usage: room invite <room> <agent>...');
      const results = await router.invite(a[0], a.slice(1));
      print(
        results,
        results.map((r) => `${r.agent}: ${r.status}${Object.entries(r.adapters).map(([n, s]) => ` [${n}: ${s}]`).join('')}${r.invite_sent ? ' (INVITE sent to its inbox)' : ''}${r.invite_error ? ` (INVITE not sent: ${r.invite_error})` : ''}`).join('\n'),
      );
      return results.every((r) => ['invited', 'already_invited', 'already_member'].includes(r.status) && !r.invite_error)
        ? EXIT.OK
        : EXIT.PARTIAL;
    }

    case 'join':
    case 'leave':
    case 'archive': {
      if (sub === 'archive' && flags.subject) {
        const res = await router.archiveSubject(flags.subject);
        print(res, res.length ? res.map((r) => `${r.room}: ${r.ok ? 'archived' : r.error}`).join('\n') : `no open room for ${flags.subject}`);
        return res.every((r) => r.ok) ? EXIT.OK : EXIT.PARTIAL;
      }
      if (!a[0]) throw new Usage(`usage: room ${sub} <room>`);
      const room = await router[sub](a[0]);
      print(room, `${sub === 'join' ? 'joined' : sub === 'leave' ? 'left' : 'archived'} ${a[0]}`);
      return EXIT.OK;
    }

    case 'list': {
      const rooms = await router.listRooms({ state: flags.state, idle: !!flags.idle });
      print(rooms, rooms.length ? rooms.map(line).join('\n') : 'no rooms');
      return EXIT.OK;
    }

    case 'members': {
      if (!a[0]) throw new Usage('usage: room members <room>');
      const ms = await router.members(a[0]);
      print(ms, ms.map((m) => `${m.agent ?? m.address}  ${m.status}  [${m.adapter}]`).join('\n') || 'no members');
      return EXIT.OK;
    }

    default:
      throw new Usage('usage: room create|show|info|update|invite|join|leave|archive|list|members|sync');
  }
}
