import fs from 'node:fs';
import path from 'node:path';
import { readJson, writeJsonAtomic, createExclusive, ensureDir, listSeq, seqString } from './util.mjs';
import { withAsyncFileLock, withFileLock } from './file-lock.mjs';
import { ID_RE } from './envelope.mjs';

export const sequenceFile = (dir, seq) => path.join(dir,seqString(seq)+'.json');
const indexPath = dir => path.join(dir,'.index.json');
const intentPath = dir => path.join(dir,'.append.json');
export const mailLock = (dir, fn) => withFileLock(path.join(dir, '.writers'), fn);
export const mailLockAsync = (dir, fn) => withAsyncFileLock(path.join(dir, '.writers'), fn);

// A read-only estimate for maintenance previews, including pre-index mailboxes.
export function snapshotBounds(dir) {
  const saved = readJson(indexPath(dir), null);
  if (saved) return saved;
  const entries = listSeq(dir);
  return { first: entries[0]?.seq ?? 1, last: entries.at(-1)?.seq ?? 0 };
}

// A pre-index writer might have exited between publishing its envelope and its ID.
function indexLegacyDelivery(dir, seq) {
  const envelope = readJson(sequenceFile(dir, seq), null)?.envelope;
  if (typeof envelope?.id === 'string' && ID_RE.test(envelope.id)) {
    createExclusive(path.join(dir, '.ids', envelope.id), String(seq));
  }
}

// Legacy mailboxes are scanned once, including noncontiguous historical sequences.
function readIndex(dir) {
  let index = readJson(indexPath(dir),null);
  if (!index) {
    const entries = listSeq(dir);
    for (const { seq } of entries) {
      try { indexLegacyDelivery(dir, seq); }
      catch (err) { if (!(err instanceof SyntaxError)) throw err; }
    }
    index = { first: entries[0]?.seq ?? 1, last: entries.at(-1)?.seq ?? 0 };
    writeJsonAtomic(indexPath(dir),index);
  }
  return index;
}
function finish(dir, intent, index) {
  const data = sequenceFile(dir,intent.seq);
  if (!fs.existsSync(data)) writeJsonAtomic(data,intent.record);
  createExclusive(path.join(dir,'.ids',intent.id),String(intent.seq));
  if (index.last < intent.seq) {
    index.last = intent.seq;
    writeJsonAtomic(indexPath(dir),index);
  }
  fs.rmSync(intentPath(dir),{force:true});
}
export function mailBounds(dir) {
  if (!fs.existsSync(dir)) return {first:1,last:0};
  const index = readJson(indexPath(dir),null);
  if (index && !fs.existsSync(intentPath(dir)) && !fs.existsSync(sequenceFile(dir,index.last+1))) return index;
  return mailLock(dir,() => {
    const current=readIndex(dir);
    const intent=readJson(intentPath(dir),null);
    if (intent) finish(dir,intent,current);
    // An older running CLI may have appended using the original numbered-file layout.
    let high=current.last;
    while (fs.existsSync(sequenceFile(dir,high+1))) {
      high++;
      try { indexLegacyDelivery(dir, high); }
      catch (err) { if (!(err instanceof SyntaxError)) throw err; }
    }
    if (high!==current.last) { current.last=high; writeJsonAtomic(indexPath(dir),current); }
    return current;
  });
}
export function appendMail(dir,record,id) {
  ensureDir(dir);
  return mailLock(dir,() => {
    const index=readIndex(dir), intent=readJson(intentPath(dir),null);
    if(intent) finish(dir,intent,index);
    if (fs.existsSync(path.join(dir,'.ids',id))) return false;
    let seq=index.last+1;
    while(fs.existsSync(sequenceFile(dir,seq))) seq++;
    const next={seq,id,record};
    writeJsonAtomic(intentPath(dir),next);
    finish(dir,next,index);
    return true;
  });
}
export function moveFirst(dir,first) {
  const index=readIndex(dir);
  if (first>index.first) writeJsonAtomic(indexPath(dir),{...index,first:Math.min(first,index.last+1)});
}
