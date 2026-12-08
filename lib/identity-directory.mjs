// A directory entry is read and updated by revision. File commits use a hard
// link for compare-and-swap, including between hosts on a shared POSIX mount.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { BusError } from './errors.mjs';
import { ensureDir } from './util.mjs';

const conflict = () => new BusError('directory_busy', 'The identity directory changed concurrently. Retry the operation.');
const unavailable = () => new BusError('directory_offline', 'The configured identity directory is unavailable.');
const revisions = /^\d{16}\.json$/;
const limit = 1024 * 1024;
function encoded(value) {
  const bytes = Buffer.from(JSON.stringify(value));
  if (bytes.length > limit) throw new BusError('directory_full', 'The identity directory record exceeds its size limit.');
  return bytes;
}

function fileDirectory(base, local) {
  if (local) ensureDir(base);
  if (!fs.statSync(base).isDirectory()) throw unavailable();
  const file = (key, rev) => path.join(base, key, String(rev).padStart(16, '0') + '.json');
  return {
    async read(key) {
      for (let i=0;i<8;i++) {
        let names;
        try { names=fs.readdirSync(path.join(base,key)); }
        catch(err){ if(err.code==='ENOENT') return {rev:0,value:null}; throw err; }
        const last=names.filter(n=>revisions.test(n)).sort().at(-1);
        if(!last) return {rev:0,value:null};
        const rev=Number(last.slice(0,-5));
        try {
          const name=file(key,rev);
          const st=fs.lstatSync(name);
          if(!st.isFile()||st.size>limit) throw new BusError('directory_invalid','Invalid identity directory record.');
          return {rev,value:JSON.parse(fs.readFileSync(name,'utf8'))};
        } catch(err){if(err.code!=='ENOENT') throw err;}
      }
      throw conflict();
    },
    async cas(key, rev, value) {
      ensureDir(path.join(base,key));
      const tmp=path.join(base,key,'.'+randomUUID()+'.tmp');
      try {
        fs.writeFileSync(tmp,encoded(value),{flag:'wx',mode:0o600});
        try {fs.linkSync(tmp,file(key,rev+1));}
        catch(err){if(err.code==='EEXIST')return false;throw err;}
        // A paused writer can finish after its old revision was compacted.
        // The newest two commits fence it. Such an old link never becomes
        // the current value, and its caller must reread before retrying.
        const newest=await this.read(key);
        if(newest.rev>rev+1){
          if(newest.rev>rev+2)fs.rmSync(file(key,rev+1),{force:true});
          return false;
        }
        if(rev>=2)fs.rmSync(file(key,rev-1),{force:true});
        return true;
      } finally {fs.rmSync(tmp,{force:true});}
    }
  };
}

async function natsDirectory(cfg, env) {
  const {openJetStream}=await import('./nats-client.mjs');
  const conn=await openJetStream(cfg,{env,name:'agent-bus-identity'});
  try {
    const kv=await conn.kv(cfg.bucket??'AGENT_BUS_IDENTITIES',{create:cfg.provision===true});
    return {
      async read(key){
        const e=await kv.get(key);
        return e && e.operation!=='DEL' && e.operation!=='PURGE'
          ? {rev:e.revision,value:JSON.parse(Buffer.from(e.value).toString())}
          : {rev:0,value:null};
      },
      async cas(key,rev,value){
        try {if(rev)await kv.update(key,encoded(value),rev);else await kv.create(key,encoded(value)); return true;}
        catch(err){
          // Only an observed winning revision turns a failed write into a
          // retry. A permission or transport error must surface.
          const current=await this.read(key);
          if(current.rev!==rev)return false;
          throw err;
        }
      },
      close:()=>conn.close(),
    };
  } catch(err){await conn.close();throw err;}
}

export function identityDirectory(config,env=process.env) {
  const cfg=config.identity?.directory;
  if(cfg && !(typeof cfg==='string' && path.isAbsolute(cfg)) && !(cfg.type==='nats' && (cfg.bucket==null||/^[A-Za-z0-9_-]{1,64}$/.test(cfg.bucket)))) {
    throw new BusError('bad_config','identity.directory must be an absolute shared directory or a NATS bucket configuration.');
  }
  async function using(operation) {
    let db;
    try {
      db=cfg?.type==='nats'?await natsDirectory(cfg,env):fileDirectory(cfg??path.join(config.root,'identity','directory'),!cfg);
      return await operation(db);
    } catch(err){
      if(err instanceof BusError)throw err;
      throw unavailable();
    } finally {await db?.close?.();}
  }
  return {
    read:key=>using(async db=>(await db.read(key)).value),
    change:(key,update)=>using(async db=>{
      for(let n=0;n<32;n++){
        const {rev,value}=await db.read(key);
        const next=update(value);
        if(next===undefined)return value;
        if(await db.cas(key,rev,next))return next;
      }
      throw conflict();
    }),
  };
}
