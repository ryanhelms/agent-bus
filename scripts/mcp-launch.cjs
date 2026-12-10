// Inline in the host manifest so the CLI keeps the caller's working directory.
// Only code matching the installed manifest may start the stdio server.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const [version, pin] = process.argv.slice(1);

function verified(root) {
  if (!root || !path.isAbsolute(root)) return false;
  try {
    const hash = crypto.createHash('sha256');
    function walk(dir) {
      return fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap(entry => {
        const name = dir + '/' + entry.name;
        return entry.isDirectory() ? walk(name) : [name];
      });
    }
    const files = ['package.json', 'scripts/agent-bus', ...walk('lib').filter(file => file.endsWith('.mjs'))];
    for (const file of files.sort()) {
      hash.update(file + '\0').update(fs.readFileSync(path.join(root, file))).update('\0');
    }
    return hash.digest('hex') === pin;
  } catch { return false; }
}

const HARNESS_LOCATIONS = [
  { homeEnv: 'CODEX_HOME', defaultParts: ['.codex'], layouts: ['cache', 'direct'] },
  { homeEnv: 'CLAUDE_CONFIG_DIR', defaultParts: ['.claude'], layouts: ['cache', 'direct'] },
  { homeEnv: 'GEMINI_CONFIG_DIR', defaultParts: ['.gemini', 'config'], layouts: ['direct', 'config-direct', 'cache'] },
  { homeEnv: 'CURSOR_CONFIG_DIR', defaultParts: ['.cursor'], layouts: ['direct', 'cache'] },
  { homeEnv: 'OPENCODE_CONFIG_DIR', defaultParts: ['.opencode'], layouts: ['direct', 'cache'] },
  { homeEnv: 'XDG_DATA_HOME', defaultParts: ['.local', 'share'], layouts: ['opencode-direct', 'direct'] },
];

function checkCache(cache) {
  let marketplaces;
  try { marketplaces = fs.readdirSync(cache); }
  catch (err) { if (err.code === 'ENOENT' || err.code === 'EACCES') return null; throw err; }
  for (const market of marketplaces) {
    const base = path.join(cache, market, 'agent-bus');
    const exact = path.join(base, version);
    if (verified(exact)) return exact;
    let entries;
    try { entries = fs.readdirSync(base, { withFileTypes: true }); }
    catch { continue; }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === version) continue;
      const candidate = path.join(base, entry.name);
      if (verified(candidate)) return candidate;
    }
  }
  return null;
}

function installedRoot() {
  const provided = [
    process.env.AGENT_BUS_PLUGIN_ROOT,
    process.env.CLAUDE_PLUGIN_ROOT,
    process.env.CODEX_PLUGIN_ROOT,
    process.env.ANTIGRAVITY_PLUGIN_ROOT,
    process.env.GEMINI_PLUGIN_ROOT,
    process.env.CURSOR_PLUGIN_ROOT,
    process.env.OPENCODE_PLUGIN_ROOT,
    process.env.PLUGIN_ROOT,
  ].find(verified);
  if (provided) return provided;
  for (const harness of HARNESS_LOCATIONS) {
    const raw = process.env[harness.homeEnv];
    const home = raw || path.join(os.homedir(), ...harness.defaultParts);
    for (const layout of harness.layouts) {
      if (layout === 'direct') {
        const candidate = path.join(home, 'plugins', 'agent-bus');
        if (verified(candidate)) return candidate;
      } else if (layout === 'config-direct') {
        const candidate = path.join(home, 'config', 'plugins', 'agent-bus');
        if (verified(candidate)) return candidate;
      } else if (layout === 'opencode-direct') {
        const candidate = path.join(home, 'opencode', 'plugins', 'agent-bus');
        if (verified(candidate)) return candidate;
      } else if (layout === 'cache') {
        const hit = checkCache(path.join(home, 'plugins', 'cache'));
        if (hit) return hit;
      }
    }
  }
}

const root = installedRoot();
if (!root) {
  console.error('Install the matching Agent Bus plugin or set AGENT_BUS_PLUGIN_ROOT to its absolute directory.');
  process.exit(1);
}
const entry = path.join(root, 'scripts', 'agent-bus');
if (process.platform !== 'win32' && typeof process.execve === 'function') {
  process.execve(process.execPath, [process.execPath, entry, 'mcp'], process.env);
}
const child = spawn(process.execPath, [entry, 'mcp'], { stdio: 'inherit', windowsHide: true });
child.on('exit', code => { process.exitCode = code ?? 1; });
child.on('error', () => { process.exitCode = 1; });
for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => child.kill(sig));
