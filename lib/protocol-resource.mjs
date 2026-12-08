import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';

export const activeResource={uri:'agent-bus://protocol/active',name:'Active Agent Bus protocol',mimeType:'application/json'};

// The stream carries revision identifiers. Reading the resource through the CLI
// delivers the verified instructions and records the receipt for that endpoint.
export function protocolSubscription(cli,notify) {
  let current;
  function close() {
    if(!current) return;
    const {child}=current;
    current=undefined;
    child.kill();
  }
  async function subscribe(env) {
    if(current) return current.ready;
    const child=spawn(process.execPath,[cli,'--json','protocol','watch','--notify'],{env,stdio:['ignore','pipe','ignore','ipc'],windowsHide:true});
    let resolve,reject,previous;
    const ready=new Promise((yes,no)=>{resolve=yes;reject=no;});
    const slot={child,ready};
    current=slot;
    const finish=()=>{
      if(current===slot) current=undefined;
      if(!previous) reject(Error('The active protocol could not be verified for this subscription.'));
    };
    const lines=createInterface({input:child.stdout});
    lines.on('line',line=>{
      if(current!==slot) return;
      let update;
      try {update=JSON.parse(line);} catch {return;}
      if(typeof update.revision!=='string' || !/^[0-9a-f]{64}$/.test(update.revision) || !Number.isSafeInteger(update.sequence)) return;
      if(previous && previous!==update.revision) notify();
      previous=update.revision;
      resolve();
    });
    child.once('error',finish);
    child.once('close',()=>{lines.close();finish();});
    const timer=setTimeout(()=>{if(current===slot)close();},10000);
    try {await ready;} finally {clearTimeout(timer);}
  }
  return {subscribe,close};
}
