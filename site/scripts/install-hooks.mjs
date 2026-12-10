#!/usr/bin/env node
// Configures Git core.hooksPath to .githooks at the repository root and ensures pre-commit is executable.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const repoRoot = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
const hookPath = path.join(repoRoot, '.githooks', 'pre-commit');
if (!fs.existsSync(hookPath)) {
  console.error(`[hooks:install] Missing ${hookPath}`);
  process.exit(1);
}
fs.chmodSync(hookPath, 0o755);
execFileSync('git', ['config', 'core.hooksPath', '.githooks'], { cwd: repoRoot, stdio: 'inherit' });
console.log(`[hooks:install] Activated core.hooksPath=.githooks (${repoRoot})`);
