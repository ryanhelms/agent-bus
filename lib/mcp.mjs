import {activeResource,protocolSubscription} from './protocol-resource.mjs';
import { protocolTools } from './protocol-command.mjs';
import { identityTools, identityEnvironment, mcpHostEnvironment } from './identity-command.mjs';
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
  ...identityTools,
  ...protocolTools,
  tool('status','Show the active Agent Bus identity, routes, queue and workspace configuration.',{},[],()=>['status']),
  tool('inbox','Read authorized messages for the configured agent. An answer to a message you sent is closed once read; set peek to leave it open.',{thread:string,room:string,all:boolean,limit:integer,peek:boolean},[],
    a=>['inbox',...flag('thread',a.thread),...flag('room',a.room),...flag('all',a.all),...flag('limit',a.limit),...flag('peek',a.peek)]),
  tool('reply','Answer one message by its ID: same sender, thread and subject, marker ANSWER unless you give one. The original is marked handled unless keep is set.',{id:string,body:string,marker:string,needs:{type:'string',enum:['none','ack','answer']},keep:boolean,submission_id:string},['id','body'],
    a=>['reply',...flag('marker',a.marker),...flag('needs',a.needs),...flag('keep',a.keep),...flag('submission-id',a.submission_id),'--',a.id,a.body]),
  tool('send','Send through the configured routes. To answer a message, prefer reply. A submission ID is optional: give one, and reuse it, to make a retry of the same message safe.',{to:string,marker:string,subject:string,body:string,fields:{type:'object'},submission_id:string,thread:string,room:string,needs:{type:'string',enum:['none','ack','answer']},reply_to:string,record:boolean},['to','marker','subject'],
    a=>['send',...flag('fields',a.fields&&JSON.stringify(a.fields)),...flag('submission-id',a.submission_id),...flag('thread',a.thread),...flag('room',a.room),...flag('needs',a.needs),...flag('reply-to',a.reply_to),...flag('record',a.record),'--',a.to,a.marker,a.subject,a.body??'']),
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
    if (!p || p.type==='object' && (value===null || Array.isArray(value)) || (p.type==='integer'?(!Number.isSafeInteger(value)||value<1):typeof value!==p.type) || p.pattern && !new RegExp(p.pattern).test(value) || p.enum&&!p.enum.includes(value)) throw Error('invalid argument '+key);
  }
}
async function execute(command,env=process.env) {
  const args=Array.isArray(command)?command:command.args;
  const stdin=Array.isArray(command)?undefined:command.stdin;
  const child=spawn(process.execPath,[CLI,'--json',...args],{env,stdio:[stdin===undefined?'ignore':'pipe','pipe','pipe'],windowsHide:true});
  if(stdin!==undefined) {
    child.stdin.on('error',err=>{if(err.code!=='EPIPE')child.kill();});
    child.stdin.end(stdin);
  }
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

export async function rpc(request,invoke=execute,subscription,env=process.env) {
  const {method,id,params={}}=request??{};
  if (id===undefined) return null;
  const ok=result=>({jsonrpc:'2.0',id,result});
  const error=(code,message)=>({jsonrpc:'2.0',id,error:{code,message}});
  if (request.jsonrpc!=='2.0') return error(-32600,'Invalid JSON-RPC request');
  if (method==='initialize') {
    const versions=['2025-11-25','2025-06-18','2025-03-26','2024-11-05'];
    return ok({protocolVersion:versions.includes(params.protocolVersion)?params.protocolVersion:versions[0],capabilities:{tools:{},resources:{subscribe:true}},serverInfo:{name:'agent-bus',version:PLUGIN_VERSION}});
  }
  if (method==='ping') return ok({});
  if (method==='resources/list') return ok({resources:[activeResource]});
  if (method==='resources/templates/list') return ok({resourceTemplates:[]});
  if (['resources/read','resources/subscribe','resources/unsubscribe'].includes(method)) {
    if(params.uri!==activeResource.uri) return error(-32002,'Unknown Agent Bus resource');
    try {
      if(method==='resources/read') {
        const value=await invoke(['protocol','show'],identityEnvironment(params._meta,env));
        if(value.isError) return error(-32603,value.content[0].text);
        return ok({contents:[{uri:activeResource.uri,mimeType:activeResource.mimeType,text:value.content[0].text}]});
      }
      if(!subscription) return error(-32603,'Subscription requires a live MCP connection.');
      if(method==='resources/subscribe') await subscription.subscribe(identityEnvironment(params._meta,env));
      else subscription.close();
      return ok({});
    } catch(e) { return error(-32603,e.message); }
  }
  if (method==='tools/list') return ok({tools:busTools.map(({command,...desc})=>desc)});
  if (method!=='tools/call') return error(-32601,'Unknown MCP method');
  const descriptor=busTools.find(t=>t.name===params.name);
  if (!descriptor) return error(-32602,'Unknown tool');
  try {input(descriptor.inputSchema,params.arguments??{});} catch(e) {return error(-32602,e.message);}
  try {return ok(await invoke(descriptor.command(params.arguments??{}),identityEnvironment(params._meta,env)));}
  catch(e) {return ok({content:[{type:'text',text:e.message}],isError:true});}
}

export async function serveMcp(stream=process.stdin,output=process.stdout) {
  stream.setEncoding('utf8');
  const write=msg=>output.write(JSON.stringify(msg)+'\n');
  const subscription=protocolSubscription(CLI,()=>write({jsonrpc:'2.0',method:'notifications/resources/updated',params:{uri:activeResource.uri}}));
  let buffer='',env=process.env;
  try { for await(const chunk of stream) {
    buffer+=chunk;
    for (;;) {
      const n=buffer.indexOf('\n');
      if (n<0) break;
      if(n>1024*1024) throw Error('MCP frame is too large');
      const line=buffer.slice(0,n).trim();buffer=buffer.slice(n+1);
      if (!line) continue;
      let msg;
      try {msg=JSON.parse(line);} catch {output.write(JSON.stringify({jsonrpc:'2.0',id:null,error:{code:-32700,message:'Invalid JSON'}})+'\n');continue;}
      if(msg?.method==='initialize')env=mcpHostEnvironment(msg.params?.clientInfo);
      const reply=await rpc(msg,execute,subscription,env);
      if(reply) output.write(JSON.stringify(reply)+'\n');
    }
    if(buffer.length>1024*1024) throw Error('MCP frame is too large');
  }} finally {subscription.close();}
}
