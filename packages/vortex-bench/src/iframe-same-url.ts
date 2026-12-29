import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as pause } from 'node:timers/promises';

const { VORTEX_PORT, PLAYGROUND_URL, POC_OUT } = process.env;
const mode = process.argv[2];
assert(mode === 'smoke' || mode === 'regression' || mode === 'paired' || mode === 'worker');
assert.equal(PLAYGROUND_URL, 'http://127.0.0.1:5173');
assert(POC_OUT);
const worker = mode === 'worker';
const groups = ['single', 'double'];
type Trial = { group: string; round: number; arm: 'A' | 'B' };
type Sample = Trial & { routeMs: number; taskMs: number; correct: boolean; viewport: string; stamp: string };

async function get(path: string) {
  const response = await fetch(`http://127.0.0.1:${VORTEX_PORT}${path}`, {
    redirect: 'error', signal: AbortSignal.timeout(3000),
  });
  assert(response.ok);
  return response.json();
}

async function identify(stamp: string): Promise<string> {
  const health = await get('/health') as { status: string; browsers: {
    browserId: string; nmConnected: boolean; buildStamp: string;
  }[] };
  assert.equal(health.status, 'ok');
  const online = health.browsers.filter(b => b.nmConnected);
  assert.equal(online.length, 1);
  const [browser] = online;
  assert(browser?.browserId && browser.buildStamp === stamp);
  const route = await get(`/trusted-mode?browserId=${encodeURIComponent(browser.browserId)}`) as { trustedMode: boolean };
  assert.equal(route.trustedMode, true);
  return browser.browserId;
}

type Hit = { type: string; frame: string; button: boolean; trusted: boolean };
type Evidence = { ready: boolean; events: Hit[] };
type Handler = (request: { params: { name: string; arguments: Record<string, unknown> } }) => Promise<{
  isError?: boolean; content: { type: string; text?: string }[];
}>;

async function run() {
  assert(VORTEX_PORT && /^\d+$/.test(VORTEX_PORT));
  if (mode !== 'smoke') {
    assert(Number(VORTEX_PORT) !== 6800 && process.env.VORTEX_BROWSER && process.env.POC_STAMP_FILE,
      'Isolated Hub, browser ID and stamp file required');
  }
  const stamp = readFileSync(mode === 'smoke' ? new URL('../../extension/dist/build-stamp.txt', import.meta.url) :
    process.env.POC_STAMP_FILE!, 'utf8').trim();
  assert(stamp);
  const browserId = await identify(stamp);
  if (mode !== 'smoke') assert.equal(browserId, process.env.VORTEX_BROWSER);
  process.env.VORTEX_BROWSER = browserId;
  process.env.VORTEX_SESSION_ID = randomUUID();
  // Use the MCP handler without the stdio entry's Hub/browser auto-launch precheck.
  const { handleCallTool }: { handleCallTool: Handler } = await import(new URL('../../mcp/src/server.ts', import.meta.url).href);
  async function call(name: string, args: Record<string, unknown>, expectOccluded = false) {
    if (!worker || name === 'vortex_tab_create') assert.equal(await identify(stamp), browserId);
    const result = await handleCallTool({ params: { name, arguments: args } });
    const text = result.content[0]?.text;
    if (expectOccluded && result.isError && text?.includes('[ELEMENT_OCCLUDED]')) {
      return JSON.stringify({ error: 'ELEMENT_OCCLUDED' });
    }
    assert(text && !result.isError, `${name}: ${text?.slice(0, 160)}`);
    return text;
  }
  async function trial(group: string, job?: Trial) {
    const url = `${PLAYGROUND_URL}/synth/iframe-same-url.html?${group}&run=${randomUUID()}`;
    const tab = JSON.parse(await call('vortex_tab_create', { url, active: true }));
    const tabId = tab.tabId ?? tab.id;
    assert(Number.isInteger(tabId) && tabId > 0);
    if (!worker) console.log(group, 'fixture tab', tabId);
    const code = `if(location.href !== ${JSON.stringify(url)}) return null; return window.probeResult?.() ?? {ready:false};`;
    async function inspect(): Promise<Evidence> {
      const result = JSON.parse(await call('vortex_evaluate', { tabId, code }));
      assert(result, 'Fixture URL changed');
      return result;
    }
    await pause(500);
    const start = await inspect();
    assert(start.ready && start.events.length === 0, 'Fixture not ready or unexpected input');
    const started = performance.now();
    const tree = await call('vortex_observe', { tabId, frames: 'all' });
    assert(tree.includes(`URL: ${url}\n`));
    const refs = [...tree.matchAll(/button "Probe B" \[ref=(@[\w-]+:f\d+e\d+)\]/g)];
    assert.equal(refs.length, 1, 'Expected one complete child frame ref for B');
    const target = refs[0]![1]!;
    if (!job) {
      const before = await inspect();
      assert(before.ready && before.events.length === 0);
    }
    const action = JSON.parse(await call('vortex_act', { tabId, action: 'click', target }, group === 'covered'));
    const taskMs = performance.now() - started;
    const { ready, events } = await inspect();
    const row = { stamp, group, tabId, url, tree, target, action, ready, events, taskMs };
    const key = job ? `${group}-${job.round}-${job.arm}` : group;
    writeFileSync(`${POC_OUT}/${key}.json`, JSON.stringify(row, null, 2));
    if (!job) console.log({ group, target, success: action.success, mode: action.mode, events });
    await call('vortex_tab_close', { tabId });
    assert(ready);
    if (group === 'covered') {
      assert.equal(action.error, 'ELEMENT_OCCLUDED');
      assert.deepEqual(events, []);
      return;
    }
    assert(action.success === true && action.mode === 'realMouse');
    const frame = events[0]?.frame;
    assert(frame === 'A' || frame === 'B');
    assert.deepEqual(events, ['mousedown', 'click'].map(type => ({ type, frame, button: true, trusted: true })));
    if (!job) return assert.equal(frame, 'B');
    const viewport = tree.match(/^Viewport: (\d+x\d+)/m)?.[1];
    assert(viewport && action.routeId && Number.isFinite(action.routeMs) && action.routeMs > 0);
    const sample: Sample = { ...job, stamp, viewport, correct: frame === 'B', routeMs: action.routeMs, taskMs };
    process.send!(sample);
  }
  if (worker) {
    while (process.connected) {
      const [job]: [Trial] = await once(process, 'message') as [Trial];
      await trial(job.group, job);
    }
    return;
  }
  if (mode === 'regression') groups.push('reverse', 'border', 'covered');
  for (const group of groups) await trial(group);
}

