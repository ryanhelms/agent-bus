import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {BusError} from './errors.mjs';
import {ensureDir} from './util.mjs';

const keyOK = /^(?:(?:versions|stages)\.\d{12}|receipts\.[a-f0-9]{64}\.\d{12})$/;
const fileName = (dir,key) => {
  if (!keyOK.test(key)) throw new BusError('protocol_invalid', 'Invalid protocol storage key');
  const [kind,first,second]=key.split('.');
  return kind==='receipts'?path.join(dir,kind,first,second):path.join(dir,kind,first+'.json');
};
const limit = 960 * 1024;
const bytes = doc => {
  const b=Buffer.from(JSON.stringify(doc));
  if (b.length>limit) throw new BusError('protocol_too_large','Signed protocol record exceeds the registry limit');
  return b;
};

function makeDir(dir,mode) {
  try {fs.mkdirSync(dir,{mode});fs.chmodSync(dir,mode);}
  catch(err){if(err.code!=='EEXIST')throw err;}
  if(!fs.lstatSync(dir).isDirectory())throw new BusError('protocol_invalid','Expected a real protocol registry directory');
}

export function initSharedProtocolDirectory(dir) {
  if(!fs.statSync(dir).isDirectory())throw new BusError('protocol_offline','Mount the configured shared registry directory before initialization');
  for(const kind of ['versions','stages','receipts'])makeDir(path.join(dir,kind),0o2750);
}

export function fileProtocolStore(dir, required) {
  function checkDirectory() {
    if (required && !fs.statSync(dir).isDirectory()) throw new BusError('protocol_offline','Shared protocol registry directory is unavailable');
  }
  function readFile(file) {
    let fd;
    try {
      fd=fs.openSync(file,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW??0));
      const st=fs.fstatSync(fd);
      if (!st.isFile() || st.size>limit) throw new BusError('protocol_invalid','Invalid protocol registry file');
      return JSON.parse(fs.readFileSync(fd,'utf8'));
    } catch(err) {if(err.code==='ENOENT')return null;throw err;}
    finally {if(fd!==undefined)fs.closeSync(fd);}
  }
  function latest(dir) {
    let names;
    try {names=fs.readdirSync(dir);} catch(err){if(err.code==='ENOENT')return 0;throw err;}
    return Number(names.filter(n=>/^\d{12}$/.test(n)).sort().at(-1)??0);
  }
  function writeExclusive(dest,value) {
    const parent=path.dirname(dest), tmp=path.join(parent,'.'+randomUUID()+'.tmp');
    try {
      if(!required)ensureDir(parent);
      fs.writeFileSync(tmp,bytes(value),{mode:0o600,flag:'wx'});
      if(required)fs.chmodSync(tmp,0o640);
      try {fs.linkSync(tmp,dest);return true;}
      catch(err){if(err.code==='EEXIST')return false;throw err;}
    } finally {fs.rmSync(tmp,{force:true});}
  }
  return {
    async read(key) {
      checkDirectory();
      const file=fileName(dir,key);
      if(!key.startsWith('receipts.'))return readFile(file);
      const seq=latest(file);
      return seq ? readFile(path.join(file,String(seq).padStart(12,'0'))) : null;
    },
    async create(key, value) {
      checkDirectory();return writeExclusive(fileName(dir,key),value);
    },
    async receipt(key,value,keep) {
      checkDirectory();
      const base=fileName(dir,key);
      if(required) {
        // An operator can pre-assign this session directory to its writer.
        // A cooperative shared group can alternatively permit self-allocation.
        makeDir(path.dirname(base),0o2750);
        makeDir(base,0o2750);
      }else ensureDir(base);
      // Cross-host hard-link CAS does not rely on remote process IDs or clocks.
      for(let i=0;i<32;i++) {
        const n=latest(base);
        const old=n?readFile(path.join(base,String(n).padStart(12,'0'))):null;
        if(old&&keep(old,value))return old;
        if(writeExclusive(path.join(base,String(n+1).padStart(12,'0')),value))return value;
      }
      throw new BusError('protocol_busy','Protocol receipt changed concurrently');
    },
    async receiptKeys() {
      checkDirectory();
      const root=path.join(dir,'receipts'), names=[];
      if(!fs.existsSync(root))return [];
      for(const session of fs.readdirSync(root,{withFileTypes:true})) {
        if(!session.isDirectory()||!/^\w{64}$/.test(session.name))continue;
        for(const seq of fs.readdirSync(path.join(root,session.name),{withFileTypes:true})) {
          const key='receipts.'+session.name+'.'+seq.name;
          if(seq.isDirectory()&&keyOK.test(key))names.push(key);
        }
      }
      return names;
    },
    async subscribe(wake) {
      checkDirectory();
      const versions=path.join(dir,'versions');if(!required)ensureDir(versions);
      const w=fs.watch(versions,{persistent:false},(_event,name)=>{if(!name || /^\d{12}\.json$/.test(String(name)))wake();});
      w.on('error',()=>{w.close();wake();});
      return ()=>w.close();
    }
  };
}

