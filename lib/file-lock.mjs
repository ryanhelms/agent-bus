import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ensureDir, readJson, sleep, writeJsonAtomic } from './util.mjs';
import { BusError } from './errors.mjs';

const TICKET_TTL_MS = 120_000;
const CORRUPT_GRACE_MS = 5_000;

// Each participant owns a unique ticket. Removing a dead process's ticket can never
// remove a later owner's lock. Lamport ordering also works across CLI processes.
function enter(directory) {
  ensureDir(directory);
  const id = `${process.pid}-${crypto.randomUUID()}.ticket`;
  const file = path.join(directory, id);
  const leave = () => fs.rmSync(file, { force: true });

  function participants() {
    const result = [];
    const now = Date.now();
    for (const name of fs.readdirSync(directory)) {
      if (!name.endsWith('.ticket') || name === id) continue;
      const other = path.join(directory, name);
      let ticket = null;
      try {
        ticket = readJson(other, null);
      } catch {
        try {
          const stat = fs.statSync(other);
          if (now - stat.mtimeMs > CORRUPT_GRACE_MS) fs.rmSync(other, { force: true });
        } catch {
          /* vanished concurrently */
        }
        continue;
      }
      if (!ticket || typeof ticket !== 'object' || !Number.isInteger(ticket.pid) || typeof ticket.number !== 'number') {
        try {
          const stat = fs.statSync(other);
          if (now - stat.mtimeMs > CORRUPT_GRACE_MS) fs.rmSync(other, { force: true });
        } catch {
          /* vanished concurrently */
        }
        continue;
      }
      const age = typeof ticket.at === 'number' ? now - ticket.at : (() => {
        try { return now - fs.statSync(other).mtimeMs; } catch { return 0; }
      })();
      if (age > TICKET_TTL_MS) {
        fs.rmSync(other, { force: true });
        continue;
      }
      try {
        process.kill(ticket.pid, 0);
      } catch (err) {
        if (err.code === 'ESRCH') {
          fs.rmSync(other, { force: true });
          continue;
        }
        if (err.code !== 'EPERM') throw err;
      }
      result.push({ name, number: ticket.number });
    }
    return result;
  }

  writeJsonAtomic(file, { pid: process.pid, number: 0, at: Date.now() });
  try {
    const number = 1 + participants().reduce((max, p) => Math.max(max, p.number), 0);
    writeJsonAtomic(file, { pid: process.pid, number, at: Date.now() });
    const deadline = Date.now() + 60_000;
    const ready = () => {
      if (!participants().some((p) => p.number === 0 || p.number < number || (p.number === number && p.name < id))) return true;
      if (Date.now() > deadline) throw new BusError('busy', 'another Agent Bus operation is still using this resource');
      return false;
    };
    return { ready, leave };
  } catch (err) {
    leave();
    throw err;
  }
}

const sleeper = new Int32Array(new SharedArrayBuffer(4));
export function withFileLock(directory, fn) {
  const lock = enter(directory);
  try {
    while (!lock.ready()) Atomics.wait(sleeper, 0, 0, 5);
    return fn();
  } finally { lock.leave(); }
}

export async function withAsyncFileLock(directory, fn) {
  const lock = enter(directory);
  try {
    while (!lock.ready()) await sleep(5);
    return await fn();
  } finally { lock.leave(); }
}
