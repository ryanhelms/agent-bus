import fs from 'node:fs';
import { run } from '../lib/cli.mjs';

// A startup event names a session. Trusted user configuration determines its
// principal and bus. No transcript, prompts or repository config are published.
const MAX_HOOK_BYTES = 65536;
const chunks = [];
let size = 0;

const context = (additionalContext) => console.log(JSON.stringify({
  hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext },
}));

let failure = 'startup_input';
try {
  for await (const chunk of process.stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > MAX_HOOK_BYTES) throw new Error('large hook input');
    chunks.push(buf);
  }
  const body = Buffer.concat(chunks).toString('utf8');
  const event = JSON.parse(body);
  const host = process.argv[2];
  if (!['claude', 'codex'].includes(host) || event.hook_event_name !== 'SessionStart') {
    throw new Error('unsupported hook');
  }

  // A session ID already in the environment is the one the MCP server and every CLI call here will use.
  // Register that session, so the address the model is told is the address its tools answer on.
  const pinned = process.env.AGENT_BUS_SESSION_ID;
  const session = pinned ?? event.session_id ?? event.thread_id;
  if (typeof session !== 'string' || !session.length || session.length > 256) {
    throw new Error('missing session ID');
  }
  const cwd = typeof event.cwd === 'string' ? event.cwd : process.cwd();
  const title = event.session_title ?? event.session_name ?? event.thread_title;
  const args = pinned
    ? ['--json', 'identity', ...(process.env.AGENT_BUS_HOST ? [] : ['--host', host])]
    : ['--json', 'identity', '--host', host, '--session', session];
  if (typeof title === 'string' && title.trim() && title.length <= 256) args.push('--title', title);
  if (typeof event.repository_name === 'string' && event.repository_name.length <= 256) {
    args.push('--repository', event.repository_name);
  }
  args.push('--', 'ensure');

  let out = '';
  const code = await run(args, {
    cwd,
    env: { ...process.env, AGENT_BUS_STARTUP_HOOK: '1' },
    io: { out: (s) => { out += s; }, err: () => {} },
  });
  if (code !== 0) {
    let reported;
    try { reported = JSON.parse(out).code; } catch { /* ignore */ }
    failure = typeof reported === 'string' && /^[a-z][a-z0-9_]{0,47}$/.test(reported)
      ? reported
      : 'registration_failed';
    throw new Error(failure);
  }

  const id = JSON.parse(out);
  // Claude uses this file for future Bash calls. Accept only an opaque host
  // session ID in shell syntax; export no subject, user path or binding key.
  if (!pinned && host === 'claude' && process.env.CLAUDE_ENV_FILE && /^[A-Za-z0-9._:-]{1,256}$/.test(session)) {
    fs.appendFileSync(
      process.env.CLAUDE_ENV_FILE,
      `\nexport AGENT_BUS_HOST=claude\nexport AGENT_BUS_SESSION_ID='${session}'\n`,
    );
  }

  const protocol = id.protocol_revision
    ? `\nAgent Bus protocol revision: ${id.protocol_revision}${id.protocol_instructions ? `\n${id.protocol_instructions}` : ''}`
    : '';
  const note = id.needs_name
    ? ' A name collision requires agent-bus identity rename <name>.'
    : !id.online
      ? ' The identity directory is offline. Retry agent-bus identity ensure after reconnection.'
      : !id.writable
        ? ' Another connection holds the session lease. Reconnect before using the bus.'
        : '';
  // With a name mailbox the agent is reached by its name, and its messages come from that name.
  const name = id.mailbox && id.mailbox !== id.address && id.mailbox === id.principal
    ? ` You are ${id.mailbox} on the bus: messages sent to ${id.mailbox} reach you, and yours are sent as ${id.mailbox}.`
    : '';
  context(`Agent Bus session address: ${id.address}.${name}${note}${protocol}`);
} catch {
  // Forward only a bounded diagnostic code, never a path, key or unverified instructions.
  context(`Agent Bus startup failed (${failure}). Verified bus instructions are unavailable. Run agent-bus identity ensure or identity_ensure before using the bus.`);
}
