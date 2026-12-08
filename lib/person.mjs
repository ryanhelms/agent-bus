/**
 * A person's plain text, read as a message for an agent. PARSING ONLY: this file decides what the text
 * says, never what anyone does about it. Whether a message comes from a person at all is decided
 * elsewhere, by the product's own authentication (the Slack adapter checks the author's user id against
 * its `users` map); nothing in the text can make a sender a person.
 *
 *   [@agent] [COMMAND] text
 *
 * `@agent` addresses one agent (it must be a registry agent when the adapter knows them). A COMMAND is one
 * of the upper-case words below, first, optionally followed by a colon. Lower case is plain text, so
 * "do you have a minute" is a question and not the command DO. No command means ASK.
 */
export const PERSON_COMMANDS = Object.freeze(['ASK', 'DO', 'STATUS', 'PAUSE', 'RESUME', 'STOP']);
/** Markers a person's text can become. Always accepted on inbound, whatever a config's `markers` list says. */
export const PERSON_MARKERS = PERSON_COMMANDS;

const MENTION_RE = /^@([A-Za-z0-9][A-Za-z0-9_.-]{0,63})(?=[\s:,]|$)[\s:,]*/;
const COMMAND_RE = new RegExp(`^(${PERSON_COMMANDS.join('|')})(?::)?(?=\\s|$)`);
export const SUBJECT_MAX = 200;
export const BODY_MAX = 3000;

const clean = (s) => s.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');

/**
 * @returns {null | { to: string|null, marker: string, subject: string, body: string }}
 * null when there is nothing to say (empty text, or only an @mention).
 */
export function parsePersonText(text, { isAgent = () => true, maxBody = BODY_MAX } = {}) {
  if (typeof text !== 'string') return null;
  let t = clean(text.replace(/\r\n/g, '\n')).trim();
  let to = null;
  const m = MENTION_RE.exec(t);
  if (m && isAgent(m[1])) { to = m[1]; t = t.slice(m[0].length).trim(); }
  if (!t) return null;
  const c = COMMAND_RE.exec(t);
  const marker = c ? c[1] : 'ASK';
  const rest = c ? t.slice(c[0].length).trim() : t;
  if (!rest && !c) return null;
  const firstLine = (rest.split('\n')[0] ?? '').replace(/\s+/g, ' ').trim();
  const subject = firstLine ? (firstLine.length > SUBJECT_MAX ? `${firstLine.slice(0, SUBJECT_MAX - 1)}…` : firstLine) : marker;
  // The full text rides in the body whenever the subject is not all of it.
  let body = rest === subject || !rest ? '' : rest;
  // A line that would read as bus footer is made harmless, so a person's text is never refused for it.
  body = body.replace(/^(bus-(?:meta|id): )/gm, ' $1');
  if (body.length > maxBody) body = `${body.slice(0, maxBody - 1)}…`;
  return { to, marker, subject, body };
}
