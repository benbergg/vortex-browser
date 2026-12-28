import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import { _resetPageSideLoader } from '../src/adapter/page-side-loader.js';
import { registerDomHandlers } from '../src/handlers/dom.js';
import { registerObserveHandlers } from '../src/handlers/observe.js';
import { registerQueryHandlers } from '../src/handlers/query.js';
import { getSnapshotEntry } from '../src/lib/snapshot-store.js';
import { ActionRouter } from '../src/lib/router.js';
import { stubBrowserChrome } from './helpers/chromium-chrome.js';

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH!);
const scenes = ['stable', 'replace', 'mask'] as const;
type Scene = typeof scenes[number];
interface Evidence {
  moved: boolean;
  hit: string;
  events: string[];
}

type Variant = 'default' | 'http' | 'trusted' | 'submit' | 'child' | 'ancestor' | 'force' | 'css' | 'query' | 'frame';

const candidate = { ActionRouter, registerObserveHandlers, registerDomHandlers, registerQueryHandlers, getSnapshotEntry, _resetPageSideLoader };

async function probe(browser: Awaited<ReturnType<typeof chromium.launch>>, scene: Scene, round: number, variant: Variant = 'default', runtime = candidate) {
  runtime._resetPageSideLoader();
  const page = await browser.newPage({ viewport: { width: 800, height: 600 }, serviceWorkers: 'block' });
  try {
    await page.route('**/*', (route: { abort(): Promise<void> }) => route.abort());
    const label = variant === 'child' ? '<span>Target</span>' : 'Target';
    const target = variant === 'ancestor'
      ? '<button style="margin:100px"><span id="target" role="button" style="pointer-events:none">Target</span></button>'
      : `<button id="target" type="${variant === 'submit' ? 'submit' : 'button'}" style="margin:100px">${label}</button>`;
    const html = `<div class="ant-modal-content">${target}</div>`;
    if (variant === 'http') {
      await page.route('http://fixture.test/', (route: { fulfill(options: { body: string; contentType: string }): Promise<void> }) => route.fulfill({ body: html, contentType: 'text/html' }));
      await page.goto('http://fixture.test/');
      expect(await page.evaluate(() => isSecureContext)).toBe(false);
    } else if (variant === 'frame') {
      await page.setContent(`<iframe style="position:fixed;inset:0;border:0;width:100%;height:100%" srcdoc='${html}'></iframe>`);
    } else await page.setContent(html);
    const frame = page.frames()[variant === 'frame' ? 1 : 0];
    await page.mouse.move(5, 5);
    await frame.evaluate(([mode, variant]: [Scene, Variant]) => {
      const original = document.querySelector('#target')!;
      const clone = original.cloneNode(true);
      const mask = document.createElement('div');
      mask.className = variant === 'trusted' ? 'overlay' : 'ant-modal-mask';
      mask.style.cssText = 'position:fixed;inset:0;z-index:1000';
      const evidence: Evidence = { moved: false, hit: '', events: [] };
      Object.assign(window, { clickEvidence: evidence });
      const receiverNode = variant === 'ancestor' ? original.parentElement! : variant === 'child' ? original.firstElementChild! : original;
      receiverNode.addEventListener('mousemove', event => {
        if (!event.isTrusted || !(event instanceof MouseEvent)) return;
        evidence.moved = true;
        if (mode === 'replace') original.replaceWith(clone);
        if (mode === 'mask') document.body.append(mask);
        const hit = document.elementFromPoint(event.clientX, event.clientY);
        evidence.hit = hit === receiverNode ? 'stable' : hit === clone ? 'replace' : hit === mask ? 'mask' : 'other';
      }, { once: true });
      for (const name of ['mousedown', 'click']) {
        document.addEventListener(name, event => {
          const target = event.target;
          const receiver = target === receiverNode ? 'original' : target === clone ? 'clone' : target === mask ? 'mask' : 'other';
          evidence.events.push(`${name}:${receiver}:${event.isTrusted}`);
        }, true);
      }
    }, [scene, variant]);

    const session = await page.context().newCDPSession(page);
    const commands: string[] = [];
    const sendCommand = vi.fn((_tab: number, method: string, params: { type?: string }) => {
      if (method === 'Input.dispatchMouseEvent') commands.push(params.type!);
      return session.send(method, params);
    });
    stubBrowserChrome(page);
    const router = new runtime.ActionRouter();
    runtime.registerObserveHandlers(router, undefined!);
    runtime.registerQueryHandlers(router);
    runtime.registerDomHandlers(router, { attach: vi.fn(), sendCommand } as Parameters<typeof registerDomHandlers>[1]);
    const dispatch = (tool: string, args: Record<string, unknown>) => router.dispatch({
      type: 'tool_request', tool, args, requestId: `${round}-${scene}-${tool}`, tabId: 42,
    });
    const observed = variant === 'query'
      ? await dispatch('query.queryPage', { mode: 'elements', pattern: '#target' })
      : await dispatch('observe.snapshot', {
          includeAX: false,
          ...(variant === 'ancestor' ? { target: '#target' } : {}),
          ...(variant === 'frame' ? { frameId: 1 } : {}),
        });
    expect(observed.error).toBeUndefined();
    const snapshot = observed.result as { snapshotId: string; elements: { name: string; index: number }[] };
    const targets = variant === 'query' ? snapshot.elements : snapshot.elements.filter(el => el.name === 'Target');
    expect(targets).toHaveLength(1);
    const entry = runtime.getSnapshotEntry(snapshot.snapshotId)!;
    expect(entry.fromObserve).toBe(variant === 'query' || runtime !== candidate ? undefined : true);
    if (variant === 'frame') expect(entry.elements[0].frameId).toBe(1);
    const clickArgs = {
      ...(variant === 'css' ? { selector: '#target' } : { snapshotId: snapshot.snapshotId, index: targets[0].index }),
      useRealMouse: variant !== 'trusted' && variant !== 'submit', trustedMode: variant === 'trusted', force: variant === 'force',
    };
    if (variant === 'trusted') {
      Object.assign(clickArgs, { onDialog: 'accept', promptText: 'confirmed' });
      await frame.evaluate(() => {
        document.addEventListener('mousemove', () => {
          Object.assign(window, { policyAtMove: structuredClone((window as any).__vortexDialogPolicy) });
        }, { capture: true, once: true });
      });
    }
    const start = performance.now();
    const click = await dispatch('dom.click', clickArgs);
    const ms = performance.now() - start;
    if (variant === 'trusted') {
      expect(await frame.evaluate(() => (window as any).policyAtMove)).toMatchObject({
        armed: true, answer: 'accept', promptText: 'confirmed', captured: [],
      });
      expect(await frame.evaluate(() => (window as any).__vortexDialogPolicy.armed)).toBe(false);
    }
    const evidence: Evidence = await frame.evaluate(() => (window as Window & { clickEvidence?: Evidence }).clickEvidence);
    const result = click.result as { success?: boolean; mode?: string; degraded?: string } | undefined;
    const row = { build: runtime === candidate ? 'candidate' : 'baseline', round, scene, variant, ms, ...evidence, commands, error: click.error?.code, success: result?.success, mode: result?.mode, degraded: result?.degraded };
    console.info(JSON.stringify(row));
    return row;
  } finally {
    vi.unstubAllGlobals();
    await page.close();
  }
}

