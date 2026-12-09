import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { BusError } from './errors.mjs';
import { MAX_INPUT_BYTES } from './enroll-blob.mjs';
import { parseIdentity, ruleTemplate } from './enroll-auto.mjs';
import { redactDeep } from './secrets.mjs';
import { sleep, writeFileAtomic } from './util.mjs';

async function readSource(src) {
  if (src === '-') {
    const chunks = [];
    let size = 0;
    for await (const c of process.stdin) {
      size += c.length;
      if (size > MAX_INPUT_BYTES) {
        throw new BusError('blob_too_large', `the input is over ${MAX_INPUT_BYTES} bytes: paste only the enrollment line`);
      }
      chunks.push(c);
    }
    return Buffer.concat(chunks).toString('utf8');
  }
  if (src.length < 1024 && !src.includes('\n') && fs.existsSync(src) && fs.statSync(src).isFile()) {
    if (fs.statSync(src).size > MAX_INPUT_BYTES) {
      throw new BusError('blob_too_large', `${src} is over ${MAX_INPUT_BYTES} bytes: paste only the enrollment line`);
    }
    return fs.readFileSync(src, 'utf8');
  }
  return src;
}

/** Write a one-line blob to a file (mode 0600) or to standard output. */
function writeBlob(dest, line, rawOut) {
  if (dest === '-') rawOut(line);
  else writeFileAtomic(dest, `${line}\n`);
}

const csv = (v) => (v === undefined ? undefined : String(v).split(',').map((x) => x.trim()).filter(Boolean));

async function autoApproveCommand(enroller, args, flags, out, err, rawOut, { EXIT, Usage, positive }) {
  if (args.length) {
    throw new Usage('--auto never takes the words: nobody is asked. Remove them, or drop --auto for the human path');
  }
  if (flags.in === undefined) {
    throw new Usage('usage: enroll approve --auto --in FILE|-|TEXT --authenticated-as <source>:<id> [--where TICKET|CHANNEL]');
  }
  if (!flags['authenticated-as']) {
    throw new Usage('--authenticated-as <source>:<id> is required: the provider\'s own author of the request (for example the Jira comment author\'s account id). It is never read from the request');
  }
  if (flags.json && flags.out === '-') throw new Usage('--json already carries the grant line; drop --out -');

  const text = await readSource(flags.in);
  const r = await enroller.autoApprove({
    request: text,
    identity: parseIdentity(flags['authenticated-as']),
    where: flags.where,
    postedAt: flags['posted-at'],
    maxBlobBytes: flags['max-bytes'] !== undefined ? positive(flags['max-bytes'], 'max-bytes') : undefined,
  });
  const summary = {
    ok: true,
    agent: r.agent,
    fingerprint: r.hash,
    grant_expires: r.expires_at,
    adapters: Object.fromEntries(Object.entries(r.adapters).map(([n, s]) => [n, s.credentials])),
    rule: r.auto.rule,
    authenticated_as: `${r.auto.identity.source}:${r.auto.identity.id}`,
    where: r.auto.where,
    used_today: r.auto.used_today,
    limit: r.auto.limit,
    grant_bytes: r.blob_bytes,
    notice: r.notice,
    notes: r.notes,
  };
  if (flags.out !== undefined) writeBlob(flags.out, r.blob, rawOut);
  if (flags.json) {
    out(JSON.stringify({ ...summary, grant: r.blob }));
    return EXIT.OK;
  }
  const dest = flags.out ?? '-';
  if (flags.out === undefined) writeBlob('-', r.blob, rawOut);
  (dest === '-' ? err : out)([
    `approved ${r.agent} under rule ${summary.rule}, authenticated as ${summary.authenticated_as}; no person was asked. The grant expires ${r.expires_at} and works once`,
    ...Object.entries(summary.adapters).map(([n, c]) => `  ${n}: ${c.join(', ') || 'no credentials'}`),
    `grant line: ${dest === '-' ? 'printed on standard output' : `written to ${dest}`}, ${r.blob_bytes} bytes. It is ciphertext. Post it back where the request was`,
    ...(r.notice ? [`notice: told ${r.agent} the grant was posted (no ciphertext in it), via ${r.notice.delivered.join(', ')}`] : []),
    `used today by ${r.agent}: ${summary.used_today} of ${summary.limit}`,
    ...r.notes.map((n) => `note: ${n}`),
  ].join('\n'));
  return EXIT.OK;
}

