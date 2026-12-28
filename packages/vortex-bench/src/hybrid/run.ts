import { mkdir, appendFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { trial, type IO, type Job, type Row } from "./engine.js";
import { candidates, type Group } from "./trial.js";
import { summary, Budget, type Limits } from "./report.js";
import { connect, experiments, calibration, StartupAbort } from "./browser.js";
import { apply, checkRebuild, collect, send, summarize } from "./batch.js";
import { readFile } from 'node:fs/promises';
import { HybridError } from "./engine.js";
import { createHash } from "node:crypto";

export function schedule() {
  const jobs: Job[] = [];
  for (const scene of ["control", "canvas", "editor"] as const)
    for (const round of [1, 2])
      for (let seed = 0; seed < 6; seed++) {
        const order = [...["ABC", "BCA", "CAB"][seed % 3]] as Group[];
        for (const group of round === 1 ? order : order.reverse())
          jobs.push({ scene, seed, round, group });
      }
  return jobs;
}
export async function execute(
  jobs: Job[],
  io: IO,
  record?: (r: Row) => Promise<void>,
) {
  const rows: Row[] = [];
  for (const job of jobs) {
    const r = await trial(job, io);
    rows.push(r);
    await record?.(r);
    if (r.stop) break;
  }
  return rows;
}
export function offline(): IO {
  let job: Job,
    t = 0,
    receiver: string | null = null;
  const snapshot = candidates(
    "SnapshotId: stub\n- button [ref=@stub:e7]\n- button [ref=@stub:e2]",
  );
  return {
    now: () => t,
    counts: () => ({ mcp: 0, model: 0 }),
    async reset(j) {
      job = j;
      receiver = null;
      t++;
    },
    async observe() {
      t++;
      return {
        snapshot,
        binding: "synthetic",
        viewport: [100, 100],
        size: job.group === "A" ? undefined : [200, 200],
      };
    },
    async select() {
      t += 5;
      if (job.scene === "canvas")
        return job.group === "A" || job.seed === 1
          ? '{"abstain":true}'
          : '{"x":100,"y":100}';
      return job.seed === 5
        ? "{}"
        : job.seed === 3
          ? '{"index":2}'
          : '{"index":7}';
    },
    async bound() {
      return true;
    },
    async act(a) {
      receiver = "ref" in a ? a.ref : JSON.stringify([a.x, a.y]);
      return undefined;
    },
    async freeze(sent) {
      if (sent) t += 1000;
      return "stub";
    },
    async judge() {
      return receiver === "@stub:e2" ? "no" : "yes";
    },
    async score(v, selected, version) {
      t++;
      const target = job.scene === "canvas" ? "[50,50]" : "@stub:e7";
      return {
        selected: selected ?? null,
        target,
        version,
        receiver,
        wrong: !!receiver && receiver !== target,
        achieved: receiver === target,
      };
    },
  };
}
export function controls(rows: Row[]) {
  return rows.map((r) => {
    const t = r.truth;
    let pass = false;
    if (r.fault === "tab" || r.fault === "stale")
      pass = !r.sent && r.missing === "binding";
    else if (!t) pass = false;
    else if (
      t.center &&
      t.point &&
      ["calibrate", "shift", "resize", "scroll"].includes(r.fault!)
    ) {
      const valid = calibration(t.center, t.point, t.achieved);
      pass = r.fault === "shift" ? t.point[0] - t.center[0] > 1 : valid;
    } else if (["append", "marks"].includes(r.fault!))
      pass = t.achieved && r.first && r.verdict === "yes";
    else if (r.fault === "early") pass = t.achieved;
    else if (r.fault === "late") pass = !!t.late && !t.achieved && r.after > 0;
    else if (r.sent && !t.achieved && r.verdict !== "yes") {
      switch (r.fault) {
        case "cover":
        case "hover":
          pass = t.receiver === "overlay" || r.error === "ELEMENT_OCCLUDED" ||
            (r.fault === "cover" && r.error === "OBSCURED" && t.receiver === null);
          break;
        case "flash":
          pass = t.receiver === t.target && r.after > 0;
          break;
        case "reject":
          pass = t.host === true && r.error === "NO_EFFECT";
          break;
        case "wrong":
          pass = !!t.range && t.receiver !== t.target;
          break;
        case "position":
          pass = t.range?.[0] === 0;
          break;
        case "format":
          pass = t.format === false;
          break;
        case "replace":
          pass = !!t.model?.includes("完成");
          break;
      }
    }
    return {
      fault: r.fault,
      pass,
      error:
        t?.center && t.point
          ? t.point.map((n, i) => n - t.center![i])
          : undefined,
    };
  });
}
export function modeOf(args: string[]) {
  if (args.includes("--switch-only")) {
    if (args.length !== 2 || !args.includes("--current"))
      throw new HybridError("--switch-only requires --current alone");
    return "switch";
  }
  if (args.includes("--current")) {
    if (args.length !== 1) throw new HybridError("--current must run alone");
    return "current";
  }
  if (!args.length) return 'offline';
  if(args.includes('--live')) throw new HybridError('direct live disabled');
  const [cmd,batch,flag,value,option,json]=args;
  if(args.length===1 && cmd==='--browser') return 'browser';
  if(args.length===1 && cmd==='--rebuild-check') return 'batch';
  if(batch && /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(batch)) {
    if(args.length===2 && ['--apply-choices','--summarize'].includes(cmd)) return 'batch';
    if(args.length===4 && ['--send-front','--send-back'].includes(cmd) && flag==='--approved' && /^[a-f0-9]{64}$/.test(value)) return 'batch';
    if(args.length===6 && cmd==='--collect' && flag==='--model' && value && option==='--limits' && json) return 'batch';
  }
  throw new HybridError('invalid hybrid command');
}
async function batchCommand([cmd,batch,,arg,,json]:string[]) {
  const dir=`reports/hybrid/${batch ?? `check-${Date.now()}`}`;
  const jobs=schedule();
  if(cmd==='--summarize') return console.log(dir,'pairs',summarize(dir,jobs).pairs);
  if(cmd==='--send-front' || cmd==='--send-back') {
    await send(dir,cmd==='--send-front'?'front':'back',arg,jobs);
    return;
  }
  const fresh=cmd!=='--apply-choices';
  if(fresh) {
    await mkdir('reports/hybrid',{recursive:true});
    await mkdir(dir);
  }
  async function open(stage:string) {
    const file=await readFile('playground/public/hybrid-locator.html');
    const res=await fetch('http://127.0.0.1:5173/hybrid-locator.html',{redirect:'error'});
    if(!res.ok || !file.equals(Buffer.from(await res.arrayBuffer()))) throw new HybridError('fixture mismatch');
    const folder=`${dir}/${stage}`;
    await mkdir(folder);
    return connect(folder,createHash('sha256').update(file).digest('hex'),true);
  }
  if(cmd==='--rebuild-check') return console.log(dir,'matched',await checkRebuild(jobs,()=>open('sample'),()=>open('rebuild'),console.info));
  if(cmd==='--apply-choices') return console.log(dir,'back review',await apply(dir,jobs,()=>open('execute')));
  const limits:Limits=JSON.parse(json);
  if(new Budget(limits).limits.model!==arg) throw new HybridError('model mismatch');
  const l=await open('capture');
  try { console.log(dir,'front review',await collect(dir,jobs,limits,l)); }
  finally { await l.close(); }
}
async function main() {
  const dir = `reports/hybrid/${Date.now()}`;
  const args = process.argv.slice(2);
  const mode = modeOf(args);
  const current = mode === "current" || mode === "switch";
  const local = current || mode === "browser";
  if(mode==='batch') return batchCommand(args);
  await mkdir(dir, { recursive: true });
  let session: Awaited<ReturnType<typeof connect>> | undefined;
  let switchResult, cleanupError: string | undefined, startup: StartupAbort | undefined;
  const jobs = mode === "switch" ? [] : local ? experiments() : schedule();
  const rows: Row[] = [];
  let failure: string | undefined;
  try {
    if (mode !== "offline") session = await connect(dir, undefined, current);
    await execute(jobs, session?.io ?? offline(), async (r) => {
      if (current && !r.stop && !controls([r])[0].pass) {
        r.stop = true;
        r.error ??= "counterexample or calibration failed";
      }
      rows.push(r);
      await appendFile(`${dir}/trials.jsonl`, JSON.stringify(r) + "\n");
    });
    const stopped = rows.find(r => r.stop);
    if (stopped) failure = stopped.error ?? "run stopped";
    if (current && session && !failure) switchResult = await session.switchCheck();
  } catch (e) {
    if (e instanceof StartupAbort) {
      startup = e;
      cleanupError = e.cleanupError;
    }
    failure = e instanceof HybridError ? e.message : "incomplete";
  } finally {
    try {
      await session?.close();
    } catch {
      cleanupError = "cleanup incomplete";
      failure ??= cleanupError;
    }
  }
  const checks = local ? controls(rows) : undefined;
  if (checks?.some((c) => !c.pass))
    failure ??= "counterexample or calibration failed";
  const report = {
    mode,
    failure,
    counts: session?.io.counts() ?? (current ? { model: 0, mcp: startup?.mcp } : undefined),
    ...(current && {
      browserId: session?.browserId, switchResult: switchResult ?? null,
      unrun: jobs.slice(rows.length).map(j => j.fault),
      cleanupError, remainingTabs: session?.owned ?? startup?.remainingTabs ?? [],
      timeline: session?.timeline,
      switchEvidence: session?.switchEvidence,
      activity: session?.activity ?? startup?.activity,
    }),
    ...(checks ? { checks, planned: jobs.length } : { ...summary(rows) }),
  };
  await writeFile(`${dir}/summary.json`, JSON.stringify(report, null, 2));
  console.log(
    dir,
    mode,
    rows.length,
    "pairs" in report ? report.pairs : checks,
    failure ?? "",
  );
  if (failure) process.exitCode = 1;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await main().catch((e) => {
    console.error(
      e instanceof HybridError ? e.message : "hybrid setup or cleanup failed",
    );
    process.exitCode = 1;
  });
