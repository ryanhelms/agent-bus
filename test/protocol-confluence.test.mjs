import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {compileConfluencePage,parseConfluenceUrl,INSTRUCTION_LIMIT} from '../lib/protocol-confluence.mjs';
import {validateBundle} from '../lib/protocol-bundle.mjs';

const plugin=path.resolve(import.meta.dirname,'..');
const cli=path.join(plugin,'scripts','agent-bus');
const url='https://wiki.example.test/wiki/spaces/BP/pages/32538625/Coordination+protocol+reusable';
const rulesBlock='{"fields":{"reason":{"type":"string"}},"rules":{"PROGRESS":{"required":["fields.reason"]},"HANDOFF":{"required":["body"],"needs":"ack"}}}';
const page=['**Purpose.** Agents coordinate.','','## 1. Roles','','Workers never merge.','','## Agent Bus rules','','```json',rulesBlock,'```','','## 2. Gates','','Evidence before closing.'].join('\n');
const compile=(extra={})=>compileConfluencePage({url,pageVersion:4,title:'Coordination protocol (reusable)',markdown:page,...extra});
const refuses=(fn,code,pattern)=>assert.throws(fn,e=>e.code===code && pattern.test(e.message));

test('page addresses give the page ID; unsafe or ambiguous ones are refused',()=>{
  assert.equal(parseConfluenceUrl(url).page_id,'32538625');
  assert.equal(parseConfluenceUrl('https://wiki.example.test/wiki/pages/viewpage.action?pageId=77').page_id,'77');
  assert.equal(parseConfluenceUrl('https://wiki.example.test/wiki/x/AYDwAQ',32538625).page_id,'32538625');
  refuses(()=>parseConfluenceUrl('https://wiki.example.test/wiki/x/AYDwAQ'),'usage',/short Confluence link/);
  refuses(()=>parseConfluenceUrl('http://wiki.example.test/wiki/spaces/BP/pages/1/X'),'usage',/https/);
  const withLogin=new URL('https://wiki.example.test/wiki/spaces/BP/pages/1/X');
  Object.assign(withLogin,{username:'someone',['pass'+'word']:'placeholder'});
  refuses(()=>parseConfluenceUrl(withLogin.href),'usage',/credentials/);
  refuses(()=>parseConfluenceUrl('not a url'),'usage',/not a valid URL/);
  refuses(()=>parseConfluenceUrl(undefined),'usage',/--url/);
  refuses(()=>compile({pageId:'999'}),'usage',/does not match/);
});

