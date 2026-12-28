import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {accessSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {createServer} from 'vite';
import {checkRebuild, type Difference, type Local} from './batch.js';
import {connect, currentChrome, StartupAbort} from './browser.js';
import {HybridError, type Job} from './engine.js';
import {schedule} from './run.js';

type Session = Local & Pick<Awaited<ReturnType<typeof connect>>, 'owned'|'close'|'timeline'>;
function category(error:unknown) {
  if(!(error instanceof HybridError)) return 'unknown';
  const message=error.message;
  if(['layout changed','pixels changed','batch mismatch','fixture mismatch','capture binding','snapshot','main frame mismatch','capture size or identity','cleanup failed'].includes(message)) return message;
  const tool=/^(JS_EXECUTION_ERROR|PERMISSION_DENIED|TIMEOUT) vortex_\w+ ([\w.]+) (frame-removed|page-access|\d+ms|other)$/.exec(message);
  return tool ? `${tool[1]} ${tool[2]} ${tool[3]}` : 'guard or transport';
}

export async function runNine(jobs:Job[], verify:()=>Promise<void>, open:()=>Promise<Session>) {
  const completed=[0,0], phases:object[]=[];
  let cleanupFailed=false, failure:string|undefined, difference:Difference|undefined;
  let step='', failedStep='', pairs=0, cleanupStep:string|undefined;
  async function start(index:number):Promise<Local> {
    if(cleanupFailed) throw new HybridError('cleanup failed');
    await verify();
    const s=await open();
    return {...s,io:{...s.io,async bound(view) {
      const ok=await s.io.bound(view);
      if(ok) completed[index]++;
      return ok;
    }},async close(){
      failedStep=step;
      let closed=false;
      try {await s.close();closed=true;} catch {cleanupFailed=true;}
      if(s.owned.length) cleanupFailed=true;
      if(cleanupFailed) cleanupStep=index===0?'sample close':'rebuild close';
      const pixels=s.timeline.flatMap(t=>t.pixels?[t.pixels]:[]);
      pairs+=pixels.filter(p=>p.different===0).length;
      phases.push({closed,remaining:s.owned.length,...s.io.counts(),pixels});
    }};
  }
  try {
    await checkRebuild(jobs,()=>start(0),()=>start(1),s=>{step=s;},d=>{difference=d;});
  } catch(error) {
    failure=category(error);
    if(error instanceof StartupAbort) {
      cleanupFailed ||= !!error.cleanupError || error.remainingTabs.length>0;
      phases.push({startupFailed:true,mcp:error.mcp,remaining:error.remainingTabs.length});
    }
  }
  const passed=!failure && !cleanupFailed && completed.every(n=>n===9) && pairs===6;
  return {passed,completed,pairs,phases,cleanupFailed,failure,difference,
    cleanupStep, stoppedAt:passed?undefined:(!failure || failure==='cleanup failed')?cleanupStep:step.endsWith(' closed')?failedStep:step};
}

async function main() {
  for(const file of ['../shared/dist/index.js','../shared/dist/index.d.ts','../mcp/dist/src/client.js','../mcp/dist/src/server.js','../mcp/dist/src/lib/event-store.js']) accessSync(file);
  execFileSync(process.execPath,['--permission','--allow-fs-read=*','--input-type=module','-e',
    `import {registerHooks} from 'node:module'; if(typeof registerHooks!=='function'||process.permission.has('child')||process.permission.has('fs.write'))process.exit(1)`]);
  const port=process.env.VORTEX_PORT??'6800';
  if(!/^\d+$/.test(port)) throw new HybridError('invalid port');
  const fixture=readFileSync('playground/public/hybrid-locator.html');
  const version=createHash('sha256').update(fixture).digest('hex');
  const verify=async()=>{
    const health=await fetch(`http://127.0.0.1:${port}/health`,{redirect:'error'});
    const hub=await health.json() as {status:string;browsers:Parameters<typeof currentChrome>[0]};
    if(!health.ok || hub.status!=='ok') throw new HybridError('hub unavailable');
    process.env.VORTEX_BROWSER=currentChrome(hub.browsers,process.env.VORTEX_BROWSER);
    const res=await fetch('http://127.0.0.1:5173/hybrid-locator.html',{redirect:'error'});
    if(res.status!==200 || !fixture.equals(Buffer.from(await res.arrayBuffer()))) throw new HybridError('fixture mismatch');
  };
  mkdirSync('reports/hybrid',{recursive:true});
  const dir=mkdtempSync('reports/hybrid/ordinary-nine-');
  const vite=await createServer({configFile:false,root:'playground',server:{host:'127.0.0.1',port:5173,strictPort:true,open:false},logLevel:'silent'});
  let result:Awaited<ReturnType<typeof runNine>>|undefined, viteClosed=false;
  try {
    await vite.listen();
    result=await runNine(schedule(),verify,()=>connect(dir,version,true,()=>{}));
  } finally {
    try {await vite.close();viteClosed=true;}
    finally {
      const report={...result,viteClosed,passed:!!result?.passed && viteClosed};
      writeFileSync(`${dir}/probe.json`,JSON.stringify(report,null,2),{flag:'wx'});
      console.info(dir,JSON.stringify(report));
      if(!report.passed) process.exitCode=1;
    }
  }
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  if(process.argv.length!==3 || process.argv[2]!=='--check-nine') throw new Error('expected --check-nine');
  await main().catch(()=>{console.error('preflight or cleanup failed');process.exitCode=1;});
}
