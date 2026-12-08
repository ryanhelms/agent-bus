import fs from 'node:fs';
import path from 'node:path';
import {sign,verify} from 'node:crypto';
import {BusError} from './errors.mjs';
import {AGENT_RE} from './envelope.mjs';
import {withFileLock} from './file-lock.mjs';
import {readJson,writeJsonAtomic} from './util.mjs';
import {canonical,hash,signingKey,verificationKey} from './protocol-keys.mjs';
import {fileProtocolStore,natsProtocolStore} from './protocol-storage.mjs';
export {initProtocolKeys} from './protocol-keys.mjs';

const hex=/^[0-9a-f]{64}$/;
const fail=(code,msg)=>{throw new BusError(code,msg);};
const revisionKey=seq=>'versions.'+String(seq).padStart(12,'0');
const stageKey=seq=>'stages.'+String(seq).padStart(12,'0');
const receiptKey=r=>'receipts.'+hash(r.session)+'.'+String(r.sequence).padStart(12,'0');
const statuses=new Set(['loaded','delivered','unsupported','failed','pending']);
const signedBytes=doc=>Buffer.from(canonical(['agent-bus-protocol-activation-v1',doc]));
const metadata=({bundle,...rest})=>rest;
function callNow(fn) { return new Date(fn()).toISOString(); }

/** Signed append-only chain. The storage key for sequence N+1 is the CAS, so
 * competing writers cannot fork the active chain or leave a dangling head. */
