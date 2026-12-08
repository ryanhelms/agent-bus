import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { NatsAdapter } from '../../lib/adapters/nats.mjs';
import { serveNatsAuthority } from '../../lib/adapters/nats-authority.mjs';
import { agentToken } from '../../lib/adapters/nats-subjects.mjs';
import { authorityGrants, messagingGrants } from '../../lib/nats-grants.mjs';

export const binary = process.env.AGENT_BUS_NATS_SERVER;
export const actorNames = ['agent-a','agent-b','agent-c','agent-d'];
const password = () => randomBytes(24).toString('hex');

export async function freePort() {
  const server=net.createServer();
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const {port}=server.address();
  await new Promise(resolve=>server.close(resolve));
  return port;
}

/** `strictAuthority` runs the authority under the restricted login from lib/nats-grants.mjs, with its streams created in advance by an `ops` login. */
export async function natsFixture({strictAuthority=false}={}) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'agent-bus-js-'));
  const port=await freePort();
  const namespace='testbus';
  const users = new Map(['ops','authority',...actorNames].map(id=>[id,password()]));
  const userRules = [...users].map(([id,pass])=>{
    if (id==='ops') return {user:id, password: pass};
    if (id==='authority') return strictAuthority ? {user:id, password: pass, permissions: authorityGrants({namespace})} : {user:id, password: pass};
    return {user:id, password: pass, permissions: messagingGrants({namespace,agent:id})};
  });
  const file=path.join(root,'broker.conf');
  fs.writeFileSync(file,JSON.stringify({host:'127.0.0.1',port,jetstream:{store_dir:path.join(root,'data')},authorization:{users:userRules}}),{mode:0o600});
  let proc, exited, control, served;
  const replicas = [];
  const configs={servers:['nats://127.0.0.1:'+port],namespace,user_env:'BUS_TEST_USER',password_env:'BUS_TEST_PASS',poll_ms:50,rpc_timeout_ms:3500,max_size:2048};
  const envFor=id=>({BUS_TEST_USER:id,BUS_TEST_PASS:users.get(id)});
  const managed=new Set();
  const make=id=>{
    const ad=new NatsAdapter({agent:id,config:configs,env:envFor(id)});
    managed.add(ad);
    return ad;
  };
  async function startBroker() {
    proc=spawn(binary,['-c',file],{stdio:['ignore','ignore','pipe']});
    exited=once(proc,'exit');
    await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(Error('test broker did not report ready')),6000);
      const inspect=chunk=>{if (chunk.toString().includes('Server is ready')) {clearTimeout(timer);proc.stderr.off('data',inspect);resolve();}};
      proc.stderr.on('data',inspect);
      proc.once('exit',()=>{clearTimeout(timer);reject(Error('test broker stopped'));});
      proc.once('error',err=>{clearTimeout(timer);reject(err);});
    });
  }
  async function stopBroker() {
    if (proc) {proc.kill('SIGTERM');await exited;proc=undefined;}
  }
  async function startReplica(busConfig,protocol,login='authority') {
    const controller=new AbortController();
    let ready;
    const started=new Promise(resolve=>{ready=resolve;});
    const running=serveNatsAuthority({config:{...configs,provision:login==='ops'||!strictAuthority,admins:['agent-d'],...(login==='authority'&&strictAuthority&&{inbox_prefix:'_INBOX.authority'})},busConfig,protocol,env:envFor(login),signal:controller.signal,onReady:ready});
    await Promise.race([started,running.then(()=>{throw Error('authority stopped before startup');})]);
    return {controller,running};
  }
  async function startAuthority(busConfig,protocol) {
    if (strictAuthority) {const setup=await startReplica(busConfig,protocol,'ops');setup.controller.abort();await setup.running;}
    const primary=await startReplica(busConfig,protocol);
    control=primary.controller;
    served=primary.running;
  }
  async function addReplica(busConfig,protocol) {replicas.push(await startReplica(busConfig,protocol));}
  async function stopAuthority() {
    for (const replica of replicas.splice(0)) {replica.controller.abort();await replica.running;}
    if (control) {control.abort();try {await served;} finally {control=undefined;}}
  }
  const cleanup=async()=>{
    try { await Promise.all([...managed].map(ad=>ad.close())); }
    finally {try {await stopAuthority();} finally {await stopBroker();fs.rmSync(root,{recursive:true,force:true});}}
  };
  try { await startBroker();await startAuthority(); }
  catch(e) { await cleanup().catch(()=>{});throw e; }
  return {adapters:{a:make(actorNames[0]),b:make(actorNames[1]),c:make(actorNames[2])},
    make,reopen:ad=>make(ad.agent),drop:async ad=>{const {nc}=await ad.connect();await nc.reconnect();await delay(30);},
    stopAuthority,startAuthority,addReplica,stopBroker,startBroker,cleanup,configs,envFor,root};
}

/** A plain JetStream broker on a free loopback port with a throwaway store, for tests that need no authority. */
export async function startJetStreamServer({users}={}) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'agent-bus-js-plain-'));
  const port=await freePort();
  const file=path.join(root,'broker.conf');
  const conf={host:'127.0.0.1',port,jetstream:{store_dir:path.join(root,'data')}};
  if(users) conf.authorization={users};
  fs.writeFileSync(file,JSON.stringify(conf),{mode:0o600});
  const proc=spawn(binary,['-c',file],{stdio:['ignore','ignore','pipe']});
  const exited=once(proc,'exit');
  await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(Error('test broker did not report ready')),6000);
    const inspect=chunk=>{if(chunk.toString().includes('Server is ready')){clearTimeout(timer);proc.stderr.off('data',inspect);resolve();}};
    proc.stderr.on('data',inspect);
    proc.once('exit',()=>{clearTimeout(timer);reject(Error('test broker stopped'));});
    proc.once('error',err=>{clearTimeout(timer);reject(err);});
  });
  return {
    servers:['nats://127.0.0.1:'+port],
    async stop() {proc.kill('SIGTERM');await exited;fs.rmSync(root,{recursive:true,force:true});},
  };
}

/** Start nats-server on a ready-made config file with extra environment variables (for `$VAR` passwords). */
export async function startBrokerOnConfig(file,env={}) {
  const proc=spawn(binary,['-c',file],{stdio:['ignore','ignore','pipe'],env:{...process.env,...env}});
  const exited=once(proc,'exit');
  let log='';
  await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(Error('test broker did not report ready: '+log)),6000);
    proc.stderr.on('data',chunk=>{log+=chunk;if (chunk.toString().includes('Server is ready')) {clearTimeout(timer);resolve();}});
    proc.once('exit',()=>{clearTimeout(timer);reject(Error('test broker stopped: '+log));});
    proc.once('error',err=>{clearTimeout(timer);reject(err);});
  });
  return {async stop() {proc.kill('SIGTERM');await exited;}};
}
