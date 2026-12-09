#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const version = process.argv[2];
if (!version || !SEMVER_RE.test(version)) {
  console.error('usage: node scripts/release.mjs <X.Y.Z>');
  process.exit(2);
}

const root = fileURLToPath(new URL('../', import.meta.url));
const manifests = ['package.json', '.claude-plugin/plugin.json', '.codex-plugin/plugin.json'];

for (const rel of manifests) {
  const file = path.join(root, rel);
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  data.version = version;
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
}

execFileSync(process.execPath, [path.join(root, 'scripts/build-mcp-manifest.mjs')], { stdio: 'inherit' });
console.log(`Updated manifests and .mcp.json to version ${version}`);