// 独立路径确保 Vitest 不会把基线和候选的快照仓库、加载缓存或路由合并。
async function loadBaseline(root: string, dir: string): Promise<typeof candidate> {
  const revision = '802643046c7bf3b52ebc5845f5677ac449a37d16';
  const src = join(dir, 'src');
  cpSync(join(root, 'src'), src, { recursive: true });
  for (const file of ['handlers/dom.ts', 'handlers/observe.ts', 'adapter/cdp.ts', 'lib/resolve-target.ts', 'lib/snapshot-store.ts']) {
    let source = execFileSync('git', ['show', `${revision}:packages/extension/src/${file}`], { cwd: root, encoding: 'utf8' });
    if (file === 'handlers/dom.ts') {
      // Task 1 工作区已包含独立的滚动参数校验，保留该段，不引入点击变更。
      const current = readFileSync(join(src, file), 'utf8');
      const scroll = '    [DomActions.SCROLL]:';
      const end = '    [DomActions.TYPE]:';
      expect(source.indexOf(scroll)).toBeGreaterThan(source.indexOf(end));
      expect(current.indexOf(scroll)).toBeGreaterThan(current.indexOf(end));
      source = source.slice(0, source.indexOf(scroll)) + current.slice(current.indexOf(scroll));
    }
    writeFileSync(join(src, file), source);
  }
  const load = (file: string) => import(/* @vite-ignore */ join(src, file));
  return {
    ActionRouter: (await load('lib/router.ts')).ActionRouter,
    registerObserveHandlers: (await load('handlers/observe.ts')).registerObserveHandlers,
    registerDomHandlers: (await load('handlers/dom.ts')).registerDomHandlers,
    registerQueryHandlers: (await load('handlers/query.ts')).registerQueryHandlers,
    getSnapshotEntry: (await load('lib/snapshot-store.ts')).getSnapshotEntry,
    _resetPageSideLoader: (await load('adapter/page-side-loader.ts'))._resetPageSideLoader,
  };
}

