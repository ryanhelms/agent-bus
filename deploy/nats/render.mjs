#!/usr/bin/env node
// Print the nats-server configuration for a deployment spec: node render.mjs spec.json > nats-server.conf
// With --settings, print the per-login client settings (inbox prefix, agent tokens) instead.
import fs from 'node:fs';
import { checkSpec, clientSettings, passwordVariable, renderBrokerConfig } from '../../lib/nats-broker-config.mjs';

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith('--'));
if (!file) { console.error('usage: render.mjs spec.json [--settings | --env]'); process.exit(2); }
const spec = JSON.parse(fs.readFileSync(file, 'utf8'));
if (args.includes('--settings')) console.log(JSON.stringify(clientSettings(spec), null, 2));
else if (args.includes('--env')) {
  // Variable names only, one per line, to fill in a private env file. No values are generated here.
  const checked = checkSpec(spec);
  const logins = [...(checked.ops ? ['ops'] : []), 'authority', ...checked.people.map((p) => p.login)];
  for (const login of logins) console.log(passwordVariable(login) + '=');
} else process.stdout.write(renderBrokerConfig(spec));
