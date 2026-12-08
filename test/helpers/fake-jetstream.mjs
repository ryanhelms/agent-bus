// An in-process stand-in for the parts of JetStream the protocol store uses: a key-value bucket
// with create and update-at-revision, subject subscriptions, and stream info for a subject filter.
// Every connection from one fake server sees the same buckets, as two processes on one broker would.

const matches=(pattern,subject)=>{
  const p=pattern.split('.'),s=subject.split('.');
  for(let i=0;i<p.length;i++) {
    if(p[i]==='>') return s.length>i;
    if(i>=s.length || p[i]!=='*' && p[i]!==s[i]) return false;
  }
  return p.length===s.length;
};

export function fakeJetStream({pageSize=3}={}) {
  const buckets=new Map(), subscriptions=new Set();
  const publish=subject=>{for(const sub of subscriptions) if(matches(sub.subject,subject)) queueMicrotask(()=>sub.callback(null,{subject}));};
  const bucket=(name,create)=>{
    if(!buckets.has(name)) {
      if(!create) throw new Error('stream not found');
      buckets.set(name,{entries:new Map(),revision:0});
    }
    return buckets.get(name);
  };
  async function open() {
    return {
      async kv(name,{create}={}) {
        const b=bucket(name,create);
        const put=(key,bytes)=>{b.entries.set(key,{revision:++b.revision,operation:'PUT',value:new Uint8Array(bytes)});publish('$KV.'+name+'.'+key);};
        return {
          async get(key) {return b.entries.get(key)??null;},
          async create(key,bytes) {
            if(b.entries.has(key)) throw new Error('wrong last sequence');
            put(key,bytes);
          },
          async update(key,bytes,revision) {
            if(b.entries.get(key)?.revision!==revision) throw new Error('wrong last sequence');
            put(key,bytes);
          },
        };
      },
      nc:{
        async request(subject,payload) {
          const name=subject.replace('$JS.API.STREAM.INFO.KV_',''), {subjects_filter:filter,offset=0}=JSON.parse(Buffer.from(payload).toString('utf8'));
          const b=buckets.get(name);
          if(!b) return {json:()=>({error:{code:404}})};
          const all=[...b.entries.keys()].map(k=>'$KV.'+name+'.'+k).filter(s=>matches(filter,s)).sort();
          const subjects=Object.fromEntries(all.slice(offset,offset+pageSize).map(s=>[s,1]));
          return {json:()=>({state:{subjects},total:all.length})};
        },
        subscribe(subject,{callback}) {
          const sub={subject,callback};
          subscriptions.add(sub);
          return {unsubscribe:()=>subscriptions.delete(sub)};
        },
        async flush() {},
      },
      async close() {},
    };
  }
  return {open};
}
