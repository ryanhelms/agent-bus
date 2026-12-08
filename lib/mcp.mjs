import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const PLUGIN_VERSION=JSON.parse(fs.readFileSync(new URL('../package.json',import.meta.url),'utf8')).version;
const CLI=fileURLToPath(new URL('../scripts/agent-bus',import.meta.url));
const string={type:'string'}, boolean={type:'boolean'}, integer={type:'integer',minimum:1};
const flag=(name,value)=>value===undefined||value===false?[]:value===true?['--'+name]:['--'+name,String(value)];
function tool(name,description,properties,required,command) {
  return {name,description,inputSchema:{type:'object',additionalProperties:false,properties,required},command};
}
const room=(action)=>a=>['room','--',action,a.room];
export const busTools=[
  tool('status','Show the active Agent Bus identity, routes, queue and workspace configuration.',{},[],()=>['status']),
  tool('inbox','Read authorized messages for the configured agent.',{thread:string,room:string,all:boolean,limit:integer},[],
    a=>['inbox',...flag('thread',a.thread),...flag('room',a.room),...flag('all',a.all),...flag('limit',a.limit)]),
  tool('send','Send through the configured routes. Reuse a submission ID to retry the same message.',{to:string,marker:string,subject:string,body:string,submission_id:string,thread:string,room:string,needs:{type:'string',enum:['none','ack','answer']},reply_to:string,record:boolean},['to','marker','subject','submission_id'],
    a=>['send',...flag('submission-id',a.submission_id),...flag('thread',a.thread),...flag('room',a.room),...flag('needs',a.needs),...flag('reply-to',a.reply_to),...flag('record',a.record),'--',a.to,a.marker,a.subject,a.body??'']),
  tool('ack','Acknowledge a single message by ID.',{id:string,no_reply:boolean},['id'],a=>['ack',...flag('no-reply',a.no_reply),'--',a.id]),
  tool('requests','List outstanding replies to requests from this identity.',{},[],()=>['requests']),
  tool('room_list','List tracked rooms.',{},[],()=>['room','list']),
  tool('room_create','Create or reconcile a room.',{room:string,purpose:string,subject:string,private:boolean},['room'],a=>['room',...flag('purpose',a.purpose),...flag('subject',a.subject),...flag('private',a.private),...flag('public',a.private===false),'--','create',a.room]),
  tool('room_invite','Invite an agent to a room.',{room:string,agent:string},['room','agent'],a=>['room','--','invite',a.room,a.agent]),
  tool('room_join','Join a room as the configured identity.',{room:string},['room'],room('join')),
  tool('room_members','Show membership by adapter.',{room:string},['room'],room('members')),
  tool('room_leave','Leave a room.',{room:string},['room'],room('leave')),
  tool('room_archive','Archive a room as its owner or administrator.',{room:string},['room'],room('archive')),
];
function input(spec,args) {
  if (!args || typeof args!=='object' || Array.isArray(args)) throw Error('arguments must be an object');
  for(const k of spec.required) if (!Object.hasOwn(args,k)) throw Error('missing '+k);
  for(const [key,value] of Object.entries(args)) {
    const p=Object.hasOwn(spec.properties,key)?spec.properties[key]:null;
    if (!p || (p.type==='integer'?(!Number.isSafeInteger(value)||value<1):typeof value!==p.type) || p.enum&&!p.enum.includes(value)) throw Error('invalid argument '+key);
  }
}
async function execute(args) {
  const child=spawn(process.execPath,[CLI,'--json',...args],{stdio:['ignore','pipe','pipe'],windowsHide:true});
  let stdout='',stderr='',size=0,aborted=false;
  const collect=(kind,data)=>{
    size+=data.length;
    if (size>16*1024*1024){aborted=true;child.kill();return;}
    if(kind==='out') stdout+=data; else stderr+=data;
  };
  child.stdout.setEncoding('utf8');child.stderr.setEncoding('utf8');
  child.stdout.on('data',d=>collect('out',d));child.stderr.on('data',d=>collect('err',d));
  const timer=setTimeout(()=>{aborted=true;child.kill();},120000);
  try {
    const code=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',resolve);});
    if(aborted) throw Error('Agent Bus CLI exceeded its execution or output limit');
    let value;
    try {value=JSON.parse(stdout);} catch {value={error:stderr.trim()||'CLI returned no result',exit_code:code};}
    const content=[{type:'text',text:JSON.stringify(value)}];
    if (code===4 && stderr.trim()) content.push({type:'text',text:stderr.trim()});
    return {content,isError:code!==0};
  } finally {clearTimeout(timer);}
}

export async function rpc(request,invoke=execute) {
  const {method,id,params={}}=request??{};
  if (id===undefined) return null;
  const ok=result=>({jsonrpc:'2.0',id,result});
  const error=(code,message)=>({jsonrpc:'2.0',id,error:{code,message}});
  if (request.jsonrpc!=='2.0') return error(-32600,'Invalid JSON-RPC request');
  if (method==='initialize') {
    const versions=['2025-11-25','2025-06-18','2025-03-26','2024-11-05'];
    return ok({protocolVersion:versions.includes(params.protocolVersion)?params.protocolVersion:versions[0],capabilities:{tools:{}},serverInfo:{name:'agent-bus',version:PLUGIN_VERSION}});
  }
  if (method==='ping') return ok({});
  if (method==='tools/list') return ok({tools:busTools.map(({command,...desc})=>desc)});
  if (method!=='tools/call') return error(-32601,'Unknown MCP method');
  const descriptor=busTools.find(t=>t.name===params.name);
  if (!descriptor) return error(-32602,'Unknown tool');
  try {input(descriptor.inputSchema,params.arguments??{});} catch(e) {return error(-32602,e.message);}
  try {return ok(await invoke(descriptor.command(params.arguments??{})));}
  catch(e) {return ok({content:[{type:'text',text:e.message}],isError:true});}
}

export async function serveMcp(stream=process.stdin,output=process.stdout) {
  stream.setEncoding('utf8');
  let buffer='';
  for await(const chunk of stream) {
    buffer+=chunk;
    for (;;) {
      const n=buffer.indexOf('\n');
      if (n<0) break;
      if(n>1024*1024) throw Error('MCP frame is too large');
      const line=buffer.slice(0,n).trim();buffer=buffer.slice(n+1);
      if (!line) continue;
      let msg;
      try {msg=JSON.parse(line);} catch {output.write(JSON.stringify({jsonrpc:'2.0',id:null,error:{code:-32700,message:'Invalid JSON'}})+'\n');continue;}
      const reply=await rpc(msg);
      if(reply) output.write(JSON.stringify(reply)+'\n');
    }
    if(buffer.length>1024*1024) throw Error('MCP frame is too large');
  }
}