test('a rules block becomes enforceable rules and leaves the prose as instructions',()=>{
  const result=compile();
  assert.deepEqual(result.bundle.source,{page_id:'32538625',page_version:4,title:'Coordination protocol (reusable)'});
  assert.equal(result.bundle.id,'coordination-protocol-reusable');
  assert.equal(result.bundle.allow_other_markers,true);
  assert.deepEqual(result.bundle.rules.HANDOFF,{required:['body'],needs:'ack'});
  assert.deepEqual(result.bundle.fields,{reason:{type:'string'}});
  assert.equal(result.rule_count,2);
  assert.equal(result.has_rules_block,true);
  assert.ok(!result.bundle.instructions.includes('```'));
  assert.ok(!result.bundle.instructions.includes('Agent Bus rules'));
  assert.match(result.bundle.instructions,/Workers never merge\.\n\n## 2\. Gates/);
  assert.deepEqual(validateBundle(result.bundle),result.bundle);
  assert.equal(compile().digest,result.digest,'the same page gives the same digest');
});

test('a page without a rules block carries prose only',()=>{
  const result=compile({markdown:'Only prose.\r\n\r\n\r\n\r\nMore prose.'});
  assert.equal(result.has_rules_block,false);
  assert.deepEqual(result.bundle.rules,{});
  assert.equal(result.bundle.instructions,'Only prose.\n\nMore prose.');
});

test('the info string agent-bus-protocol marks a block under any heading, and a fence inside another does not count',()=>{
  const marked='Intro\n\n## Anything\n\n```agent-bus-protocol\n{"rules":{"BLOCKED":{"required":["body"]}}}\n```\n';
  assert.deepEqual(compile({markdown:marked}).bundle.rules,{BLOCKED:{required:['body']}});
  const quoted='## Agent Bus rules\n\n~~~text\n```json\n{"rules":{}}\n```\n~~~\n';
  assert.equal(compile({markdown:quoted}).has_rules_block,false);
});

test('bad rules blocks are refused with the reason',()=>{
  const wrap=body=>'## Agent Bus rules\n\n```json\n'+body+'\n```\n';
  refuses(()=>compile({markdown:wrap('{nope')}),'invalid_protocol',/not valid JSON/);
  refuses(()=>compile({markdown:wrap('[]')}),'invalid_protocol',/JSON object/);
  refuses(()=>compile({markdown:wrap('{"instructions":"override"}')}),'invalid_protocol',/may only set .*Found instructions/);
  refuses(()=>compile({markdown:wrap('{"source":{}}')}),'invalid_protocol',/Found source/);
  refuses(()=>compile({markdown:wrap('{}')+'\n'+wrap('{}')}),'invalid_protocol',/more than one/);
  refuses(()=>compile({markdown:wrap('{"rules":{"INVITE":{}}}')}),'invalid_protocol',/reserved marker/);
  refuses(()=>compile({markdown:wrap('{"capabilities":["telepathy"]}')}),'unsupported_protocol',/lacks telepathy/);
});

test('page metadata and size are checked',()=>{
  refuses(()=>compile({pageVersion:0}),'usage',/--page-version/);
  refuses(()=>compile({pageVersion:undefined}),'usage',/--page-version/);
  refuses(()=>compile({title:'  '}),'usage',/--title/);
  refuses(()=>compile({markdown:'x'.repeat(INSTRUCTION_LIMIT+1)}),'invalid_protocol',/limit is 98304/);
  assert.equal(compile({bundleId:'team.rules'}).bundle.id,'team.rules');
});

function run(args,input) {
  const r=spawnSync(process.execPath,[cli,'--json',...args],{env:{PATH:process.env.PATH,HOME:fs.mkdtempSync(path.join(os.tmpdir(),'bus-confluence-')),AGENT_BUS_AGENT:'tester',AGENT_BUS_PLUGIN_ROOT:plugin,AGENT_BUS_NO_PROJECT_CONFIG:'1'},
    input,encoding:'utf8',timeout:15000});
  assert.ifError(r.error);
  return {code:r.status,out:r.stdout.trim(),err:r.stderr.trim()};
}

test('protocol compile writes a bundle that protocol validate accepts, and will not overwrite it',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'bus-confluence-cli-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file=path.join(dir,'bundle.json');
  const args=['protocol','compile','--url',url,'--page-version','4','--title','Coordination protocol (reusable)','--in','-','--out',file];
  const made=run(args,page);
  assert.equal(made.code,0,made.err);
  const summary=JSON.parse(made.out);
  assert.equal(summary.valid,true);assert.equal(summary.out,file);assert.equal(summary.bundle,undefined);
  const checked=run(['protocol','validate','--in',file]);
  assert.equal(checked.code,0,checked.err);
  assert.equal(JSON.parse(checked.out).digest,summary.digest);
  assert.equal(JSON.parse(fs.readFileSync(file,'utf8')).source.page_version,4);
  const again=run(args,page);
  assert.notEqual(again.code,0,'an existing file is not overwritten');
  const stdout=run(args.slice(0,-2),page);
  assert.equal(stdout.code,0,stdout.err);
  assert.equal(JSON.parse(stdout.out).bundle.rules.HANDOFF.needs,'ack');
});

test('protocol compile through MCP returns the bundle and publishes nothing',t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'bus-confluence-mcp-'));t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const call=(name,args)=>{
    const body=JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})+'\n';
    const r=spawnSync(process.execPath,[cli,'mcp'],{env:{PATH:process.env.PATH,HOME:home,AGENT_BUS_AGENT:'tester',AGENT_BUS_PLUGIN_ROOT:plugin,AGENT_BUS_NO_PROJECT_CONFIG:'1'},input:body,encoding:'utf8',timeout:15000});
    assert.ifError(r.error);assert.equal(r.status,0,r.stderr);
    return JSON.parse(r.stdout).result;
  };
  const listed=spawnSync(process.execPath,[cli,'mcp'],{env:{PATH:process.env.PATH,HOME:home,AGENT_BUS_AGENT:'tester',AGENT_BUS_PLUGIN_ROOT:plugin},
    input:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list'})+'\n',encoding:'utf8',timeout:15000});
  assert.ok(JSON.parse(listed.stdout).result.tools.some(x=>x.name==='protocol_compile'));
  const result=call('protocol_compile',{url,page_version:4,title:'Coordination protocol (reusable)',markdown:page});
  assert.ok(!result.isError,JSON.stringify(result));
  const value=JSON.parse(result.content[0].text);
  assert.equal(value.valid,true);
  assert.equal(value.bundle.source.page_id,'32538625');
  const bad=call('protocol_compile',{url:'http://example.com/pages/1/x',page_version:4,title:'T',markdown:'x'});
  assert.equal(bad.isError,true);
});
