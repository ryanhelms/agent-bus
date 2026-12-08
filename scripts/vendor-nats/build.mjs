import { build } from 'esbuild';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.resolve(here, '../../lib/vendor');
await fs.mkdir(out, { recursive: true });
await build({
  absWorkingDir: here, entryPoints: ['sdk.mjs'], outfile: path.join(out, 'nats-sdk.mjs'),
  format: 'esm', platform: 'node', target: 'node22', bundle: true, legalComments: 'inline',
  banner: { js: '// Generated from the pinned official NATS SDK by scripts/vendor-nats/build.mjs.\nimport {createRequire as __createRequire} from "node:module"; const require = __createRequire(import.meta.url);' },
});
const packages = ['@nats-io/transport-node', '@nats-io/nats-core', '@nats-io/jetstream', '@nats-io/kv', '@nats-io/nkeys', '@nats-io/nuid', 'tweetnacl'];
const notices = [];
for (const name of packages) {
  const dir = path.join(here, 'node_modules', name);
  const meta = JSON.parse(await fs.readFile(path.join(dir, 'package.json'), 'utf8'));
  notices.push(name + ' ' + meta.version + '\n' + await fs.readFile(path.join(dir, 'LICENSE'), 'utf8'));
}
await fs.writeFile(path.join(out, 'NATS-LICENSES.txt'), notices.join('\n'));
