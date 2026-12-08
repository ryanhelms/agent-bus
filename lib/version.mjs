import path from 'node:path';

/**
 * The plugin's own version: the 12-character commit it was installed from. Claude Code installs a
 * plugin into a directory named after that commit, so the plugin root's name is the version.
 * AGENT_BUS_VERSION overrides it (tests, a hand-run checkout). A checkout that is not an install has
 * no version (null), and sends none. A reader warns when a sender's version differs from its own;
 * it never refuses a message for it.
 */
export const VERSION_RE = /^[0-9a-f]{7,40}$/;

export function pluginVersion({ env = process.env, root = path.join(import.meta.dirname, '..') } = {}) {
  const given = env.AGENT_BUS_VERSION;
  if (given && VERSION_RE.test(given.toLowerCase())) return given.toLowerCase().slice(0, 12);
  const name = path.basename(root);
  return /^[0-9a-f]{12}$/.test(name) ? name : null;
}

/** Compare a sender's version with this one. Unknown on either side is not a difference. */
export function versionNote(sender, mine) {
  if (!sender || !mine) return null;
  const same = sender.startsWith(mine) || mine.startsWith(sender);
  return same ? null : { sender, mine, differs: true };
}
