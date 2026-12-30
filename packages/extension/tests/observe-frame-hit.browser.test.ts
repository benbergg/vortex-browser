import { createRequire } from 'node:module';
import { afterEach, expect, it, vi } from 'vitest';
import { stubBrowserChrome } from './helpers/chromium-chrome.js';

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH!);
afterEach(() => { vi.unstubAllGlobals(); });

it.each(['clear', 'overlay'])('checks ordinary iframe ref after trusted movement (%s)', async (mode) => {
  vi.resetModules();
  const { ActionRouter } = await import('../src/lib/router.js');
  const { registerObserveHandlers } = await import('../src/handlers/observe.js');
  const { registerDomHandlers } = await import('../src/handlers/dom.js');
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_PATH });
  try {
    const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
    await page.setContent(`<iframe id="frame" style="border:0" srcdoc="<button id='target' style='margin:40px'>Target</button>"></iframe>
      <button hidden id="cover" style="position:fixed;inset:0;z-index:2">Cover</button><output></output>`);
    await page.frameLocator('#frame').locator('#target').waitFor();
    await page.evaluate((blocked: boolean) => {
      const frame = document.querySelector('iframe')!;
      const target = frame.contentDocument!.getElementById('target')!;
      const cover = document.getElementById('cover')!;
      const log = document.querySelector('output')!;
      for (const node of [target, cover]) {
        for (const type of ['mousedown', 'click']) {
          node.addEventListener(type, e => { log.value += `${node.id}:${type}:${e.isTrusted} `; });
        }
      }
      target.addEventListener('mousemove', e => {
        if (!e.isTrusted) return;
        if (blocked) cover.hidden = false;
        const rect = frame.getBoundingClientRect();
        const hit = document.elementFromPoint(rect.left + e.clientX, rect.top + e.clientY);
        log.value += `target:mousemove:true hit:${hit?.id} `;
      }, { once: true });
    }, mode === 'overlay');
    stubBrowserChrome(page);
    const cdp = await page.context().newCDPSession(page);
    const commands: string[] = [];
    const sendCommand = (_tab: number, method: string, params: { type?: string }) => {
      if (method === 'Input.dispatchMouseEvent') commands.push(params.type!);
      return cdp.send(method, params);
    };
    const router = new ActionRouter();
    registerObserveHandlers(router, {} as any);
    registerDomHandlers(router, { attach: vi.fn(), sendCommand } as any);
    const dispatch = (tool: string, args: object) => router.dispatch({
      type: 'tool_request', tool, args, requestId: `frame-${mode}`, tabId: 42,
    } as any);
    const snapshot: any = await dispatch('observe.snapshot', { frames: 'all', includeAX: false });
    expect(snapshot.error).toBeUndefined();
    const target = snapshot.result.elements.find((el: { name: string }) => el.name === 'Target');
    expect(target?.frameId).toBe(1);
    const outcome: any = await dispatch('dom.click', {
      snapshotId: snapshot.result.snapshotId, index: target.index, frameId: target.frameId, trustedMode: true,
    });
    const events = (await page.locator('output').textContent()).trim();
    expect(commands).toContain('mouseMoved');
    if (mode === 'overlay') {
      expect(events).toContain('target:mousemove:true hit:cover');
      expect.soft(commands).not.toContain('mousePressed');
      expect.soft(events).not.toMatch(/:(mousedown|click):/);
      expect(outcome.error?.code).toBe('ELEMENT_OCCLUDED');
    } else {
      expect(events).toBe('target:mousemove:true hit:frame target:mousedown:true target:click:true');
      expect(outcome.result).toMatchObject({ success: true, mode: 'realMouse' });
    }
  } finally {
    await browser.close();
  }
});
