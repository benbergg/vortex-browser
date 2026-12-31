import { createRequire } from 'node:module';
import { expect, it, vi } from 'vitest';
import { _resetPageSideLoader } from '../src/adapter/page-side-loader.js';
import { registerDomHandlers } from '../src/handlers/dom.js';
import { registerObserveHandlers } from '../src/handlers/observe.js';
import { ActionRouter } from '../src/lib/router.js';
import { stubBrowserChrome } from './helpers/chromium-chrome.js';

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH!);

it.each(['F0', 'F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F5-slot', 'F5-slot-cross', 'F3-reverse', 'F-shadow', 'F-shadow-dual'])(
  '%s frame receiver',
  async (id) => {
    _resetPageSideLoader();
    const browser = await chromium.launch({
      executablePath: process.env.CHROME_PATH,
      args: ['--site-per-process'],
    });
    try {
      const page = await browser.newPage({ serviceWorkers: 'block', viewport: { width: 900, height: 600 } });
      const slotted = id.startsWith('F5-slot');
      const geometry = /^F[4-7]$/.test(id) || slotted;
      const sameOrigin = id === 'F0' || id === 'F5' || id === 'F5-slot';
      const child = sameOrigin ? 'http://parent.test/child' : 'http://child.test/child';
      // Keep F3 unchanged; reverse only the diagnostic control so the pointer reaches B before masking.
      const owners =
        geometry || id === 'F1' || id === 'F-shadow' ? ['B'] : id === 'F3-reverse' ? ['B', 'A'] : ['A', 'B'];
      const frames = owners
        .map(
          (name) =>
            `<iframe name="${name}" style="border:0;width:350px;height:250px" src="${child}"></iframe>`,
        )
        .join('');
      const parentBody = id.startsWith('F-shadow')
        ? `<div id="host"></div><script>document.getElementById('host').attachShadow({mode:'open'}).innerHTML=${JSON.stringify(frames)}</script>`
        : id === 'F5'
          ? `<div style="transform-origin:0 0;transform:scaleX(1.666667)">${frames}</div>`
          : slotted
            ? `<div id="host">${frames}</div><script>document.getElementById('host').attachShadow({mode:'open'}).innerHTML='<div style="transform-origin:0 0;transform:scaleX(1.666667)"><slot></slot></div>'</script>`
            : frames;
      const buttons = geometry
        ? '<style>button{position:absolute;top:65px;width:30px;height:30px;padding:0}</style><button id="B" style="left:85px">Probe B</button><button id="N" style="left:45px">N</button>'
        : `<button style="margin:60px">Probe</button><script>document.querySelector('button').textContent+=' '+window.name</script>`;
      const log = `<pre></pre><script>for(const type of ['mousedown','click'])document.addEventListener(type,e=>document.querySelector('pre').textContent+=type+':'+(e.target.id||e.target.tagName)+':'+e.isTrusted+' ',true)</script>`;
      await page.route('**/*', (route: { abort(): Promise<void> }) => route.abort());
      await page.route('http://parent.test/', (route: { fulfill(args: object): Promise<void> }) =>
        route.fulfill({ contentType: 'text/html', body: parentBody + log }),
      );
      await page.route(child, (route: { fulfill(args: object): Promise<void> }) =>
        route.fulfill({
          contentType: 'text/html',
          body: buttons + log,
        }),
      );
      await page.goto('http://parent.test/');
      if (geometry)
        await page.evaluate((scene: string) => {
          const owner = document.querySelector('iframe')!;
          if (scene === 'F4') owner.style.paddingLeft = '40px';
          if (scene === 'F7') owner.style.border = '4px solid';
        }, id);
      await page.mouse.move(1, 1);
      const session = await page.context().newCDPSession(page);
      const { targetInfos } = await session.send('Target.getTargets');
      const remote = targetInfos.filter(
        (t: { type: string; url: string }) => t.type === 'iframe' && t.url === child,
      );
      expect(remote).toHaveLength(sameOrigin ? 0 : owners.length);
      stubBrowserChrome(page);
      const entries = await chrome.webNavigation.getAllFrames({ tabId: 42 });
      const children = await Promise.all(
        owners.map(async (owner) => {
          const handle = await page.locator(`iframe[name=${owner}]`).elementHandle();
          const frame = await handle.contentFrame();
          const doc = await frame.evaluate(() => Reflect.get(document, '__vortexBrowserDocumentId'));
          const entry = entries!.find((e) => e.documentId === doc)!;
          expect(entry.url).toBe(child);
          expect(await frame.locator('button').first().innerText()).toBe(`Probe ${owner}`);
          if (geometry)
            expect(
              await frame.evaluate(() => [60, 100].map((x) => document.elementFromPoint(x, 80)?.id)),
            ).toEqual(['N', 'B']);
          return { owner, frame, frameId: entry.frameId };
        }),
      );
      const frameId = children.find((c) => c.owner === 'B')!.frameId;
      const commands: string[] = [];
      let covered = false;
      const sendCommand = vi.fn(
        async (_tab: number, method: string, params: { type: string; x: number; y: number }) => {
          const result = await session.send(method, params);
          if (method === 'Input.dispatchMouseEvent') {
            commands.push(params.type);
            if (id === 'F6' && params.type === 'mouseMoved') {
              await page.evaluate(() => {
                document.querySelector('iframe')!.style.paddingLeft = '40px';
              });
            }
            if (id.startsWith('F3') && params.type === 'mouseMoved') {
              covered = await page.evaluate(({ x, y }: { x: number; y: number }) => {
                const target = document.querySelector('iframe[name=B]')!;
                if (document.elementFromPoint(x, y) !== target) return false;
                const mask = document.createElement('div');
                mask.style.cssText = 'position:fixed;inset:0;z-index:1000';
                document.body.append(mask);
                return document.elementFromPoint(x, y) === mask;
              }, params);
            }
          }
          return result;
        },
      );
      const router = new ActionRouter();
      registerObserveHandlers(router, undefined!);
      registerDomHandlers(router, { attach: vi.fn(), sendCommand } as Parameters<
        typeof registerDomHandlers
      >[1]);
      const dispatch = (tool: string, args: Record<string, unknown>) =>
        router.dispatch({ type: 'tool_request', tool, args, requestId: `${id}-${tool}`, tabId: 42 });
      const observed = await dispatch('observe.snapshot', { frameId, includeAX: false });
      expect(observed.error).toBeUndefined();
      const { snapshotId, elements } = observed.result as {
        snapshotId: string;
        elements: { index: number; name: string }[];
      };
      const targets = elements.filter((el) => el.name === 'Probe B');
      expect(targets).toHaveLength(1);
      const result = await dispatch('dom.click', { snapshotId, index: targets[0].index, useRealMouse: true });
      const events: Record<string, string> = { parent: (await page.locator('pre').innerText()).trim() };
      for (const { owner, frame } of children)
        events[owner] = (await frame.locator('pre').innerText()).trim();
      const layout =
        geometry &&
        (await page.evaluate(() => {
          const el = document.querySelector('iframe')!;
          return {
            padding: getComputedStyle(el).paddingLeft,
            border: el.clientLeft,
            transform: getComputedStyle(el.assignedSlot?.parentElement ?? el.parentElement!).transform,
          };
        }));
      console.info(
        JSON.stringify({
          id,
          layout,
          frameId,
          remote: remote.length,
          commands,
          covered,
          events,
          result: result.result,
          error: result.error,
        }),
      );
      if (geometry && id !== 'F7') {
        if (id === 'F5' || slotted) expect(layout.transform).not.toBe('none');
        else expect(layout.padding).toBe('40px');
        expect(commands).toEqual(id === 'F6' ? ['mouseMoved'] : []);
        expect(Object.values(events).every((e) => !e)).toBe(true);
        expect(result.error?.code).toBe('STALE_SNAPSHOT');
        if (id === 'F6') expect(result.error?.context?.extras?.actionMayHaveExecuted).toBe(true);
      } else if (id === 'F-shadow-dual') {
        expect(result.error?.code).toBe('STALE_SNAPSHOT');
        expect(commands).toEqual([]);
        expect(Object.values(events).every((e) => !e)).toBe(true);
      } else if (id.startsWith('F3')) {
        expect(covered).toBe(true);
        expect(commands).not.toContain('mousePressed');
        expect(result.error?.code).toBe('ELEMENT_OCCLUDED');
        expect(Object.values(events).every((e) => !e)).toBe(true);
      } else {
        expect(result.result).toMatchObject({ success: true, mode: 'realMouse' });
        if (id === 'F7') expect(layout.border).toBe(4);
        expect(events.B).toBe(
          id === 'F7' ? 'mousedown:B:true click:B:true' : 'mousedown:BUTTON:true click:BUTTON:true',
        );
        expect(events.parent).toBe('');
        if (owners.includes('A')) expect(events.A).toBe('');
      }
    } finally {
      vi.unstubAllGlobals();
      await browser.close();
    }
  },
);