// One process per arm: MCP session, active snapshot and Hub connection are module-scoped.
function spawnArm(arm: 'A' | 'B') {
  const env = { ...process.env };
  for (const key of ['VORTEX_PORT', 'VORTEX_BROWSER', 'VORTEX_RUNTIME_DIR', 'POC_STAMP_FILE']) {
    const value = env[`${arm}_${key}`];
    assert(value, `Missing ${arm}_${key}`);
    env[key] = value;
  }
  return fork(new URL(import.meta.url), ['worker'], { env, execArgv: ['--import', 'tsx'] });
}

async function paired() {
  assert.notEqual(process.env.A_VORTEX_PORT, process.env.B_VORTEX_PORT);
  const rows: Sample[] = [];
  const arms = { A: spawnArm('A'), B: spawnArm('B') };
  const log = `${POC_OUT}/trials.jsonl`;
  try {
    for (let round = -3; round < 30; round++) {
      for (const group of groups) {
        const order = round % 2 === 0 ? ['A', 'B'] as const : ['B', 'A'] as const;
        for (const arm of order) {
          const job = { arm, group, round };
          appendFileSync(log, JSON.stringify({ ...job, started: Date.now() }) + '\n');
          const child = arms[arm];
          assert(child.connected);
          const row = await new Promise<Sample>((resolve, reject) => {
            const exit = () => reject(new Error(`Worker ${arm} exited during ${group} ${round}`));
            child.once('exit', exit);
            child.once('message', (sample: Sample) => { child.off('exit', exit); resolve(sample); });
            child.send(job);
          });
          appendFileSync(log, JSON.stringify(row) + '\n');
          assert(row.group === group && row.arm === arm && row.round === round);
          if (rows.length) assert.equal(row.viewport, rows[0]!.viewport);
          assert(row.correct || (group === 'double' && arm === 'A'), 'Unexpected wrong-frame input');
          rows.push(row);
        }
      }
      if (round === -1 || round % 5 === 4) console.log('Completed round', round);
    }
  } finally {
    for (const child of Object.values(arms)) child.kill();
  }
  const summary = groups.flatMap(group => (['A', 'B'] as const).map(arm => {
    const data = rows.filter(r => r.round >= 0 && r.group === group && r.arm === arm);
    assert.equal(data.length, 30);
    const p95 = (key: 'routeMs' | 'taskMs') => data.map(r => r[key]).sort((a, b) => a - b)[28]!;
    return { group, arm, stamp: data[0]!.stamp, correct: data.filter(r => r.correct).length,
      routeP95: p95('routeMs'), taskP95: p95('taskMs') };
  }));
  const increase = summary[1]!.routeP95 / summary[0]!.routeP95 - 1;
  console.table(summary);
  console.log('Single-frame route P95 change:', increase);
  writeFileSync(`${POC_OUT}/summary.json`, JSON.stringify({ summary, increase }, null, 2));
  assert(increase <= 0.10, 'Single-frame route P95 exceeds budget');
}

// The imported MCP client keeps a live WebSocket until this isolated process exits.
(mode === 'paired' ? paired() : run()).then(() => process.exit(0), error => { console.error(error); process.exit(1); });