export async function enrollCommand(enroller, rest, flags, print, out, err, rawOut, helpers) {
  const { EXIT, Usage, positive, nonnegative } = helpers;
  const [sub, ...a] = rest;

  switch (sub) {
    case 'key': {
      const info = enroller.approverPublicKey();
      print(info, `approver:    ${info.approver}\npublic_key:  ${info.public_key}\nfingerprint: ${info.fingerprint}`);
      return EXIT.OK;
    }

    case 'request': {
      const blobMode = flags.out !== undefined;
      if (flags.out === '-' && flags.json) throw new Usage('--out - cannot be combined with --json (both write to stdout)');
      const r = await enroller.request({
        to: flags.to,
        adapters: csv(flags.adapters),
        post: blobMode ? !!flags.post : true,
        replace: !!flags.replace,
        approverKey: flags['approver-key'],
      });
      if (blobMode) writeBlob(flags.out, r.blob, rawOut);
      const say = flags.out === '-' ? err : out;
      const lines = [
        `enrollment requested as ${r.agent}${r.delivered.length ? `, sent to ${r.to} via ${r.delivered.join(', ')}` : `, for ${r.to}; nothing was sent over the bus`}`,
        `fingerprint: ${r.words}`,
      ];
      if (r.replaced) {
        lines.push(`replaced the earlier request (fingerprint ${r.replaced.fingerprint}, made ${r.replaced.created_at}): its private key is gone, so a grant ${r.replaced.to} issued for it can no longer be opened. ${r.replaced.to} must approve this request instead${r.replaced.forced ? ', and under standing approval the old grant blocks it until it expires or `enroll auto-release` is run' : ''}.`);
      }
      if (blobMode) {
        lines.push(`request line: ${flags.out === '-' ? 'printed on standard output' : `written to ${flags.out}`} (${Buffer.byteLength(r.blob)} bytes, no secret in it). Give it to ${r.to} over any channel: a Jira comment, a chat message, email.`);
      }
      lines.push(
        `Tell ${r.to} these eight words by ANOTHER route than the one that carried the request (voice, a text message). They must match before ${r.to} approves.`,
        blobMode ? `${r.to} sends back one grant line (ciphertext). Then run: agent-bus enroll accept --in <the line, or a file, or ->` : `The approver runs: agent-bus enroll approve ${r.words}`,
        blobMode ? '' : 'Then run: agent-bus enroll accept --timeout 600',
      );
      if (flags.json) out(JSON.stringify({ ...r, blob: undefined }, null, 2));
      else say(lines.filter(Boolean).join('\n'));
      return EXIT.OK;
    }

    case 'pending': {
      const list = await enroller.requests();
      print(
        list.map(({ public_key, ...rest2 }) => rest2),
        list.length ? list.map((r) => `${r.words}  ${r.agent}  ${r.ts}${r.granted ? '  (already approved)' : ''}`).join('\n') : 'no open requests',
      );
      return EXIT.OK;
    }

    case 'approve': {
      if (flags.auto) return await autoApproveCommand(enroller, a, flags, out, err, rawOut, helpers);
      const pasted = flags.in !== undefined ? await readSource(flags.in) : undefined;
      const typed = a.join(' ');
      if (pasted !== undefined && !typed) {
        const seen = enroller.inspectRequest(pasted);
        throw new BusError('confirm_fingerprint', `this request is from ${seen.agent}${seen.adapters.length ? ` (asks for ${seen.adapters.join(', ')})` : ''} and carries the fingerprint ${seen.words}. Do not trust that line: get the eight words from the new agent's own screen by another route (voice, a text message), then run again with the words you were given: agent-bus enroll approve <words> --in ...`);
      }
      if (!typed) {
        throw new Usage('usage: enroll approve <fingerprint words> [--in FILE|-|TEXT] [--out FILE|-] [--max-bytes N] [--adapters a,b] [--role R] [--may-send A,B] [--thread KEY] [--force]');
      }
      const dest = flags.out ?? (pasted !== undefined ? '-' : undefined);
      if (dest === '-' && flags.json) throw new Usage('--out - cannot be combined with --json (both write to stdout)');
      const r = await enroller.approve(typed, {
        adapters: csv(flags.adapters),
        role: flags.role,
        may_send: csv(flags['may-send']),
        ticket: flags.thread,
        force: !!flags.force,
        request: pasted,
        blob: dest !== undefined,
        post: flags.post ? true : pasted !== undefined ? false : undefined,
        maxBlobBytes: flags['max-bytes'] !== undefined ? positive(flags['max-bytes'], 'max-bytes') : undefined,
      });
      if (dest !== undefined) writeBlob(dest, r.blob, rawOut);
      const say = dest === '-' ? err : out;
      const text = [
        `approved ${r.agent} (${r.words}); the grant expires ${r.expires_at} and works once`,
        ...Object.entries(r.adapters).map(([n, s]) => `  ${n}: ${s.credentials.length ? s.credentials.map((c) => `${c} (${s.scopes[c]}${s.minted.includes(c) ? ', minted' : ''})`).join(', ') : 'no credentials'}`),
        ...(r.notice ? [`notice: told ${r.agent} the grant was posted (no ciphertext in it), via ${r.notice.delivered.join(', ')}`] : []),
        ...(dest !== undefined ? [`grant line: ${dest === '-' ? 'printed on standard output' : `written to ${dest}`}, ${r.blob_bytes} of ${r.blob_limit} bytes. It is ciphertext: only ${r.agent}'s key opens it. Send it back over the channel the request came on.`] : []),
        ...r.notes.map((n) => `note: ${n}`),
      ].join('\n');
      if (flags.json) out(JSON.stringify(redactDeep({ ...r, blob: undefined }), null, 2));
      else say(text);
      return EXIT.OK;
    }

    case 'accept': {
      const pasted = flags.in !== undefined ? await readSource(flags.in) : undefined;
      const timeoutS = flags.timeout !== undefined ? nonnegative(flags.timeout, 'timeout') : 0;
      const deadline = timeoutS && pasted === undefined ? Date.now() + timeoutS * 1000 : Date.now();
      for (;;) {
        const r = await enroller.accept({
          ...(pasted === undefined ? {} : { blob: pasted }),
          ...(flags['approver-key'] ? { approverKey: flags['approver-key'] } : {}),
        });
        if (r && flags.json) {
          out(JSON.stringify({
            ok: true,
            agent: r.agent,
            approver: r.approver,
            role: r.role,
            adapters: r.adapters,
            stored: r.stored,
            todo: r.steps,
            notes: r.notes,
            config: r.config,
            registry: r.registry,
            store: r.store,
          }));
          return EXIT.OK;
        }
        if (r) {
          print(r, [
            `enrolled ${r.agent}; approved by ${r.approver}; adapters ${r.adapters.join(', ') || '(none)'}`,
            ...r.stored.map((s) => `  stored ${s.adapter}/${s.name} in ${r.store} (read from ${s.env})`),
            `wrote ${r.config} and ${r.registry}`,
            ...r.steps.map((s) => `to do: ${s}`),
            ...r.notes.map((n) => `note: ${n}`),
          ].join('\n'));
          return EXIT.OK;
        }
        const n = enroller.lastNotice;
        const hint = n
          ? `${n.approver} says the grant was issued and will be posted${n.where ? ` in ${n.where}` : ''}${n.expires_at ? `, and expires ${n.expires_at}` : ''}: it is not on the bus, so waiting here will not find it. Read the grant line there as soon as it appears and run: agent-bus enroll accept --in <the line, or a file, or ->`
          : null;
        if (n || Date.now() >= deadline) {
          if (flags.json) out(JSON.stringify({ ok: false, code: n ? 'grant_out_of_band' : 'no_grant_yet', ...(n ? { notice: n } : {}) }));
          err(`agent-bus: ${n ? 'the grant is not on the bus' : 'no grant has arrived yet'}${hint ? `\n${hint}` : ''}`);
          return EXIT.TIMEOUT;
        }
        await sleep(Math.min(2000, Math.max(0, deadline - Date.now())));
      }
    }

    case 'revoke': {
      if (!a[0]) throw new Usage('usage: enroll revoke <agent>');
      const r = await enroller.revoke(a[0]);
      print(r, [
        `revoked ${r.agent}: registry entry removed. This does not stop the credentials it already holds; rotate them:`,
        ...Object.entries(r.adapters).flatMap(([n, v]) => [
          `  ${n}: rotate ${v.rotate.join(', ') || '(nothing shared)'}; holders to update: ${v.holders.join(', ') || '(none)'}`,
          ...v.notes.map((x) => `    ${x}`),
        ]),
        ...r.notes.map((n) => `note: ${n}`),
      ].join('\n'));
      return EXIT.OK;
    }

    case 'auto-status': {
      const st = await enroller.autoStatus();
      if (flags.json) {
        out(JSON.stringify(st, null, 2));
        return EXIT.OK;
      }
      out([
        `automatic approval: ${st.env_off ? 'OFF (AGENT_BUS_ENROLL_AUTO=off)' : st.paused ? 'PAUSED (enroll auto --resume to lift)' : st.rules.length ? 'on' : 'off: no rules (registry.auto_approve is empty)'}`,
        ...st.rules.flatMap((r) => [
          `rule ${r.index}: agent ${r.agent}  as ${r.identities.join(', ')}  adapters ${r.adapters.join(', ')}${r.role ? `  role ${r.role}` : ''}${r.ticket_pattern ? `  ticket /${r.ticket_pattern}/` : ''}${r.channel ? `  channel ${r.channel.join(', ')}` : ''}`,
          `    ${r.expired ? 'EXPIRED' : r.expires ? `expires ${r.expires.slice(0, 10)}` : 'never expires'}; max age ${r.max_age_s}s; ${r.used_today} used today (limit ${r.max_per_day} per agent per day); covers ${r.covers_known.join(', ') || 'no known agent yet'}`,
        ]),
        st.uncovered.length ? `no standing approval for: ${st.uncovered.map((u) => `${u.agent} (${u.seen_as.join(', ')})`).join('; ')}` : 'every known agent is covered by a rule',
        ...(st.last_approvals.length ? ['last approvals:', ...st.last_approvals.map((x) => `  ${x.at}  ${x.agent}  as ${x.source}:${x.id}  ${x.adapters.join(',')}  rule ${x.rule}  ${x.fingerprint.slice(0, 12)}`)] : ['no automatic approvals yet']),
        ...(st.last_releases.length ? ['last releases of the one-live-grant hold:', ...st.last_releases.map((x) => `  ${x.at}  ${x.agent}  grant ${x.grant_id}  by ${x.released_by}`)] : []),
        ...(st.last_refusals.length ? ['last refusals:', ...st.last_refusals.map((x) => `  ${x.at}  ${x.agent ?? '(unreadable request)'}  as ${x.source}:${x.id}  ${x.outcome}`)] : []),
      ].join('\n'));
      return EXIT.OK;
    }

    case 'auto': {
      if (!!flags.pause === !!flags.resume) throw new Usage('usage: enroll auto --pause | --resume');
      const r = enroller.setAutoPaused(!!flags.pause);
      out(r.paused ? 'automatic approval paused: every `enroll approve --auto` is refused until `enroll auto --resume`' : 'automatic approval resumed');
      return EXIT.OK;
    }

    case 'auto-release': {
      if (!a[0]) throw new Usage('usage: enroll auto-release <agent>');
      const r = enroller.autoRelease(a[0]);
      if (flags.json) {
        out(JSON.stringify(r, null, 2));
        return EXIT.OK;
      }
      out(r.released
        ? `released the hold on ${r.agent}: grant ${r.released.grant_id} (fingerprint ${r.released.fingerprint.slice(0, 12)}, would have blocked a new key until ${r.released.expires_at}). A new request from ${r.agent} with a different key can be approved now; it counts against today's limit. The released grant is not cancelled: whoever holds its key can still open it until ${r.released.expires_at}. Logged by ${r.by} at ${r.at}.`
        : `nothing to release: no live grant is outstanding for ${r.agent} (none was issued under standing approval, it has expired, or it was already released)`);
      return EXIT.OK;
    }

    case 'auto-rule-template': {
      if (!a[0]) throw new Usage('usage: enroll auto-rule-template <agent> --identity <source>:<id> [--identity ...] --adapters a,b [--role R] [--expires 90d|DATE]');
      if (!flags.identity?.length) throw new Usage('give at least one --identity <source>:<id>: a rule without an identity would let anybody who can post enrol their own key');
      if (!flags.adapters) throw new Usage('give --adapters a,b: the most the agent may be given');
      const rule = ruleTemplate({
        agent: a[0],
        identities: flags.identity.map(parseIdentity),
        adapters: csv(flags.adapters),
        role: flags.role,
        expires: flags.expires,
      });
      rawOut(JSON.stringify(rule));
      err('Review it, then paste it as one item of the "auto_approve" list under "registry" in your own config file (or the registry file beside it). Nothing was written and no rule was added. Put the account id from the provider\'s own profile in "id"; see the README, "Getting standing approval for an agent".');
      return EXIT.OK;
    }

    case 'exec': {
      if (!a.length) throw new Usage('usage: enroll exec -- <command> [args...]');
      const extra = await enroller.credentialEnv();
      const r = spawnSync(a[0], a.slice(1), { stdio: 'inherit', env: { ...enroller.env, ...extra } });
      if (r.error) throw new BusError('exec_failed', `cannot run ${a[0]}: ${r.error.code ?? 'error'}`);
      return r.status ?? EXIT.ERROR;
    }

    default:
      throw new Usage('usage: enroll key|request|pending|approve|accept|revoke|auto-status|auto|auto-release|auto-rule-template|exec');
  }
}
