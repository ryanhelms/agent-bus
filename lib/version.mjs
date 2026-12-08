import fs from 'node:fs';
import path from 'node:path';

/**
 * The plugin's own version: the 12-character commit it was installed from. Claude Code installs a
 * plugin into a directory named after that commit. Versioned marketplace installs use the
 * first 12 characters of their packaged runtime digest as the compatible sender version.
 * When the plugin runs from a git checkout instead (the marketplace clone a PATH link points into, or
 * a source tree), the version is that checkout's HEAD commit, read from the files under .git without
 * running git (see gitCommit). AGENT_BUS_VERSION overrides both; AGENT_BUS_VERSION=none means no
 * version. Anything else that fails gives null, and no version is sent. A reader warns when a sender's version differs from its own;
 * it never refuses a message for it.
 */
export const VERSION_RE = /^[0-9a-f]{7,40}$/;

export function pluginVersion({ env = process.env, root = path.join(import.meta.dirname, '..') } = {}) {
  const given = env.AGENT_BUS_VERSION;
  if (given && VERSION_RE.test(given.toLowerCase())) return given.toLowerCase().slice(0, 12);
  if (given === 'none') return null;
  const name = path.basename(root);
  if (/^[0-9a-f]{12}$/.test(name)) return name;
  if (/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(name)) {
    try {
      const { args } = JSON.parse(readSmall(path.join(root, '.mcp.json'))).mcpServers['agent-bus'];
      const pin = args.at(-1);
      if (args.at(-2) === name && typeof pin === 'string' && /^[0-9a-f]{64}$/.test(pin)) return pin.slice(0, 12);
    } catch { /* A source checkout can also have a version-shaped directory name. */ }
  }
  return gitCommit(root);
}

const SHA_RE = /^[0-9a-f]{40}$/;
const REF_RE = /^refs\/(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+$/;
const MAX_UP = 6;
const MAX_BYTES = 1 << 20;

const real = (p) => { try { return fs.realpathSync(p); } catch { return null; } };
const inside = (child, parent) => child === parent || child.startsWith(parent + path.sep);
function readSmall(p) {
  const st = fs.statSync(p);
  if (!st.isFile() || st.size > MAX_BYTES) throw new Error('not a small file');
  return fs.readFileSync(p, 'utf8');
}

/**
 * The 12-character HEAD commit of the git checkout that holds `root`, read from files only (no git
 * process). It looks for .git in `root` and up to six directories above it. A .git directory is the
 * checkout's own. A .git file (a linked worktree) names its gitdir with "gitdir: <path>"; that is
 * followed only when it is a <repo>/.git/worktrees/<name> directory whose "commondir" is that same
 * <repo>/.git. HEAD is a commit, or "ref: refs/..." looked up as a loose ref and then in packed-refs,
 * and every file read must stay inside the gitdir or the common .git directory (after resolving
 * links). Anything unexpected gives null.
 */
export function gitCommit(root) {
  try {
    let dir = real(root);
    for (let i = 0; dir && i <= MAX_UP; i++) {
      const dotgit = path.join(dir, '.git');
      if (fs.existsSync(dotgit)) return commitFrom(dotgit);
      const up = path.dirname(dir);
      if (up === dir) break;
      dir = up;
    }
  } catch { /* fall through */ }
  return null;
}

function commitFrom(dotgit) {
  const st = fs.lstatSync(dotgit);
  let gitdir;
  let common;
  if (st.isDirectory()) {
    gitdir = real(dotgit);
    common = gitdir;
  } else if (st.isFile()) {
    const m = /^gitdir: (.+)$/m.exec(readSmall(dotgit));
    if (!m) return null;
    gitdir = real(path.resolve(path.dirname(dotgit), m[1].trim()));
    if (!gitdir || path.basename(path.dirname(gitdir)) !== 'worktrees') return null;
    common = path.dirname(path.dirname(gitdir));
    if (path.basename(common) !== '.git') return null;
    const named = real(path.resolve(gitdir, readSmall(path.join(gitdir, 'commondir')).trim()));
    if (named !== common) return null;
  } else {
    return null;
  }
  if (!gitdir || !common) return null;
  const head = readSmall(path.join(gitdir, 'HEAD')).trim();
  if (SHA_RE.test(head)) return head.slice(0, 12);
  const ref = /^ref: (\S+)$/.exec(head)?.[1];
  if (!ref || !REF_RE.test(ref) || ref.split('/').includes('..')) return null;
  for (const base of [gitdir, common]) {
    const file = real(path.join(base, ref));
    if (file && inside(file, base)) {
      const sha = readSmall(file).trim();
      return SHA_RE.test(sha) ? sha.slice(0, 12) : null;
    }
  }
  const packed = real(path.join(common, 'packed-refs'));
  if (!packed || !inside(packed, common)) return null;
  for (const line of readSmall(packed).split('\n')) {
    const [sha, name] = line.trim().split(' ');
    if (name === ref && SHA_RE.test(sha)) return sha.slice(0, 12);
  }
  return null;
}

/** Compare a sender's version with this one. Unknown on either side is not a difference. */
export function versionNote(sender, mine) {
  if (!sender || !mine) return null;
  const same = sender.startsWith(mine) || mine.startsWith(sender);
  return same ? null : { sender, mine, differs: true };
}
