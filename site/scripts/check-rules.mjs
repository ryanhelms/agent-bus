#!/usr/bin/env node
// Portable rulebook projection drift check that finds the nearest .rules/sync.mjs
// up to the repository root (works from '.', 'site/', or 'sites/<name>/').
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

function findSyncScript(startDir) {
  let dir = path.resolve(startDir);
  for (let i = 0; i < 6; i += 1) {
    const candidate = path.join(dir, '.rules', 'sync.mjs');
    if (fs.existsSync(candidate)) {
      return { repoRoot: dir, syncScript: candidate };
    }
    if (fs.existsSync(path.join(dir, '.git'))) break;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

const found = findSyncScript(process.cwd());
if (!found) {
  console.error('[check-rules] FAILED: Could not find .rules/sync.mjs in this directory or any parent directory.');
  process.exit(1);
}

execFileSync(process.execPath, [found.syncScript, '--check'], {
  cwd: found.repoRoot,
  stdio: 'inherit',
});
