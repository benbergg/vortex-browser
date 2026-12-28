import { createHash, randomInt, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { JudgeImage } from '../runner/judge-llm.js';
import { decision, type connect } from './browser.js';
import { HybridError, trial, type IO, type Job, type Row, type View } from './engine.js';
import { liveModel } from './live.js';
import { Budget, conclusions, phaseStats, summary, type Blind, type Limits, type Stage } from './report.js';
import { choose, type Choice } from './trial.js';

export type Local = Pick<Awaited<ReturnType<typeof connect>>, 'io'|'describe'|'equalPixels'|'post'|'blind'> & { close?():Promise<void> };
type Open = () => Promise<Local>;
type Phase = 'front'|'back';
type Item = { id:string; stage:Stage; prompt:string; file?:string; digest:string; version?:string };
type Manifest = { batch:string; originals?:string; phase:Phase; limits:Limits; temperature:0; items:Item[]; created:number };
type Original = { layout:string; task:string; refs:number[]; size:View['size']; ms:number; mcp:number };
type Answer = Pick<Item,'id'|'digest'|'version'> & {batch:string; approval:string; ms:number; bytes:number; choice?:Choice; verdict?:Row['verdict']};
type Link = Pick<Item,'id'|'digest'|'version'> & ({main:string}|{seed:number;correct:boolean;bytes:number;mcp:number;ms:number});
type Ledger = { batch:string; choices?:string; limits:Limits; front:string; back?:string; entries:Budget['entries']; waits:number[] };
const hash = (data:string|Buffer) => createHash('sha256').update(data).digest('hex');
const digest = (x:unknown) => hash(JSON.stringify(x));
function requireMatch(ok:unknown, message='batch mismatch'): asserts ok { if (!ok) throw new HybridError(message); }
function read<T>(dir:string,file:string):T { return JSON.parse(readFileSync(join(dir,file+'.json'),'utf8')); }
function write(dir:string,file:string,value:unknown,flag='wx') {
  writeFileSync(join(dir,file+'.json'),JSON.stringify(value,null,2),{flag});
}
function key(j:Job) { return [j.scene,j.seed,j.round,j.group].join('-'); }
function available(dir:string) {
  const pending=existsSync(join(dir,'pending.json')) && !existsSync(join(dir,'applied.json'));
  requireMatch(!existsSync(join(dir,'stopped.json')) && !pending, 'batch stopped');
}
function stop(dir:string) { write(dir,'stopped',true,'w'); }
function selection(task:string,v:View) {
  return `${task}。只返回单个 JSON：控件或追加槽用 {"index":编号}，画布只可用整图左上原点像素 {"x":横坐标,"y":纵坐标}，无法确定用 {"abstain":true}。${JSON.stringify({rows:v.snapshot.rows,imageSize:v.size})}`;
}
function item(dir:string,id:string,stage:Stage,prompt:string,image?:JudgeImage,version?:string):Item {
  const file=image ? id+'.png' : undefined;
  const bytes=image && Buffer.from(image.base64,'base64');
  if(file && bytes) writeFileSync(join(dir,file),bytes,{flag:'wx'});
  return {id,stage,prompt,file,version,digest:digest([prompt,bytes?hash(bytes):null])};
}
function seal(dir:string,phase:Phase,limits:Limits,items:Item[]) {
  const m:Manifest={batch:basename(dir),phase,limits,temperature:0,items,created:Date.now()};
  if(phase==='front') m.originals=digest(read(dir,'originals'));
  write(dir,phase,m);
  return digest(m);
}
// Validate all reviewed bytes before the first side effect. Never reopen a checked image to send it.
function verified(dir:string,phase:Phase,approval:string,jobs:Job[]) {
  const m=read<Manifest>(dir,phase);
  requireMatch(m.batch===basename(dir) && m.phase===phase && m.temperature===0 && digest(m)===approval,'review required');
  const front=phase==='front';
  if(front) requireMatch(m.originals===digest(read(dir,'originals')));
  requireMatch(new Set(m.items.map(i=>i.id)).size===m.items.length);
  requireMatch(front ? m.items.length===jobs.length : m.items.filter(i=>i.stage==='blind').length===12 && m.items.length<=36);
  const images=m.items.map((q,i)=>{
    requireMatch(front ? q.stage==='select' && q.id===key(jobs[i]) : ['after','blind'].includes(q.stage) && !!q.version);
    requireMatch((!front || jobs[i].group!=='A') ? q.file===q.id+'.png' : q.file===undefined);
    const bytes=q.file && readFileSync(join(dir,q.file));
    requireMatch(q.digest===digest([q.prompt,bytes?hash(bytes):null]));
    return bytes ? {mimeType:'image/png',base64:bytes.toString('base64')} : undefined;
  });
  return {m,images};
}
export async function collect(dir:string,jobs:Job[],limits:Limits,l:Local) {
  new Budget(limits);
  const items:Item[]=[], originals:Original[]=[];
  for(const job of jobs) {
    const count=l.io.counts().mcp;
    await l.io.reset(job);
    const start=performance.now(), v=await l.io.observe();
    const description=await l.describe();
    requireMatch((job.group==='A')===!v.image && await l.io.bound(v));
    items.push(item(dir,key(job),'select',selection(description.task,v),v.image));
    originals.push({...description,refs:[...v.snapshot.refs.keys()],size:v.size,ms:performance.now()-start,mcp:l.io.counts().mcp-count});
  }
  write(dir,'originals',originals);
  return seal(dir,'front',limits,items);
}
export function restoreBudget(dir:string) {
  const log=read<Ledger>(dir,'ledger');
  const m=read<Manifest>(dir,'front');
  requireMatch(log.batch===basename(dir) && log.front===digest(m) && digest(log.limits)===digest(m.limits));
  const b=new Budget(log.limits);
  b.restore(log.entries);
  return b;
}
function completed(dir:string,phase:Phase,m:Manifest) {
  const rows=read<Answer[]>(dir,phase==='front'?'choices':'judgments');
  const map=new Map(rows.map(r=>[r.id,r]));
  const approval=digest(m);
  if(phase==='front') requireMatch(read<Ledger>(dir,'ledger').choices===digest(rows));
  requireMatch(rows.length===m.items.length && map.size===rows.length);
  return m.items.map(q=>{
    const r=map.get(q.id);
    requireMatch(r && r.batch===m.batch && r.approval===approval && r.digest===q.digest && r.version===q.version);
    requireMatch(phase==='front' ? r.choice!==undefined : ['yes','no','unknown'].includes(r.verdict!));
    return r;
  });
}
export async function send(dir:string,phase:Phase,approval:string,jobs:Job[],apiKey?:string) {
  available(dir);
  const {m,images}=verified(dir,phase,approval,jobs);
  const front=phase==='front';
  const originals=front?read<Original[]>(dir,'originals'):[];
  const b=front?new Budget(m.limits):restoreBudget(dir);
  const log:Ledger=front ? {batch:m.batch,limits:m.limits,front:approval,entries:[],waits:[]} : read(dir,'ledger');
  if(!front) {
    requireMatch(read<string>(dir,'applied')===approval && !log.back && digest(log.limits)===digest(m.limits) && b.entries.length===jobs.length && b.entries.every(e=>e.stage==='select'));
    log.back=approval;
  } else requireMatch(originals.length===jobs.length);
  log.waits.push(Date.now()-m.created);
  log.entries=b.entries;
  write(dir,phase+'-started',approval);
  const persist=()=>write(dir,'ledger',log,'w');
  const model=liveModel(b,apiKey,persist);
  const answers:Answer[]=[];
  try {
    for(const [i,q] of m.items.entries()) {
      const start=performance.now();
      const raw=await model.ask(q.stage,q.prompt,images[i]);
      const result=front ? {choice:choose(raw,jobs[i].scene,new Map(originals[i].refs.map(n=>[n,''])),originals[i].size)} : {verdict:decision(raw)};
      answers.push({batch:m.batch,approval,id:q.id,digest:q.digest,version:q.version,ms:performance.now()-start,
        bytes:Buffer.byteLength(q.prompt)+Buffer.byteLength(images[i]?.base64??'','base64'),...result});
      write(dir,front?'choices':'judgments',answers,'w');
      if(front && answers.length===m.items.length) log.choices=digest(answers);
      persist();
    }
  } catch(e) { stop(dir); throw e; }
}
export type Difference = {first:string; fields:string[]; counts:number[]; row?:number; font?:number; outsideRoot?:(number|null)[]};
function parsedLayout(text:string) {
  try { return JSON.parse(text); }
  catch(error) { if(error instanceof SyntaxError) return null; throw error; }
}
// Report only fully disjoint boxes. An absent box is not evidence of containment.
function outsideRoot(rows:View['snapshot']['rows'], root:unknown):number|null {
  if(!Array.isArray(root) || root.length!==4 || !root.every(Number.isFinite)) return null;
  const [left,top,width,height]=root;
  let count=0;
  for(const {bbox} of rows) {
    if(!bbox) return null;
    const [x,y,w,h]=bbox;
    if(x+w<=left || y+h<=top || x>=left+width || y>=top+height) count++;
  }
  return count;
}
type Diagnose = (difference:Difference)=>void;
function explain(before:View, after:View, original:Original, fresh:{task:string;layout:string}, prompt:string):Difference {
  const a=before.snapshot.rows, b=after.snapshot.rows;
  const fields=new Set<string>();
  const changed=(x:unknown,y:unknown)=>JSON.stringify(x)!==JSON.stringify(y);
  let row:number|undefined, font:number|undefined;
  const x=parsedLayout(original.layout), y=parsedLayout(fresh.layout);
  if(original.layout!==fresh.layout) {
    fields.add('layout');
    if(x && y) {
      if(x?.fixtureVersion!==y?.fixtureVersion) fields.add('fixtureVersion');
      for(const key of ['viewport','dpr','scale','scroll','root','rect','changes','tabVisible','url'])
        if(changed(x?.layout?.[key],y?.layout?.[key])) fields.add(key);
      if(Array.isArray(x?.fonts) && Array.isArray(y?.fonts) && changed(x.fonts,y.fonts)) {
        fields.add('fonts');
        for(let i=0;i<Math.max(x.fonts.length,y.fonts.length);i++) if(x.fonts[i]!==y.fonts[i]) {font=i+1;break;}
      }
    }
    if(fields.size===1) fields.add('unknown');
  }
  if(original.task!==fresh.task) fields.add('task');
  if(selection(fresh.task,after)!==prompt) fields.add('prompt');
  if(a.length!==b.length) fields.add('count');
  for(let i=0;i<Math.max(a.length,b.length);i++) {
    if(!a[i] || !b[i]) {row??=i+1;break;}
    for(const key of ['index','role','name','bbox'] as const) if(changed(a[i][key],b[i][key])) {
      row??=i+1; fields.add(key);
    }
  }
  if(changed(original.size??null,after.size??null)) fields.add('size');
  if(changed(original.refs,[...after.snapshot.refs.keys()])) fields.add('numbers');
  return {first:[...fields][0]??'unknown',fields:[...fields],counts:[a.length,b.length],row,font,
    outsideRoot:[outsideRoot(a,x?.layout?.root),outsideRoot(b,y?.layout?.root)]};
}
async function compare(l:Local,v:View,original:Original,q:Item,image?:JudgeImage, diagnostic?:{before:View;report:Diagnose}) {
  const {task,layout}=await l.describe();
  const same=layout===original.layout && task===original.task && selection(task,v)===q.prompt &&
    digest(v.size??null)===digest(original.size??null) && digest([...v.snapshot.refs.keys()])===digest(original.refs);
  if(!same && diagnostic) diagnostic.report(explain(diagnostic.before,v,original,{task,layout},q.prompt));
  requireMatch(same,'layout changed');
  requireMatch(image ? v.image && await l.equalPixels(image,v.image) : !v.image,'pixels changed');
}
export async function checkRebuild(jobs:Job[],first:Open,second:Open,trace?:(step:string)=>void,report?:Diagnose) {
  const sample=jobs.filter(j=>j.seed===0 && j.round===1);
  trace?.('sample open');
  const a=await first(), saved=[];
  try {
    for(const [i,j] of sample.entries()) {
      const step=`sample ${i+1}`;
      trace?.(`${step} reset`);
      await a.io.reset(j);
      trace?.(`${step} observe`);
      const v=await a.io.observe();
      trace?.(`${step} describe`);
      const d=await a.describe();
      trace?.(`${step} bound`);
      requireMatch(await a.io.bound(v));
      saved.push({j,v,d});
    }
  } finally {
    if(a.close) { await a.close(); trace?.('sample closed'); }
  }
  trace?.('rebuild open');
  const b=await second();
  try {
    for(const [i,{j,v,d}] of saved.entries()) {
      const step=`rebuild ${i+1}`;
      trace?.(`${step} reset`);
      await b.io.reset(j);
      trace?.(`${step} observe`);
      const fresh=await b.io.observe();
      trace?.(`${step} compare`);
      await compare(b,fresh,{...d,refs:[...v.snapshot.refs.keys()],size:v.size,ms:0,mcp:0},
        {id:key(j),stage:'select',prompt:selection(d.task,v),digest:''},v.image,report?{before:v,report}:undefined);
      trace?.(`${step} bound`);
      requireMatch(await b.io.bound(fresh));
    }
  } finally {
    if(b.close) { await b.close(); trace?.('rebuild closed'); }
  }
  return sample.length;
}
export async function apply(dir:string,jobs:Job[],open:Open) {
  available(dir);
  const log=read<Ledger>(dir,'ledger');
  const {m,images}=verified(dir,'front',log.front,jobs);
  requireMatch(log.batch===m.batch && log.entries.length===jobs.length && log.entries.every(e=>e.stage==='select'));
  const answers=completed(dir,'front',m), originals=read<Original[]>(dir,'originals');
  requireMatch(originals.length===jobs.length);
  // Exclusive batch claim also covers a process exit before any per-row error could be saved.
  write(dir,'pending',m.batch);
  const items:Item[]=[],links:Link[]=[],rows:Row[]=[];
  function post(stage:'after'|'blind',task:string,image:JudgeImage,version:string) {
    const id=randomUUID();
    const q=item(dir,id,stage,`${task}。图中该格是否已选中？仅回答 yes/no/unknown。`,image,version);
    items.push(q);return {id,digest:q.digest,version};
  }
  try {
    const l=await open();
    try {
      for(const [i,j] of jobs.entries()) {
        const answer=answers[i], original=originals[i];
        const start=performance.now(); let rebuilt=start;
        const io:IO={...l.io,
          async select(v) {
            await compare(l,v,original,m.items[i],images[i]);
            return JSON.stringify(answer.choice);
          },
          async bound(v) {
            const ok=await l.io.bound(v); rebuilt=performance.now(); return ok;
          },
          async act(action) {
            write(dir,'action-'+answer.id,{batch:m.batch,id:answer.id});
            const result=await l.io.act(action);
            write(dir,'settled-'+answer.id,{error:result});
            return result;
          },
        };
        const r=await trial(j,io);
        r.phases={collect:original.ms,select:answer.ms,rebuild:rebuilt-start,score:r.scoreMs};
        if(r.sent) r.phases.action=Math.max(0,performance.now()-rebuilt-r.scoreMs);
        r.recheckBytes=r.before;r.sentBytes=answer.bytes;r.model=1;r.mcp+=original.mcp;
        rows.push(r);write(dir,'rows',rows,'w');
        requireMatch(!r.stop && !r.missing && r.truth,'batch stopped');
        if(j.scene==='canvas' && r.sent && !r.error) {
          const image=l.post();requireMatch(image,'missing frozen image');
          links.push({...post('after',original.task,image,r.truth.version),main:answer.id});
        }
      }
      const order=Array.from({length:12},(_,i)=>i);
      while(order.length) {
        const [n]=order.splice(randomInt(order.length),1);
        const start=performance.now(), before=l.io.counts().mcp;
        const x=await l.blind(n%6,n<6);
        requireMatch(x.correct===(n<6),'blind fixture mismatch');
        links.push({...post('blind',x.task,x.image,x.version),seed:x.seed,correct:x.correct,
          bytes:Buffer.byteLength(x.image.base64,'base64'),mcp:l.io.counts().mcp-before,ms:performance.now()-start});
      }
    } finally { await l.close?.(); }
    write(dir,'links',links);
    const approval=seal(dir,'back',m.limits,items);
    write(dir,'applied',approval);
    return approval;
  } catch(e) {stop(dir);throw e;}
}
export function summarize(dir:string,jobs:Job[]) {
  const log=read<Ledger>(dir,'ledger'), b=restoreBudget(dir);
  const unsettled=jobs.map(key).filter(id=>existsSync(join(dir,`action-${id}.json`)) && !existsSync(join(dir,`settled-${id}.json`)));
  const incomplete=existsSync(join(dir,'stopped.json')) || !log.back || !existsSync(join(dir,'judgments.json'));
  const total={reserved:b.entries.reduce((s,e)=>s+e.reserve,0),requests:b.entries,billed:null,reviewWaitMs:log.waits,unsettled};
  if(incomplete) {
    const partial=existsSync(join(dir,'rows.json'))?read<Row[]>(dir,'rows'):[];
    for(const r of partial) {
      if(r.scene==='canvas' && r.sent && !r.error) r.missing ??= 'pending judgment';
    }
    const report={...summary(partial),...total,incomplete:true,blind:[] as Blind[],paths:[],reason:unsettled.length?'action outcome unknown':'incomplete batch'};
    write(dir,'summary',report,'w');
    return report;
  }
  requireMatch(log.back && !unsettled.length && read<string>(dir,'applied')===log.back);
  const {m}=verified(dir,'back',log.back,jobs);
  const results=completed(dir,'back',m);
  const links=read<Link[]>(dir,'links');
  const rows=read<Row[]>(dir,'rows');
  requireMatch(rows.length===jobs.length && rows.every((r,i)=>key(r)===key(jobs[i])) && links.length===results.length);
  const blind:Blind[]=[];
  for(const a of results) {
    const link=links.find(x=>x.id===a.id);
    requireMatch(link && link.digest===a.digest && link.version===a.version);
    if('main' in link) {
      const r=rows.find(r=>key(r)===link.main);
      requireMatch(r?.truth && r.truth.version===link.version && r.model===1);
      r.verdict=a.verdict!; r.model++;r.sentBytes!+=a.bytes;r.phases!.judge=a.ms;
    } else blind.push({seed:link.seed,correct:link.correct,bytes:link.bytes,verdict:a.verdict!});
  }
  const report={...summary(rows),blind,paths:conclusions(rows,blind),...total,incomplete:false,
    blindMcp:links.reduce((s,l)=>s+('main' in l?0:l.mcp),0),
    blindCapture:phaseStats(links.flatMap(l=>'main' in l?[]:[l.ms])),
    blindFalsePassRate:blind.filter(x=>!x.correct && x.verdict==='yes').length/6,
    blindJudgment:phaseStats(results.filter(a=>m.items.find(q=>q.id===a.id)?.stage==='blind').map(a=>a.ms)),
    sentBytes:results.reduce((s,r)=>s+r.bytes,0)+read<Answer[]>(dir,'choices').reduce((s,r)=>s+r.bytes,0)};
  write(dir,'scored',rows,'w');write(dir,'summary',report,'w');return report;
}
