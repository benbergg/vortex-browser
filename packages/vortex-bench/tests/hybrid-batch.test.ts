import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { modeOf, offline, schedule } from '../src/hybrid/run.js';
import { collect, apply, send, summarize, checkRebuild, type Local } from '../src/hybrid/batch.js';
import { candidates } from '../src/hybrid/trial.js';
import { phaseStats } from '../src/hybrid/report.js';
const sdk = vi.hoisted(() => vi.fn());
vi.mock('openai', () => ({ default: class { chat = { completions: { create: sdk } }; } }));
const limits = { model:'fixture', basis:'synthetic', input:100, output:10, unit:100, inPrice:1, outPrice:1, total:288, textBytes:4000, width:200, height:200 };
const files: string[] = [];
const jobs = schedule();
const bytes = Buffer.alloc(24);
bytes.write('89504e470d0a1a0a0000000d49484452','hex'); bytes.writeUInt32BE(200,16); bytes.writeUInt32BE(200,20);
const image = { mimeType:'image/png', base64:bytes.toString('base64') };
function local(snapshot='old'): Local {
  const io = offline();
  const observe = io.observe;
  io.observe = async () => {
    const v = await observe();
    return { ...v, snapshot:candidates(`SnapshotId: ${snapshot}\n- button [ref=@${snapshot}:e7]\n- button [ref=@${snapshot}:e2]`), image:v.size ? image : undefined };
  };
  const score = io.score;
  io.score = async (...args) => ({ ...await score(...args), achieved:false });
  return { io, describe:async () => ({ task:'合成题', layout:'same' }), equalPixels:async () => true,
    post:() => image, blind:async (seed,correct) => ({seed,correct,image,task:'合成题',version:'stub'}) };
}
const canvasA=jobs.find(j=>j.scene==='canvas' && j.group==='A' && !j.seed && j.round===1)!;
it.each(['prefix','role','order'])('Canvas A compact pair: %s', async change=>{
  const a=local(), b=local('fresh'), report=vi.fn();
  const observe=b.io.observe;
  const ids=change==='order'?[2,7]:[7,2];
  b.io.observe=async()=>({...await observe(),snapshot:candidates(`SnapshotId: fresh\n- ${change==='role'?'canvas':'button'} [ref=@fresh:e${ids[0]}]\n- button [ref=@fresh:e${ids[1]}]`)});
  const run=checkRebuild([canvasA],async()=>a,async()=>b,undefined,report);
  if(change==='prefix') {
    await expect(run).resolves.toBe(1);
    expect(report).not.toHaveBeenCalled();
  } else {
    await expect(run).rejects.toThrow('layout changed');
    expect(report).toHaveBeenCalledWith(expect.objectContaining({first:'prompt',row:1,fields:expect.arrayContaining(change==='role'?['role']:['index','numbers'])}));
  }
});
it('reports disjoint candidates without dropping them or exposing coordinates',async()=>{
  const a=local(),b=local('fresh'),report=vi.fn();
  for(const session of [a,b]) {
    session.describe=async()=>({task:'synthetic',layout:JSON.stringify({layout:{root:[18,20,644,322]}})});
    const observe=session.io.observe;
    session.io.observe=async()=>{
      const rows=['- canvas [ref=@s:e1] bbox=[50,52,312,258]'];
      if(session===a) for(let i=2;i<=9;i++) rows.push(`- generic [ref=@s:e${i}] bbox=[2141,335,63,130]`);
      return {...await observe(),snapshot:candidates(['SnapshotId: s',...rows].join('\n'))};
    };
  }
  await expect(checkRebuild([canvasA],async()=>a,async()=>b,undefined,report)).rejects.toThrow('layout changed');
  const diff=report.mock.calls[0][0];
  expect(diff.counts).toEqual([9,1]);
  expect(diff.outsideRoot).toEqual([8,0]);
  expect(JSON.stringify(diff)).not.toContain('2141');
});
it.each(['multi','empty','unknown','size','B','C'])('same stop and calls with diagnosis: %s',async fault=>{
  async function attempt(enabled:boolean) {
    const a=local(),b=local('fresh'),diff=vi.fn(),trace:string[]=[];
    const group=fault==='B'||fault==='C'?fault:'A';
    const observe=b.io.observe;
    if(fault==='multi') {
      a.describe=async()=>({task:'old',layout:JSON.stringify({layout:{viewport:[1,2]},fonts:['private']})});
      b.describe=async()=>({task:'private',layout:JSON.stringify({layout:{viewport:[2,2]},fonts:['changed']})});
    }
    if(fault==='unknown') b.describe=async()=>({task:'合成题',layout:'private'});
    b.io.observe=async()=>{
      const v=await observe();
      if(fault==='empty') v.snapshot=candidates('SnapshotId: fresh');
      if(fault==='size') v.size=[10,20];
      if(fault==='multi') Object.assign(v.snapshot.rows[0],{name:'private',bbox:[1,2,3,4]});
      return v;
    };
    b.equalPixels=async()=>false;
    for(const session of [a,b]) {
      session.close=async()=>{trace.push('close');};
      for(const key of ['observe','bound','reset','act'] as const) vi.spyOn(session.io,key);
    }
    await expect(checkRebuild([{...canvasA,group},canvasA],async()=>a,async()=>b,x=>trace.push(x),enabled?diff:undefined)).rejects.toThrow(group==='A'?'layout changed':'pixels changed');
    expect(b.io.reset).toHaveBeenCalledOnce(); expect(b.io.act).not.toHaveBeenCalled();
    expect(trace.filter(s=>s==='close')).toHaveLength(2);
    if(enabled && group==='A') {
      const d=diff.mock.calls[0][0];
      expect(d.fields).toEqual(expect.arrayContaining(fault==='multi'?['layout','viewport','fonts','task','name','bbox']:[fault==='empty'?'count':fault]));
      expect(JSON.stringify(d)).not.toContain('private');
    } else expect(diff).not.toHaveBeenCalled();
    return [trace,...[a,b].map(s=>(['observe','bound','reset','act'] as const).map(k=>vi.mocked(s.io[k]).mock.calls.length))];
  }
  expect(await attempt(true)).toEqual(await attempt(false));
});
const json = (path:string) => JSON.parse(readFileSync(path,'utf8'));
const save = (path:string,x:unknown) => writeFileSync(path,JSON.stringify(x));
async function setup(total=288) {
  const dir = mkdtempSync(join(tmpdir(),'hybrid-')); files.push(dir);
  const approved = await collect(dir,jobs,{...limits,total},local());
  sdk.mockImplementation(async body => {
    const content = body.messages[0].content;
    const prompt = typeof content==='string' ? content : content[1].text;
    const reply = prompt.includes('yes/no') ? 'yes' : sdk.mock.calls.length > 36 && sdk.mock.calls.length <= 72 ? '{"x":100,"y":100}' : '{"index":7}';
    return {choices:[{message:{content:reply}}]};
  });
  return {dir,approved};
}
afterEach(()=> { for(const dir of files.splice(0)) rmSync(dir,{recursive:true,force:true}); sdk.mockReset(); });
it('never falls back to live', () => {
  for(const args of [['--live','--model','fixture','--limits',JSON.stringify(limits)],['--unknown'],['--send-front','batch']]) expect(()=>modeOf(args)).toThrow();
  expect(phaseStats([20, ...Array.from({length:19},(_,i)=>i+1)])).toEqual({n:20,p95:19});
});
it.each(['approval','text','image','duplicate','missing','batch'])('rejects %s before first send',async fault=>{
  const {dir,approved}=await setup();
  const path=dir+'/front.json', m=json(path);
  if(fault==='text') m.items[0].prompt+='!';
  if(fault==='image') writeFileSync(dir+'/'+m.items.find((q:{file:string})=>q.file).file,'changed');
  if(fault==='duplicate') m.items[1]=m.items[0];
  if(fault==='missing') m.items.pop();
  if(fault==='batch') m.batch='different';
  save(path,m);
  await expect(send(dir,'front',fault==='approval'?'':approved,jobs,'fake')).rejects.toThrow();
  expect(sdk).not.toHaveBeenCalled();
});
it.each(['other batch','image','layout','pixels','number'])('blocks %s before dispatch',async fault=>{
  const {dir,approved}=await setup();
  // The first A sample has no pixels to compare. Refuse it so B is the first actionable item.
  if(fault==='pixels') sdk.mockResolvedValueOnce({choices:[{message:{content:'{"abstain":true}'}}]});
  await send(dir,'front',approved,jobs,'fake');
  const l=local('fresh'), act=vi.spyOn(l.io,'act'), open=vi.fn(async()=>l);
  if(fault==='other batch') {
    const other=await setup(); await send(other.dir,'front',other.approved,jobs,'fake');
    save(dir+'/choices.json',json(other.dir+'/choices.json'));
  }
  if(fault==='image') writeFileSync(dir+'/'+json(dir+'/front.json').items[1].file,'changed');
  if(fault==='layout') l.describe=async()=>({task:'合成题',layout:'moved'});
  if(fault==='number') {const observe=l.io.observe;l.io.observe=async()=>({...await observe(),snapshot:candidates('SnapshotId: new\n- button [ref=@new:e1]')});}
  const pixels=vi.spyOn(l,'equalPixels');
  if(fault==='pixels') pixels.mockResolvedValue(false);
  await expect(apply(dir,jobs,open)).rejects.toThrow();
  if(fault==='image'||fault==='other batch') expect(open).not.toHaveBeenCalled();
  if(fault==='pixels') expect(pixels).toHaveBeenCalledOnce();
  expect(act).not.toHaveBeenCalled();
});
it('reports only the rebuild step and completed cleanup on sample failure',async()=>{
  const a=local(), second=vi.fn(), trace=vi.fn();
  a.close=vi.fn(async()=>{});
  a.io.observe=async()=>{throw new Error('private payload');};
  await expect(checkRebuild(jobs,async()=>a,second,trace)).rejects.toThrow('private payload');
  expect(trace.mock.calls.flat()).toEqual(['sample open','sample 1 reset','sample 1 observe','sample closed']);
  expect(a.close).toHaveBeenCalledOnce(); expect(second).not.toHaveBeenCalled();
});
it('rechecks all three scenes on new snapshots without actions',async()=>{
  const second=local('new'); const act=vi.spyOn(second.io,'act');
  await checkRebuild(jobs,async()=>local(),async()=>second); expect(act).not.toHaveBeenCalled();
});
it('binds fresh refs and joins shuffled main and blind images independently',async()=>{
  const {dir,approved}=await setup(); await send(dir,'front',approved,jobs,'fake');
  const l=local('new'), act=vi.spyOn(l.io,'act');
  const back=await apply(dir,jobs,async()=>l);
  expect(act.mock.calls[0][0]).toEqual({ref:'@new:e7'});
  expect(act).toHaveBeenCalledTimes(96);
  await send(dir,'back',back,jobs,'fake');
  expect(sdk).toHaveBeenCalledTimes(144);
  expect(typeof sdk.mock.calls[0][0].messages[0].content).toBe('string');
  for(const [body] of sdk.mock.calls) expect(JSON.stringify(body)).not.toMatch(/@old|@new|stub|blind-|truth|batchId/);
  const path=dir+'/judgments.json', results=json(path); results.reverse(); save(path,results);
  const report=summarize(dir,jobs);
  expect(report.pairs).toBe(36); expect(report.blind.filter(x=>x.correct)).toHaveLength(6);
  expect(report.blind.filter(x=>!x.correct)).toHaveLength(6);
  expect(report.scenes[1].groups[1].falsePass).toBe(12);
  for(const change of [{version:'wrong'},{digest:'wrong'},{id:results[1].id}]) {
    save(path,[{...results[0],...change},...results.slice(1)]);
    expect(()=>summarize(dir,jobs)).toThrow();
  }
},15000);
function child(code:string,dir:string) {
  return spawnSync(process.execPath,['--import','tsx','--input-type=module','-e',`import {apply,send} from './src/hybrid/batch.ts';import {schedule,offline} from './src/hybrid/run.ts';const dir=process.argv[1],jobs=schedule();${code}`,dir],{encoding:'utf8',env:{PATH:process.env.PATH}});
}
it('a crash inside the first act blocks every following action after restart',async()=>{
  const {dir,approved}=await setup();await send(dir,'front',approved,jobs,'fake');
  const r=child(`const io=offline();io.observe=async()=>({snapshot:(await import('./src/hybrid/trial.ts')).candidates('SnapshotId: old\\n- button [ref=@old:e7]\\n- button [ref=@old:e2]'),viewport:[100,100],binding:'synthetic'});io.act=async()=>process.exit(42);await apply(dir,jobs,async()=>({io,describe:async()=>({task:'合成题',layout:'same'})}));`,dir);
  expect(r.status,r.stderr).toBe(42);
  const retry=child(`try{await apply(dir,jobs,async()=>process.exit(43))}catch(e){console.log(e.message)}`,dir);
  expect(retry.stdout).toContain('stopped'); expect(retry.status).toBe(0);
  expect(summarize(dir,jobs)).toMatchObject({incomplete:true,pairs:0,planned:108,unsettled:['control-0-1-A']});
},10000);
it('retains unknown spend across processes without a second dispatch',async()=>{
  const {dir,approved}=await setup();sdk.mockRejectedValueOnce(Error('unknown'));
  await expect(send(dir,'front',approved,jobs,'fake')).rejects.toThrow();
  const r=child(`import {restoreBudget} from './src/hybrid/batch.ts';console.log(restoreBudget(dir).entries[0].reserve);`,dir);
  expect(r.stdout.trim(),r.stderr).toBe('2');
  expect(summarize(dir,jobs)).toMatchObject({incomplete:true,reserved:2,pairs:0});
  await expect(send(dir,'front',approved,jobs,'fake')).rejects.toThrow();expect(sdk).toHaveBeenCalledTimes(1);
});
it('does not apply a changed response or rebind a modified original',async()=>{
  const {dir,approved}=await setup();await send(dir,'front',approved,jobs,'fake');
  const open=vi.fn(async()=>local());
  const choices=json(dir+'/choices.json');
  save(dir+'/choices.json',[{...choices[0],choice:{index:2}},...choices.slice(1)]);
  await expect(apply(dir,jobs,open)).rejects.toThrow();
  save(dir+'/choices.json',choices);
  const originals=json(dir+'/originals.json'); originals[0].layout='moved';save(dir+'/originals.json',originals);
  await expect(apply(dir,jobs,open)).rejects.toThrow();
  expect(open).not.toHaveBeenCalled();
});
it('deducts the first batch before the second',async()=>{
  const {dir,approved}=await setup(216);await send(dir,'front',approved,jobs,'fake');
  const back=await apply(dir,jobs,async()=>local());
  await expect(send(dir,'back',back,jobs,'fake')).rejects.toThrow('budget'); expect(sdk).toHaveBeenCalledTimes(108);
  expect(summarize(dir,jobs)).toMatchObject({incomplete:true,reserved:216,pairs:24});
});
