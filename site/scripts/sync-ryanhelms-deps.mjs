#!/usr/bin/env node
// Local self-contained @ryanhelms/* org dependency synchronizer built directly into the site template.
// Updates @ryanhelms/* packages (tokens, ui, okf, mcp-kit, etc.) to their latest GitHub Packages versions.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function parseArgs(argv) {
  const out = {
    dirs: null,
    scope: '@ryanhelms',
    registry: 'https://npm.pkg.github.com',
    dryRun: false,
    githubOutput: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--dry-run') out.dryRun = true;
    else if (a === '--dirs' && argv[i + 1]) out.dirs = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--scope' && argv[i + 1]) out.scope = argv[++i].trim();
    else if (a === '--registry' && argv[i + 1]) out.registry = argv[++i].trim();
    else if (a === '--github-output' && argv[i + 1]) out.githubOutput = argv[++i].trim();
  }
  return out;
}

function compareSemver(a, b) {
  const pa = a.split('-')[0].split('.').map(Number);
  const pb = b.split('-')[0].split('.').map(Number);
  for (let i = 0; i < 3; i += 1) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function readDeployDirs() {
  for (const candidate of ['deploy.config.json', 'site/deploy.config.json']) {
    if (!fs.existsSync(candidate)) continue;
    try {
      const cfg = JSON.parse(fs.readFileSync(candidate, 'utf8'));
      if (Array.isArray(cfg.orgDeps?.dirs) && cfg.orgDeps.dirs.length > 0) return cfg.orgDeps.dirs;
    } catch {
      // ignore
    }
  }
  return ['.', 'site'];
}

function createTempNpmrc(scope, registry) {
  const token = process.env.NODE_AUTH_TOKEN || process.env.GITHUB_TOKEN || '';
  const host = registry.replace(/^https?:\/\//, '').replace(/\/+$/, '');
  const lines = [`${scope}:registry=${registry}`];
  if (token) lines.push(`//${host}/:_authToken=${token}`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-ryanhelms-deps-'));
  const file = path.join(dir, '.npmrc');
  fs.writeFileSync(file, `${lines.join('\n')}\n`, { mode: 0o600 });
  return { dir, file };
}

function fetchLatestVersion(pkg, registry, userconfig) {
  try {
    const raw = execFileSync(
      'npm',
      ['view', pkg, 'version', '--registry', registry, '--userconfig', userconfig],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim();
    return /^\d+\.\d+\.\d+/.test(raw) ? raw : null;
  } catch (err) {
    const stderr = err.stderr ? String(err.stderr).trim() : err.message;
    console.warn(`[sync-ryanhelms-deps] Could not resolve ${pkg}: ${stderr}`);
    return null;
  }
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const dirs = opts.dirs || readDeployDirs();
  const scopePrefix = opts.scope.endsWith('/') ? opts.scope : `${opts.scope}/`;
  const tmpNpmrc = createTempNpmrc(opts.scope, opts.registry);

  const versionCache = new Map();
  const changes = [];
  const touchedDirs = new Set();

  try {
    for (const relDir of dirs) {
      const pkgPath = path.resolve(relDir, 'package.json');
      if (!fs.existsSync(pkgPath)) continue;
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      let dirty = false;

      for (const section of ['dependencies', 'devDependencies', 'optionalDependencies']) {
        const deps = pkg[section];
        if (!deps || typeof deps !== 'object') continue;
        for (const [name, currentSpec] of Object.entries(deps)) {
          if (!name.startsWith(scopePrefix) || typeof currentSpec !== 'string') continue;
          if (/^(workspace:|file:|link:|git\+|https?:)/.test(currentSpec)) continue;
          const m = currentSpec.match(/^([\^~]?)(\d+\.\d+\.\d+(?:[-+].+)?)$/);
          if (!m) continue;
          const [, prefix, currentVer] = m;

          if (!versionCache.has(name)) {
            versionCache.set(name, fetchLatestVersion(name, opts.registry, tmpNpmrc.file));
          }
          const latest = versionCache.get(name);
          if (!latest || compareSemver(latest, currentVer) <= 0) continue;

          const nextSpec = `${prefix}${latest}`;
          deps[name] = nextSpec;
          dirty = true;
          touchedDirs.add(relDir);
          changes.push({ dir: relDir, section, pkg: name, from: currentSpec, to: nextSpec });
        }
      }

      if (dirty && !opts.dryRun) {
        fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
      }
    }
  } finally {
    fs.rmSync(tmpNpmrc.dir, { recursive: true, force: true });
  }

  const updated = changes.length > 0;
  const summary = updated
    ? changes.map((c) => `${c.pkg} ${c.from} -> ${c.to} (${c.dir})`).join('; ')
    : 'All @ryanhelms dependencies are up to date.';

  console.log(JSON.stringify({ updated, dryRun: opts.dryRun, touchedDirs: [...touchedDirs], changes, summary }, null, 2));

  if (opts.githubOutput) {
    fs.appendFileSync(
      opts.githubOutput,
      `updated=${updated ? 'true' : 'false'}\ndirs=${[...touchedDirs].join(',')}\nsummary=${summary.replace(/\r?\n/g, ' ')}\n`,
      'utf8',
    );
  }
}

main();
