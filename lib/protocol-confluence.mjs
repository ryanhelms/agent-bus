import {BusError} from './errors.mjs';
import {validateBundle,checkCapabilities,protocolCapabilities} from './protocol-bundle.mjs';
import {canonical,hash} from './protocol-keys.mjs';
import {ProtocolSource} from './protocol-source.mjs';

// Builds a protocol bundle from a Confluence page that a session has already read.
// Nothing here fetches a page or holds a credential: the caller supplies the page's
// URL, version, title and markdown body.

export const INSTRUCTION_LIMIT=96*1024;
const RULE_KEYS=['id','allow_other_markers','capabilities','fields','rules'];
const HEADING=/^ {0,3}(#{1,6})[ \t]+(.*?)[ \t]*#*[ \t]*$/;
const FENCE=/^ {0,3}(`{3,}|~{3,})[ \t]*([^`]*)$/;
const RULES_HEADING=/^agent[ -]?bus[ -]?(protocol[ -]?)?rules$/i;
const RULES_INFO='agent-bus-protocol';
const invalid=message=>{throw new BusError('invalid_protocol',message);};
const usage=message=>{throw new BusError('usage',message);};

export function parseConfluenceUrl(value,fallbackId) {
  if(typeof value!=='string' || !value.trim()) usage('Supply the Confluence page address with --url.');
  let url;
  try {url=new URL(value.trim());} catch {usage('The Confluence address is not a valid URL.');}
  if(url.protocol!=='https:') usage('Use an https Confluence address.');
  if(url.username || url.password) usage('Remove the credentials from the Confluence address.');
  const path=url.pathname.match(/\/pages\/(\d{1,24})(?:\/|$)/);
  const query=url.searchParams.get('pageId');
  const id=path?.[1]??(query!==null && /^\d{1,24}$/.test(query)?query:undefined);
  if(!id && fallbackId!==undefined) {
    if(!/^\d{1,24}$/.test(String(fallbackId))) usage('--page-id must be the numeric Confluence page ID.');
    return {page_id:String(fallbackId),host:url.host};
  }
  if(!id) {
    if(/\/wiki\/x\//.test(url.pathname)) usage('A short Confluence link carries no page ID. Pass the numeric page ID with --page-id.');
    usage('The Confluence address has no page ID. Use a /pages/<id>/ address or pass --page-id.');
  }
  return {page_id:id,host:url.host};
}

function scan(lines) {
  const blocks=[];
  let heading='',headingLine=-1,open=null;
  lines.forEach((line,index)=>{
    if(open) {
      const close=line.match(FENCE);
      if(close && close[1][0]===open.mark[0] && close[1].length>=open.mark.length && !close[2].trim()) {
        open.end=index;blocks.push(open);open=null;
      }
      return;
    }
    const fence=line.match(FENCE);
    if(fence) {open={start:index,mark:fence[1],info:fence[2].trim(),heading,headingLine:headingLine};return;}
    const h=line.match(HEADING);
    if(h) {heading=h[2].trim();headingLine=index;}
  });
  return blocks;
}

function extractRules(lines) {
  const candidates=scan(lines).filter(b=>b.info.split(/\s+/)[0]===RULES_INFO || RULES_HEADING.test(b.heading) && /^(json)?$/i.test(b.info.split(/\s+/)[0]));
  if(candidates.length>1) invalid('The page has more than one Agent Bus rules block. Keep one.');
  const block=candidates[0];
  if(!block) return {rules:{},lines};
  const body=lines.slice(block.start+1,block.end).join('\n');
  let parsed;
  try {parsed=JSON.parse(body);} catch {invalid('The Agent Bus rules block is not valid JSON.');}
  if(parsed===null || typeof parsed!=='object' || Array.isArray(parsed)) invalid('The Agent Bus rules block must be a JSON object.');
  for(const key of Object.keys(parsed)) if(!RULE_KEYS.includes(key)) invalid('The Agent Bus rules block may only set '+RULE_KEYS.join(', ')+'. Found '+key+'.');
  let from=block.start;
  const before=lines.slice(block.headingLine+1,block.start);
  if(block.headingLine>=0 && RULES_HEADING.test(block.heading) && before.every(l=>!l.trim())) from=block.headingLine;
  return {rules:parsed,lines:[...lines.slice(0,from),...lines.slice(block.end+1)]};
}

function slug(text) {
  return text.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+$/g,'').slice(0,60).replace(/-+$/g,'');
}

export function compileConfluencePage({url,pageId,pageVersion,title,markdown,bundleId}) {
  const parsed=parseConfluenceUrl(url,pageId);
  if(pageId!==undefined && String(pageId)!==parsed.page_id) usage('--page-id '+pageId+' does not match the page ID '+parsed.page_id+' in the address.');
  const version=Number(pageVersion);
  if(pageVersion===undefined || !Number.isSafeInteger(version) || version<1) usage('Supply the page version number with --page-version.');
  if(typeof title!=='string' || !title.trim()) usage('Supply the page title with --title.');
  if(typeof markdown!=='string') usage('Supply the page body as markdown.');
  const text=markdown.replace(/^﻿/,'').replace(/\r\n?/g,'\n');
  const extracted=extractRules(text.split('\n'));
  const instructions=extracted.lines.join('\n').replace(/\n{3,}/g,'\n\n').trim();
  const size=Buffer.byteLength(instructions);
  if(size>INSTRUCTION_LIMIT) invalid('The page text is '+size+' bytes after the rules block is removed. The limit is '+INSTRUCTION_LIMIT+'. Shorten the page or move detail to a linked page.');
  const rules=extracted.rules;
  const id=bundleId??rules.id??(slug(title)||'confluence-'+parsed.page_id);
  const bundle=validateBundle({
    schema:1,id,title:title.trim(),instructions,
    capabilities:rules.capabilities??protocolCapabilities,
    allow_other_markers:rules.allow_other_markers??true,
    fields:rules.fields??{},rules:rules.rules??{},
    source:{page_id:parsed.page_id,page_version:version,title:title.trim()},
  });
  checkCapabilities(bundle);
  return {
    bundle,digest:hash(canonical(bundle)),has_rules_block:Object.keys(extracted.rules).length>0,
    rule_count:Object.keys(bundle.rules).length,instructions_bytes:size,
  };
}

/** The Confluence implementation of the source contract (protocol-source.mjs). */
export class ConfluenceProtocolSource extends ProtocolSource {
  get type() {return 'confluence';}
  compile({address,id,version,title,content,bundleId}) {
    return compileConfluencePage({url:address,pageId:id,pageVersion:version,title,markdown:content,bundleId});
  }
}