export function natsProtocolStore(cfg,env) {
  const name=cfg.bucket??'AGENT_BUS_PROTOCOL';
  let session;
  const connect=()=> session??=(async ()=>{
    const {openJetStream}=await import('./nats-client.mjs');
    const client=await openJetStream(cfg,{env,name:'agent-bus-protocol'});
    try {return {client,kv:await client.kv(name,{create:cfg.provision===true,history:1})};}
    catch(err){await client.close();throw err;}
  })().catch(err=>{session=null;throw err;});
  async function row(key) {
    const {kv}=await connect(), e=await kv.get(key);
    if (!e || e.operation==='DEL'||e.operation==='PURGE') return {rev:0,value:null};
    if(e.value.length>limit)throw new BusError('protocol_too_large','Registry record exceeds its size limit');
    return {rev:e.revision,value:JSON.parse(Buffer.from(e.value).toString('utf8'))};
  }
  async function cas(key,rev,value) {
    const {kv}=await connect(), b=bytes(value);
    try { if (rev) await kv.update(key,b,rev); else await kv.create(key,b); return true;}
    catch(err){ if ((await row(key)).rev!==rev) return false;throw err; }
  }
  return {
    read:async key=>(await row(key)).value,
    create:(key,value)=>cas(key,0,value),
    async receipt(key,value,keep) {
      for(let i=0;i<20;i++) {
        const old=await row(key);
        if(old.value&&keep(old.value,value))return old.value;
        if(await cas(key,old.rev,value))return value;
      }
      throw new BusError('protocol_busy','Protocol receipt changed concurrently');
    },
    async receiptKeys() {
      const {client}=await connect(), base='$KV.'+name+'.', keys=[];
      for(let offset=0;;) {
        const r=(await client.nc.request('$JS.API.STREAM.INFO.KV_'+name,Buffer.from(JSON.stringify({subjects_filter:base+'receipts.>',offset})),{timeout:cfg.timeout_ms??5000})).json();
        if(r.error)throw new BusError('protocol_offline','Cannot enumerate protocol receipts');
        const chunk=Object.keys(r.state?.subjects??{});
        keys.push(...chunk.map(s=>s.slice(base.length)).filter(k=>keyOK.test(k)&&k.startsWith('receipts.')));
        offset+=chunk.length;
        if(!chunk.length||offset>=(r.total??chunk.length))return keys;
      }
    },
    async subscribe(wake) {
      const {client}=await connect();
      // Payload is only a hint. Readers fetch and verify an immutable signed activation.
      const sub=client.nc.subscribe('$KV.'+name+'.versions.*',{callback:(err)=>{if(!err)wake();}});
      await client.nc.flush();
      return ()=>sub.unsubscribe();
    },
    async close(){await (await session?.catch(()=>null))?.client.close();},
  };
}
