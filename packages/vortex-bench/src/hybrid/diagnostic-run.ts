import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { accessSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { realpathSync, rmSync } from 'node:fs';
import { createServer } from 'vite';
import { connect, currentChrome, StartupAbort } from './browser.js';
import { HybridError } from './engine.js';
import { checkRebuild } from './batch.js';
import { schedule } from './run.js';

const loader = 'service-worker-loader.js', stamp = 'build-stamp.txt';
type Original = {loader: Buffer; stamp: Buffer};
type Diagnostic = Original & {asset: string; bytes: Buffer};
function check(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new HybridError(reason);
}
function inventory(dir: string) {
  return readdirSync(dir, {recursive:true, withFileTypes:true}).filter(f=>f.isFile())
    .map(f=>join(f.parentPath,f.name).slice(dir.length+1)).sort();
}
function snapshot(dir: string) {
  return new Map(inventory(dir).map(file=>[file,readFileSync(join(dir,file))]));
}
function verify(dir: string, files: Map<string,Buffer>) {
  check(inventory(dir).length===files.size && [...files].every(([file,bytes])=>
    readFileSync(join(dir,file)).equals(bytes)), 'original inventory changed');
}

export async function withDiagnostic(dist:string, work:string, original:Original, diagnostic:Diagnostic,
  verifyRuntime:(expected:string)=>Promise<void>, experiment:()=>Promise<void>) {
  const before = snapshot(dist);
  const asset = join(dist,diagnostic.asset);
  check(!existsSync(asset) && before.get(loader)?.equals(original.loader) && before.get(stamp)?.equals(original.stamp), 'preflight conflict');
  const old = original.stamp.toString().trim();
  check(old && old!==diagnostic.stamp.toString().trim(), 'invalid stamp');
  await verifyRuntime(old);
  const backup=join(work,'original');
  mkdirSync(backup);
  for (const name of [loader,stamp]) copyFileSync(join(dist,name),join(backup,name));
  writeFileSync(join(work,'restore.txt'),[
    `Target: ${dist}. Check for concurrent changes first.`,
    `Restore original/${loader} and original/${stamp} byte for byte; do not replace the manifest.`,
    `Remove only this run's asset ${diagnostic.asset} after restoring the loader.`,
    `Verify the runtime stamp ${old} and original inventory.`, ...before.keys(),
  ].join('\n'));
  const owned: [string,Buffer][]=[];
  function replace(name:string, expected:Buffer, bytes:Buffer) {
    const temp=join(work,`swap-${name}`);
    writeFileSync(temp,bytes,{flag:'wx'});
    check(readFileSync(join(dist,name)).equals(expected),'concurrent modification');
    renameSync(temp,join(dist,name));
  }
  verify(dist,before);
  const staged=join(work,'staged-background');
  writeFileSync(staged,diagnostic.bytes,{flag:'wx'});
  check(!existsSync(asset),'asset already present');
  renameSync(staged,asset);
  try {
    for(const [name,bytes] of [[stamp,diagnostic.stamp],[loader,diagnostic.loader]] as const) {
      replace(name,before.get(name)!,bytes);
      owned.unshift([name,bytes]);
    }
    await verifyRuntime(diagnostic.stamp.toString().trim());
    await experiment();
  } finally {
    for(const [name,bytes] of owned) replace(name,bytes,before.get(name)!);
    check(readFileSync(asset).equals(diagnostic.bytes),'diagnostic asset conflict');
    unlinkSync(asset);
    verify(dist,before);
    await verifyRuntime(old);
  }
}

type Signal = {kind:string;seq?:number;at?:number;doc?:number|null;target?:string};
export function align(steps:{seq?:number}[],entries:Signal[]) {
  const reads=steps.filter(e=>e.seq!==undefined);
  const calls=entries.filter(e=>e.seq!==undefined);
  return reads.length>0 && calls.length===reads.length*2 && reads.every(({seq},i)=>
    seq===i+1 && calls[2*i].kind==='start' && calls[2*i].seq===seq && calls[2*i+1].seq===seq &&
    ['ok','page-error','injection-rejected','no-main-result'].includes(calls[2*i+1].kind));
}
function safeEntries(raw:unknown[]):Signal[] {
  const entries:Signal[]=[];
  for(const item of raw) {
    if(!item || typeof item!=='object') return [];
    const {kind,at,seq,doc,target}=item as Signal;
    if(!['start','ok','page-error','injection-rejected','no-main-result','commit','navigation-error','detach','target-crashed'].includes(kind)
      || !Number.isSafeInteger(at) || (seq!==undefined&&!Number.isSafeInteger(seq)) || (doc!=null&&!Number.isSafeInteger(doc))
      || (target!==undefined&&!['blank','fixture','other'].includes(target))) return [];
    entries.push({kind,at,seq,doc,target});
  }
  return entries;
}

// Build-time only: the original extension sources and manifest stay untouched.
export function patchSource(code:string, file:'background'|'js') {
  function once(from:string,to:string) {
    check(code.split(from).length===2,'ambiguous diagnostic insertion');
    code=code.replace(from,()=>to);
  }
  if(file==='background') {
    once('const response = await router.dispatch(msg as NmRequest);', `const p = probes.get(msg.sessionId);
      const trace = p?.beginClose(msg);
      const response = await router.dispatch(msg as NmRequest);
      p?.created(msg,response);
      if(trace && response.result?.success === true && !response.error) response.result.hybridTrace=trace;`);
    code=`import {probes} from 'virtual:hybrid-probes';
      for(const p of probes.values()) {
        chrome.webNavigation.onCommitted.addListener(e=>p.committed(e));
        chrome.webNavigation.onErrorOccurred.addListener(e=>p.navigationError(e));
        chrome.debugger.onEvent.addListener((source,method)=>p.debuggerEvent(source,method));
        chrome.debugger.onDetach.addListener(source=>p.detached(source));
        chrome.tabs.onRemoved.addListener(id=>p.removed(id));
      }\n`+code;
  } else {
    const marker='[JsActions.EVALUATE_ASYNC]: async (args, tabId) => {';
    check(code.split(marker).length===2,'missing async handler');
    const pos=code.indexOf(marker),prefix=code.slice(0,pos);
    code=code.slice(pos);
    once(marker,'[JsActions.EVALUATE_ASYNC]: async (args, tabId, request) => {');
    once('const execPromise = chrome.scripting.executeScript({','const runInjection = () => chrome.scripting.executeScript({');
    const race='const results = await withTimeout(execPromise, timeout, "js.evaluateAsync",';
    once(race,`const probe=probes.get(request?.sessionId);
      const execPromise=probe ? probe.inject(request,tid,runInjection) : runInjection();\n      `+race);
    code=`import {probes} from 'virtual:hybrid-probes';\n`+prefix+code;
  }
  return code;
}

export async function stageBuild(work:string, sessions:string[]) {
  const bench=process.cwd(),ext=resolve('../extension'),dist=join(ext,'dist');
  const original={loader:readFileSync(join(dist,loader)),stamp:readFileSync(join(dist,stamp))};
  const old=original.stamp.toString().trim();
  const vite:typeof import('vite')=await import(pathToFileURL(join(ext,'node_modules/vite/dist/node/index.js')).href);
  const probe=join(bench,'src/hybrid/extension-probe.ts');
  async function bundle(folder:string,buildStamp:string,diagnose:boolean) {
    const outDir=join(work,folder);
    const loaded=await vite.loadConfigFromFile({command:'build',mode:'production'},'vite.config.ts');
    check(loaded,'vite config missing');
    const config=loaded.config;
    const patched=new Set<string>();
    const plugin:import('vite').Plugin={name:'hybrid-diagnostic',enforce:'pre',
      resolveId(id){if(id==='virtual:hybrid-probes')return '\0'+id;},
      load(id){if(id==='\0virtual:hybrid-probes')return `import {ExtensionProbe} from ${JSON.stringify(probe)};
        export const probes=new Map(${JSON.stringify(sessions)}.map(id=>[id,new ExtensionProbe(id)]));`;},
      transform(code,id){
        const file=id===join(ext,'src/background.ts')?'background':id===join(ext,'src/handlers/js.ts')?'js':null;
        if(file){patched.add(file);return patchSource(code,file);}
      }};
    await vite.build({...config,configFile:false,logLevel:'error',plugins:[...(config.plugins??[]),...(diagnose?[plugin]:[])],
      define:{...config.define,__VORTEX_BUILD__:JSON.stringify(buildStamp)},build:{...config.build,outDir,emptyOutDir:false}});
    if(diagnose)check(patched.size===2,'diagnostic injection missing');
    return snapshot(outDir);
  }
  process.chdir(ext);
  try {
    const base=await bundle('baseline',old,false);
    for(const [name,bytes] of base) if(name!==stamp) check(readFileSync(join(dist,name)).equals(bytes),'source/build mismatch');
    const next=`${old}-probe-${Date.now().toString(36)}`;
    const modified=await bundle('diagnostic',next,true);
    const entry=modified.get(loader)!;
    const asset=/^import ['"]\.\/(assets\/background\.ts-[\w-]+\.js)['"];\s*$/.exec(entry.toString())?.[1];
    check(asset && !base.has(asset) && modified.get(asset)?.includes(next),'unexpected diagnostic bundle');
    for(const [name,bytes] of modified) if(name!==loader&&name!==asset&&name!==stamp)
      check(base.get(name)?.equals(bytes),'unexpected additional asset');
    const bytes=modified.get(asset)!;
    check(sessions.length===2 && sessions[0]!==sessions[1] && sessions.every(id=>bytes.includes(id)),'session markers missing');
    return {original,diagnostic:{loader:entry,stamp:Buffer.from(next),asset,bytes}};
  } finally {process.chdir(bench);}
}

function version(id:string,port:string,expected:string) {
  const script=`import {sendRequest} from '../mcp/dist/src/client.js';
    const r=await sendRequest('diagnostics.version',{},Number(process.env.VORTEX_PORT),undefined,3000,AbortSignal.timeout(4000));
    process.exit(!r.error && r.browserId===process.env.VORTEX_BROWSER && r.result?.buildStamp===process.env.EXPECTED_STAMP?0:1);`;
  execFileSync(process.execPath,['--permission','--allow-fs-read=*','--input-type=module','-e',script],{
    timeout:6000,stdio:'ignore',env:{VORTEX_PORT:port,VORTEX_BROWSER:id,VORTEX_SESSION_ID:`verify-${randomUUID()}`,EXPECTED_STAMP:expected}});
}

async function diagnose() {
  for(const path of ['../mcp/dist/src/client.js','../mcp/dist/src/server.js','../mcp/dist/src/lib/event-store.js','../shared/dist/index.js','../shared/dist/index.d.ts']) accessSync(path);
  execFileSync(process.execPath,['--permission','--allow-fs-read=*','--input-type=module','-e',
    `import {registerHooks} from 'node:module'; if(typeof registerHooks!=='function'||process.permission.has('child')||process.permission.has('fs.write'))process.exit(1)`]);
  const port=process.env.VORTEX_PORT??'6800';
  check(/^\d+$/.test(port),'invalid port');
  const dist=realpathSync('../extension/dist');
  const root=resolve('reports/hybrid');
  mkdirSync(root,{recursive:true});
  const work=mkdtempSync(join(root,'nine-'));
  console.info('diagnostic directory',work);
  const sessions=[`hybrid-${randomUUID()}`,`hybrid-${randomUUID()}`];
  const {original,diagnostic}=await stageBuild(work,sessions);
  const old=original.stamp.toString().trim();
  const steps:string[]=[],phases:object[]=[];
  let pinned=process.env.VORTEX_BROWSER,initial=false,restored=false,loaded=false;
  async function runtime(expected:string) {
    const deadline=Date.now()+20000;
    do {
      const res=await fetch(`http://127.0.0.1:${port}/health`,{redirect:'error',signal:AbortSignal.timeout(2500)});
      check(res.ok,'hub unavailable');
      const data=await res.json() as {status:string;browsers:{browserId:string;nmConnected:boolean;label:string;extDist:string;buildStamp:string}[]};
      check(data.status==='ok','hub unavailable');
      const online=data.browsers.filter(b=>b.nmConnected);
      if(!initial || online.length) {
        pinned=currentChrome(online,pinned);
        process.env.VORTEX_BROWSER=pinned;
        check(realpathSync(online[0].extDist)===dist,'different extension directory');
        if(online[0].buildStamp===expected) {
          version(pinned,port,expected);
          if(!initial) initial=true;
          else if(expected===old) restored=true;
          else loaded=true;
          return;
        }
        check(initial,'original stamp mismatch');
      }
      await sleep(250);
    } while(Date.now()<deadline);
    throw new HybridError('runtime stamp unconfirmed');
  }
  let matched:number|undefined, failure:string|undefined, viteClosed=false;
  const vite=await createServer({configFile:false,root:resolve('playground'),server:{host:'127.0.0.1',port:5173,strictPort:true,open:false},logLevel:'silent'});
  const fixture=readFileSync('playground/public/hybrid-locator.html');
  const open=async(index:number)=>{
    const trace={sessionId:sessions[index],entries:[]};
    const frames:object[]=[];
    let s;
    try {
      s=await connect(work,undefined,true,(stage,frame)=>frames.push({at:Date.now(),stage,...frame}),trace);
    } catch(error) {
      if(error instanceof StartupAbort) phases.push({startupFailed:true,remaining:error.remainingTabs.length,mcp:error.mcp});
      throw error;
    }
    const session=s;
    return {...session,close:async()=>{
      let closed=false;
      try {await session.close();closed=true;}
      finally {
        const timeline=session.timeline.map(({at,stage,seq,ms,result,pixels})=>({at,stage,seq,ms,result,pixels}));
        const entries=safeEntries(trace.entries);
        phases.push({closed,remaining:session.owned.length,...session.io.counts(),timeline,frames,entries,aligned:align(timeline,entries)});
      }
    }};
  };
  try {
    await vite.listen();
    const response=await fetch('http://127.0.0.1:5173/hybrid-locator.html',{redirect:'error'});
    check(response.status===200 && Buffer.from(await response.arrayBuffer()).equals(fixture),'fixture mismatch');
    await withDiagnostic(dist,work,original,diagnostic,runtime,async()=>{
      try {
        matched=await checkRebuild(schedule(),()=>open(0),()=>{
          check((phases[0] as {aligned:boolean}).aligned,'incomplete sample trace');
          check(fixture.equals(readFileSync('playground/public/hybrid-locator.html')),'fixture changed');
          return open(1);
        },step=>steps.push(step));
      } catch(error) {
        failure=error instanceof HybridError && /^[a-zA-Z0-9_. -]{1,125}$/.test(error.message)?error.message:'experiment interrupted';
        throw error;
      }
    });
  } finally {
    try {await vite.close();viteClosed=true;}
    finally {
      writeFileSync(join(work,'probe.json'),JSON.stringify({steps,phases,matched,failure,initial,loaded,restored,viteClosed,model:0},null,2));
      console.info({initial,loaded,restored,viteClosed,matched,failure});
      if(restored || !initial) rmSync(join(work,'diagnostic'),{recursive:true});
    }
  }
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href && process.argv.length===3 && process.argv[2]==='--diagnose-nine') {
  diagnose().catch(error=>{
    console.error(error instanceof HybridError?error.message:'diagnostic preflight or cleanup incomplete');
    process.exitCode=1;
  });
}