it('ordinary ref paired: event receivers and stable click P95', async () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const dir = mkdtempSync(join(root, '.click-baseline-'));
  try {
    const baseline = await loadBaseline(root, dir);
    expect(baseline.ActionRouter).not.toBe(candidate.ActionRouter);
    expect(baseline._resetPageSideLoader).not.toBe(candidate._resetPageSideLoader);
    const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_PATH });
    try {
      console.info('Chromium', browser.version());
      const times = { baseline: [] as number[], candidate: [] as number[] };
      for (let round = -4; round <= 30; round++) {
        const order = round % 2 ? [baseline, candidate] : [candidate, baseline];
        for (const runtime of order) {
          const row = await probe(browser, 'stable', round, 'default', runtime);
          expect.soft(row, JSON.stringify(row)).toMatchObject({
            moved: true, hit: 'stable', success: true, mode: 'realMouse', error: undefined, degraded: undefined,
            commands: ['mouseMoved', 'mousePressed', 'mouseReleased'], events: ['mousedown:original:true', 'click:original:true'],
          });
          if (round > 0) times[row.build === 'baseline' ? 'baseline' : 'candidate'].push(row.ms);
        }
      }
      for (let round = 1; round <= 30; round++) {
        for (const scene of ['replace', 'mask'] as const) {
          const row = await probe(browser, scene, round);
          expect.soft(row, JSON.stringify(row)).toMatchObject({
            moved: true, hit: scene, commands: ['mouseMoved'], events: [], degraded: undefined,
            error: scene === 'replace' ? 'STALE_SNAPSHOT' : 'ELEMENT_OCCLUDED',
          });
          expect.soft(row.success).not.toBe(true);
        }
      }
      console.info('paired-ms', JSON.stringify(times));
      const [base, next] = [times.baseline, times.candidate].map(values => {
        expect(values).toHaveLength(30);
        return values.sort((a, b) => a - b)[28];
      });
      console.info('P95', { base, next, increase: next / base - 1 });
      expect(next).toBeLessThanOrEqual(base * 1.10);
    } finally {
      await browser.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 600_000);

it('preserves stable hits and separates guarded from unguarded entries', async () => {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_PATH });
  try {
    for (const variant of ['http', 'child', 'ancestor'] as const) {
      const row = await probe(browser, 'stable', 0, variant);
      expect(row).toMatchObject({ moved: true, hit: 'stable', success: true, events: ['mousedown:original:true', 'click:original:true'] });
    }
    for (const variant of ['force', 'css', 'query', 'frame'] as const) {
      const row = await probe(browser, 'replace', 0, variant);
      expect(row).toMatchObject({ moved: true, hit: 'replace' });
      expect(row.commands).toEqual(['mouseMoved', 'mousePressed', 'mouseReleased']);
    }
    for (const variant of ['trusted', 'submit'] as const) {
      const row = await probe(browser, 'mask', 0, variant);
      expect.soft(row).toMatchObject({ moved: true, hit: 'mask', commands: ['mouseMoved'], events: [], error: 'ELEMENT_OCCLUDED' });
    }
  } finally {
    await browser.close();
  }
});

it('ordinary ref probe rejects a moved target or new modal mask before pressing', async () => {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_PATH });
  try {
    const rows = [];
    for (let round = 1; round <= 3; round++) {
      for (const scene of scenes) rows.push(await probe(browser, scene, round));
    }
    for (const row of rows) {
      expect(row.moved, JSON.stringify(row)).toBe(true);
      expect(row.hit).toBe(row.scene);
      if (row.scene === 'stable') {
        expect(row).toMatchObject({ success: true, mode: 'realMouse', error: undefined });
        expect(row.commands).toEqual(['mouseMoved', 'mousePressed', 'mouseReleased']);
        expect(row.events).toEqual(['mousedown:original:true', 'click:original:true']);
      }
    }
    for (const row of rows.filter(r => r.scene !== 'stable')) {
      expect.soft(row.events, `${row.round} ${row.scene}`).toEqual([]);
      expect.soft(row.commands).toEqual(['mouseMoved']);
      expect.soft(row.success).not.toBe(true);
      expect.soft(row.degraded).toBeUndefined();
      expect.soft(row.error).toBe(row.scene === 'replace' ? 'STALE_SNAPSHOT' : 'ELEMENT_OCCLUDED');
    }
  } finally {
    await browser.close();
  }
});