export async function openProtocolRegistry({config,env=process.env,builtin,validateBundle,identity,now=Date.now,beforeActivate}) {
  const spec=config.protocol??{}, cfg=spec.registry??{type:'filesystem'};
  if(!['filesystem','nats'].includes(cfg.type??'filesystem'))fail('bad_config','Unknown protocol registry backend');
  const remote=cfg.type==='nats', base=cfg.directory??path.join(config.root,'protocol-registry');
  if((remote||cfg.directory)&&!spec.public_key_file)fail('protocol_keys','A shared protocol registry requires an explicitly configured public_key_file');
  if(!remote&&!path.isAbsolute(base))fail('bad_config','Use an absolute protocol registry directory');
  const store=remote?natsProtocolStore(cfg,env):fileProtocolStore(base,Boolean(cfg.directory));
  const namespace=cfg.id??(remote?'nats:'+ (cfg.bucket??'AGENT_BUS_PROTOCOL'):'filesystem');
  const local=path.join(config.root,'protocol-state',hash(canonical([namespace,remote?'jetstream':base,spec.public_key_file??'local'])));
  const anchor=path.join(local,'verified.json'), pending=path.join(local,'pending');
  function baseline(bundle) {
    const digest=hash(canonical(bundle));
    return {revision:hash(canonical(['agent-bus-protocol-builtin-v1',digest])),sequence:0,digest,bundle,source:'builtin',previous:null,action:'builtin',actor:null,at:null};
  }
  const genesis=baseline(validateBundle(structuredClone(builtin)));
  let pub=(remote||cfg.directory)?verificationKey(config):null, cache=[genesis], closed=false;
  const subscriptions=new Set();
  function assertOpen(){if(closed)fail('protocol_closed','Protocol registry has closed');}
  function check(row,previous,history) {
    const {activation:a,signature}=row??{};
    pub??=verificationKey(config);
    if(!a||Object.keys(row).length!==2||typeof signature!=='string'||signature.length!==88||
      Buffer.from(signature,'base64').toString('base64')!==signature||!verify(null,signedBytes(a),pub,Buffer.from(signature,'base64')))fail('protocol_invalid','Protocol activation signature failed verification');
    if(a.v!==1||a.namespace!==namespace||a.previous!==previous.revision||a.sequence!==previous.sequence+1||
        !['publish','rollback'].includes(a.action)||typeof a.actor!=='string'||!AGENT_RE.test(a.actor)||
        !Number.isFinite(Date.parse(a.at))||a.digest!==hash(canonical(a.bundle)))fail('protocol_invalid','Protocol activation failed chain validation');
    if(a.action==='rollback'&&!history.some(r=>r.revision===a.target&&r.digest===a.digest))fail('protocol_invalid','Protocol rollback targets an unverified revision');
    if(a.action==='publish'&&a.target!==null)fail('protocol_invalid','Unexpected protocol target');
    if(a.baseline!==undefined) {
      try {
        if(a.sequence!==1||baseline(a.baseline).revision!==previous.revision||
            canonical(validateBundle(structuredClone(a.baseline)))!==canonical(a.baseline))throw Error();
      }catch{fail('protocol_invalid','Invalid signed protocol baseline');}
    }
    const {baseline:original,...publicActivation}=a;
    return {...publicActivation,revision:hash(canonical(row)),source:remote?'nats':'filesystem'};
  }
  function supported(row) {
    try {
      const bundle=validateBundle(structuredClone(row.bundle));
      if(canonical(bundle)!==canonical(row.bundle))throw new Error('Protocol is not in canonical form');
      return structuredClone({...row,bundle});
    } catch(err) {
      throw new BusError(err.code??'invalid_protocol',err.message,{revision:row.revision,sequence:row.sequence,digest:row.digest});
    }
  }

  async function history(retries=2) {
    assertOpen();
    // A reader with an observed activation must reject a rewound or replaced
    // chain even if the replacement contains documents validly signed earlier.
    let rows=cache.slice(), tail=rows.at(-1);
    if(tail.sequence) {
      const stored=await store.read(revisionKey(tail.sequence));
      if(!stored||hash(canonical(stored))!==tail.revision)fail('protocol_rewind','Previously verified protocol history disappeared or changed');
    } else {
      // A later plugin may package a newer default. The first publisher signs
      // the old baseline in full so peers can still verify its genesis, and
      // decode messages stamped before that first activation.
      const first=await store.read(revisionKey(1));
      const proof=first??await store.read(stageKey(1));
      if(proof?.activation?.baseline!==undefined) {
        const original=baseline(proof.activation.baseline);
        const verified=check(proof,original,[original]);
        rows=first?[original,verified]:[original];
      } else if(first) {
        rows.push(check(first,rows[0],rows));
      }
    }
    for(;;) {
      const row=await store.read(revisionKey(rows.length));
      if(!row)break;
      const next=check(row,rows.at(-1),rows);
      rows.push(next);
    }
    tail=rows.at(-1);
    function advance() {
      const known=readJson(anchor,null);
      if(known?.sequence>tail.sequence&&retries>0)return false;
      if(known&&rows[known.sequence]?.revision!==known.revision)fail('protocol_rewind','Registry history is behind the locally verified activation');
      if(tail.sequence>(known?.sequence??0))writeJsonAtomic(anchor,metadata(tail));
      return true;
    }
    if((tail.sequence||fs.existsSync(anchor))&&!withFileLock(anchor+'.lock',advance))return history(retries-1);
    if(tail.sequence>=cache.length-1)cache=rows;
    return rows;
  }

  async function current(){return supported((await history()).at(-1));}
  async function get(revision) {
    if(typeof revision!=='string'||!hex.test(revision))fail('protocol_revision','Invalid protocol revision');
    const row=(await history()).find(r=>r.revision===revision);
    if(!row)fail('protocol_not_found','Unknown protocol revision');
    return supported(row);
  }
  function publisher(actor,expectedRevision) {
    if(typeof actor!=='string'||!AGENT_RE.test(actor)|| (spec.publishers!==undefined&&(!Array.isArray(spec.publishers)||!spec.publishers.includes(actor))))fail('protocol_forbidden','A configured protocol publisher is required');
    if(typeof expectedRevision!=='string'||!hex.test(expectedRevision))fail('protocol_revision','Supply the expected active revision');
    return signingKey(config);
  }

  // A signed stage freezes the proposed bytes (timestamp, actor, targets and
  // signature). A restart completes those exact bytes after every managed
  // messaging authority has fenced out the previous revision.
  const fences=Object.entries(config.adapters??{}).filter(([name,a])=>(a?.type??name)==='nats')
    .map(([name,a])=>({name,namespace:a.namespace??'agent_bus',cluster:hash(canonical((a.servers??['nats://127.0.0.1:4222']).slice().sort()))}))
    .sort((a,b)=>a.name.localeCompare(b.name));
  const managed=Boolean(beforeActivate||fences.length);
  async function finish(row,rows) {
    const head=rows.at(-1), next=check(row,head,rows);
    supported(next);
    if(canonical(next.fences??[])!==canonical(fences))fail('protocol_staged','Configured authority targets differ from the signed activation');
    if(next.managed) {
      if(!beforeActivate&&!fences.length)fail('protocol_staged','No authority fence is configured for this signed stage');
      const fence=beforeActivate??(await import('./adapters/nats-authority.mjs')).protocolBarrier(config,env);
      await fence({previous:structuredClone(head),next:structuredClone(next),staged:structuredClone(row)});
    }
    const key=revisionKey(next.sequence);
    if(!await store.create(key,row)) {
      const winner=await store.read(key);
      if(!next.managed||!winner||hash(canonical(winner))!==next.revision)fail('protocol_conflict','Another publisher activated the next revision first');
    }
    await history();
    return structuredClone(next);
  }
  async function stage(rows) {
    const row=await store.read(stageKey(rows.length));
    if(row)check(row,rows.at(-1),rows);
    return row;
  }
  async function activate(action,bundle,target,{expectedRevision,actor}={}) {
    const key=publisher(actor,expectedRevision), rows=await history(),head=rows.at(-1);
    if(expectedRevision!==head.revision)fail('protocol_conflict','Protocol changed since the revision you supplied');
    if(action==='rollback'){
      const match=rows.find(r=>r.revision===target);
      if(!match)fail('protocol_not_found','Rollback target is outside verified history');
      bundle=match.bundle;
    }
    const normalized=validateBundle(structuredClone(bundle));
    const a={v:1,namespace,sequence:head.sequence+1,previous:head.revision,action,target,actor,at:callNow(now),
      digest:hash(canonical(normalized)),bundle:normalized,managed,fences};
    if(a.sequence===1)a.baseline=head.bundle;
    let row={activation:a,signature:sign(null,signedBytes(a),key).toString('base64')};
    // Every publisher uses the same immutable staging slot. A writer without
    // managed routes cannot slip past a concurrent writer staging a barrier.
    if(!await store.create(stageKey(a.sequence),row)) {
      row=await stage(rows);
      if(!row||row.activation.action!==action||row.activation.target!==target||row.activation.digest!==a.digest||
          row.activation.actor!==actor||row.activation.managed!==managed) {
        const code=row?.activation.managed?'protocol_staged':'protocol_conflict';
        fail(code,'Another signed change won this revision; inspect the current or staged activation');
      }
    }
    return finish(row,rows);
  }
  async function resume({actor,expectedRevision}={}) {
    publisher(actor,expectedRevision);
    const rows=await history();
    if(rows.at(-1).revision!==expectedRevision)fail('protocol_conflict','Active protocol changed before resume');
    const row=await stage(rows);
    if(!row)fail('protocol_not_found','No signed protocol activation is awaiting completion');
    return finish(row,rows);
  }
  async function stagedProof(){return structuredClone(await stage(await history()));}
  async function staged() {
    const rows=await history(),row=await stage(rows);
    return row?metadata(check(row,rows.at(-1),rows)):null;
  }

  function authentic(row) {
    const r=row?.data;
    return !!(r&&AGENT_RE.test(r.session)&&AGENT_RE.test(r.agent)&&hex.test(r.revision)&&Number.isSafeInteger(r.sequence)&&r.sequence>=0&&
      statuses.has(r.status)&&Number.isFinite(Date.parse(r.at))&&identity?.verifyProtocolReceipt?.(r,row.proof));
  }
  function keep(old,next) {
    if(!authentic(old)||old.data.revision!==next.data.revision)return false;
    // Re-observing loaded/delivered on reconnect should not downgrade a
    // successful application or overwrite a more recent attempt.
    if(old.data.status===next.data.status&&old.data.detail===next.data.detail)return true;
    if(old.data.status==='delivered'&&['pending','loaded','delivered'].includes(next.data.status))return true;
    return old.data.at>next.data.at;
  }
  async function flushReceipts() {
    if(!identity?.address)return;
    const dir=path.join(pending,hash(identity.address));
    let files;
    try {files=fs.readdirSync(dir);} catch(e){if(e.code==='ENOENT')return;throw e;}
    for(const name of files.filter(n=>hex.test(n))) {
      const file=path.join(dir,name), row=readJson(file,null);
      if(!row)continue;
      if(!authentic(row)||row.data.session!==identity.address||hash(canonical(row))!==name)fail('protocol_receipt','Invalid locally queued receipt');
      await store.receipt(receiptKey(row.data),row,keep);
      fs.rmSync(file,{force:true});
    }
  }
  async function receipt({session,agent,revision,status,detail}={}) {
    assertOpen();
    if(!identity?.signProtocolReceipt||session!==identity.address||agent!==identity.agent||!statuses.has(status)||
        (detail!==undefined&&(typeof detail!=='string'||detail.length>256)))fail('protocol_receipt','Invalid session, agent or protocol receipt status');
    let snap;
    try {
      snap=(await history()).find(r=>r.revision===revision);
      if(!snap)fail('protocol_not_found','Unknown protocol revision');
      if(['loaded','delivered'].includes(status))supported(snap);
    }
    catch(err) {
      if(err instanceof BusError && !['protocol_offline','nats_unavailable'].includes(err.code))throw err;
      snap=cache.find(r=>r.revision===revision)??readJson(anchor,null);
      if(snap?.revision!==revision)throw err;
    }
    const data={session,agent,revision,sequence:snap.sequence,status,detail:detail??null,at:callNow(now)};
    const row={data,proof:identity.signProtocolReceipt(data)};
    if(!authentic(row))fail('protocol_receipt','Session did not authenticate its protocol receipt');
    writeJsonAtomic(path.join(pending,hash(session),hash(canonical(row))),row);
    try {await flushReceipts();return {...data,synced:true};}
    catch(err){if(err instanceof BusError && err.code!=='protocol_offline')throw err;return {...data,synced:false};}
  }
  async function receipts() {
    assertOpen();
    if(!identity?.verifyProtocolReceipt)fail('protocol_receipt','A verified session identity is required to inspect receipts');
    await flushReceipts();
    const rows=await history(), out=[];
    for(const key of await store.receiptKeys()){
      const row=await store.read(key);
      if(authentic(row)&&key===receiptKey(row.data)&&rows[row.data.sequence]?.revision===row.data.revision)out.push(row.data);
    }
    return out.sort((a,b)=>b.sequence-a.sequence||a.session.localeCompare(b.session));
  }
  async function watch(onChange,{signal,pollMs=15000,onError=()=>{}}={}) {
    assertOpen();
    if(typeof onChange!=='function'||!Number.isFinite(pollMs)||pollMs<10)fail('bad_config','Invalid protocol watcher');
    let stopped=false,running=false,dirty=false,seen,unsub;
    const pump=async ()=>{
      dirty=true;if(running||stopped)return;
      running=true;
      try {
        while(dirty&&!stopped) {
          dirty=false;
          try {
            const head=await current();
            if(stopped)break;
            if(seen!==head.revision){await onChange(head);seen=head.revision;}
            await flushReceipts();
          }catch(err){if(!stopped)onError(err);}
        }
      }finally{running=false;}
    };
    try{unsub=await store.subscribe(()=>void pump());}catch(err){onError(err);}
    const timer=setInterval(()=>void pump(),pollMs);
    const h={close(){stopped=true;clearInterval(timer);unsub?.();signal?.removeEventListener('abort',h.close);subscriptions.delete(h);}};
    subscriptions.add(h);signal?.addEventListener('abort',h.close,{once:true});
    if(signal?.aborted)h.close();else void pump();
    return h;
  }
  return {current,get,resume,staged,stagedProof,versions:async()=>(await history()).map(metadata).reverse(),
    publish:(bundle,opts)=>activate('publish',bundle,null,opts),rollback:(revision,opts)=>activate('rollback',null,revision,opts),
    watch,receipt,receipts,flushReceipts,async close(){closed=true;for(const h of subscriptions)h.close();await store.close?.();}};
}
