import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { withAsyncFileLock } from './file-lock.mjs';
import { canonicalJson, readJson, writeJsonAtomic } from './util.mjs';
import { AGENT_RE, ID_RE } from './envelope.mjs';
import { BusError } from './errors.mjs';

export class Outbox {
  constructor(state, agent) {
    if (!AGENT_RE.test(agent)) throw new BusError('bad_agent', 'a valid agent is required');
    this.dir = path.join(state, 'outbound', agent);
  }

  file(key) {
    if (typeof key !== 'string' || !ID_RE.test(key)) {
      throw new BusError('bad_submission', 'submission ID must be a valid 1–128 character ID');
    }
    return path.join(this.dir, crypto.createHash('sha256').update(key).digest('hex') + '.json');
  }

  get(key) {
    return readJson(this.file(key), null);
  }

  list() {
    if (!fs.existsSync(this.dir)) return [];
    return fs.readdirSync(this.dir)
      .filter((n) => n.endsWith('.json'))
      .map((n) => readJson(path.join(this.dir, n)));
  }

  async submit(key, input, envelope, routes, send) {
    const file = this.file(key);
    const signature = crypto.createHash('sha256').update(canonicalJson(input)).digest('hex');
    return withAsyncFileLock(path.join(this.dir, '.locks', path.basename(file).slice(0, 2)), async () => {
      const prev = readJson(file, null);
      if (prev && prev.signature !== signature) {
        throw new BusError('submission_conflict', 'this submission ID already identifies a different message');
      }
      const record = prev ?? { key, signature, input, envelope, routes: [...routes], destinations: {} };
      const save = () => writeJsonAtomic(file, record);
      if (!prev) save();
      return send(record, save);
    });
  }
}
