import { createRequire } from 'node:module';
import { expect, it, vi } from 'vitest';
import { _resetPageSideLoader } from '../src/adapter/page-side-loader.js';
import { registerDomHandlers } from '../src/handlers/dom.js';
import { registerObserveHandlers } from '../src/handlers/observe.js';
import { getSnapshotEntry } from '../src/lib/snapshot-store.js';
import { ActionRouter } from '../src/lib/router.js';
import { stubBrowserChrome } from './helpers/chromium-chrome.js';

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH!);

it.each(['R0', 'R1', 'R2', 'R3', 'R4', 'A0', 'A1', 'A2', 'A3', 'A4', 'A5', 'H-'])(
  '%s actual receiver',
  async (id) => {
    _resetPageSideLoader();
    const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH });
    try {
      const page = await browser.newPage({ serviceWorkers: 'block' });
      await page.route('**/*', (route: { abort(): Promise<void> }) => route.abort());
      const rows = id.startsWith('R');
      const holdout = id === 'H-';
      const label = holdout ? '杭州仓' : '上海';
      await page.setContent('<main style="margin:100px"></main><pre></pre>');
      await page.evaluate(
        ({ id, rows, label, holdout }: { id: string; rows: boolean; label: string; holdout: boolean }) => {
          const main = document.querySelector('main')!;
          const log = document.querySelector('pre')!;
          const record = (owner: string, e: Event) => {
            log.textContent += `${owner}:${e.type}:${e.isTrusted} `;
          };
          if (rows) {
            if (id === 'R3')
              document.body.insertAdjacentHTML(
                'beforeend',
                '<section id="other"><button>Other</button></section>',
              );
            for (const name of ['A', 'B']) {
              const row = document.createElement('div');
              const button = document.createElement('button');
              button.textContent = ['R2', 'R3', 'R4'].includes(id) ? '删除' : name;
              for (const type of ['mousedown', 'click'])
                button.addEventListener(type, (e) => record(name, e), true);
              row.append(button);
              main.append(row);
            }
            return;
          }
          const shared = id === 'A3' || id === 'A4';
          const mount = document.createElement('section');
          if (shared || id === 'A5') document.body.append(mount);
          for (const owner of holdout ? ['B', 'A'] : id === 'A1' || shared ? ['A', 'B'] : ['A']) {
            const input = document.createElement('input');
            input.setAttribute('role', 'combobox');
            input.setAttribute('aria-label', owner === 'A' ? '发货仓' : '退货仓');
            input.value = '未选择';
            input.id = owner;
            main.append(input);
            const portal = document.createElement('div');
            const list = document.createElement('div');
            list.id = 'list-' + owner;
            list.setAttribute('role', 'listbox');
            if (id !== 'A0') input.setAttribute('aria-controls', list.id);
            portal.append(list);
            const option = document.createElement('div');
            option.setAttribute('role', 'option');
            option.textContent = label;
            if (id === 'A2') list.style.cssText = 'width:0;height:0';
            (id === 'A2' ? portal : list).append(option);
            option.addEventListener('click', (e) => {
              record(owner, e);
              input.value = label;
              option.setAttribute('aria-selected', 'true');
            });
            if (shared || id === 'A5') {
              portal.className = 'rc-select-dropdown';
              mount.append(portal);
              list.style.cssText = 'width:0;height:0';
              if (owner === 'B') list.remove();
              option.removeAttribute('role');
              option.className = 'rc-select-item-option';
              const virtual = document.createElement('div');
              virtual.append(option);
              const show = () => {
                input.setAttribute('aria-expanded', 'true');
                portal.append(virtual);
              };
              if (owner === 'B' || id === 'A5') show();
              else if (id === 'A3') input.addEventListener('click', show);
              continue;
            }
            const open = () => {
              input.setAttribute('aria-expanded', 'true');
              document.body.append(portal);
            };
            input.setAttribute('aria-expanded', 'false');
            input.addEventListener('click', open);
            if (id !== 'A1' || owner === 'B') open();
          }
        },
        { id, rows, label, holdout },
      );
      if (id === 'A3' || id === 'A4') {
        expect(await page.locator('section [role=listbox]').count()).toBe(1);
        expect(await page.locator('section > div:first-child .rc-select-item-option').count()).toBe(0);
        expect(await page.locator('section > div:last-child .rc-select-item-option').isVisible()).toBe(true);
      }
      const session = await page.context().newCDPSession(page);
      const commands: string[] = [];
      const sendCommand = vi.fn((_tab: number, method: string, params: { type: string }) => {
        if (method === 'Input.dispatchMouseEvent') commands.push(params.type);
        return session.send(method, params);
      });
      stubBrowserChrome(page);
      // The test bridge resolves source paths, not the extension's output aliases.
      const inject = chrome.scripting.executeScript;
      chrome.scripting.executeScript = new Proxy(inject, {
        apply(target, receiver, [request]) {
          if (request.files)
            request.files = request.files.map((file: string) =>
              file.replace('page-side/commit-aria-select.js', 'page-side/commit-drivers/aria-select.js'),
            );
          return Reflect.apply(target, receiver, [request]);
        },
      });
      const router = new ActionRouter();
      registerObserveHandlers(router, undefined!);
      registerDomHandlers(router, { attach: vi.fn(), sendCommand } as Parameters<
        typeof registerDomHandlers
      >[1]);
      let seq = 0;
      const dispatch = (tool: string, args: Record<string, unknown>) =>
        router.dispatch({ type: 'tool_request', tool, args, requestId: `${id}-${tool}-${seq++}`, tabId: 42 });
      const observed = await dispatch('observe.snapshot', { includeAX: false });
      expect(observed.error).toBeUndefined();
      const { snapshotId, elements } = observed.result as {
        snapshotId: string;
        elements: { index: number; name: string }[];
      };
      const repeat = ['R2', 'R3', 'R4'].includes(id);
      const targets = elements.filter((el) => el.name === (repeat ? '删除' : rows ? 'A' : '发货仓'));
      expect(targets, JSON.stringify(elements)).toHaveLength(repeat ? 2 : 1);
      const index = targets[0].index;
      const selector = getSnapshotEntry(snapshotId)!.elements.find((el) => el.index === index)!.selector;
      const values = () =>
        page.evaluate(() => Array.from(document.querySelectorAll('input'), (el) => [el.id, el.value]));
      const before = await values();
      let originalOnly: boolean | undefined;
      if (repeat) {
        const first = await page.locator('main button').first().elementHandle();
        expect(await first.evaluate((node: Element, sel: string) => node.matches(sel), selector)).toBe(true);
        if (id === 'R4')
          await page.evaluate(() => {
            const copy = document.querySelector('main > div')!.cloneNode(true) as HTMLElement;
            for (const event of ['mousedown', 'click'])
              copy.addEventListener(
                event,
                () => {
                  document.querySelector('pre')!.textContent += `clone:${event} `;
                },
                true,
              );
            document.querySelector('main')!.append(copy);
          });
        const second = await dispatch('observe.snapshot', {
          includeAX: false,
          ...(id === 'R3' ? { target: '#other' } : {}),
        });
        expect(second.error).toBeUndefined();
        expect((second.result as { snapshotId: string }).snapshotId).not.toBe(snapshotId);
        if (id === 'R3')
          await page.evaluate(() => {
            const main = document.querySelector('main')!;
            main.prepend(main.lastElementChild!);
          });
        originalOnly = await first.evaluate(
          (node: Element, sel: string) =>
            document.querySelectorAll(sel).length === 1 && document.querySelector(sel) === node,
          selector,
        );
      } else if (rows) {
        expect(await page.locator(selector).allTextContents()).toEqual(['A']);
        if (id === 'R1')
          await page.evaluate(() => {
            const m = document.querySelector('main')!;
            m.prepend(m.lastElementChild!);
          });
        expect(await page.locator('main > div:first-child > button').allTextContents()).toEqual([
          id === 'R1' ? 'B' : 'A',
        ]);
      }
      const result = rows
        ? await dispatch('dom.click', { snapshotId, index, useRealMouse: true })
        : await dispatch('dom.commit', {
            snapshotId,
            index,
            kind: 'aria-select',
            value: label,
            timeout: 1500,
          });
      const events = (await page.locator('pre').innerText()).trim();
      const after = await values();
      console.info(
        JSON.stringify({
          id,
          selector,
          originalOnly,
          before,
          after,
          events,
          commands,
          result: result.result,
          error: result.error,
        }),
      );
      if (repeat) expect(originalOnly).toBe(true);
      if (id === 'A4') {
        expect(events).toBe('');
        expect(after).toEqual(before);
        expect(result.error?.code).toBe('COMMIT_FAILED');
        return;
      }
      if (id === 'A3') expect(await page.locator('#A').getAttribute('aria-expanded')).toBe('true');
      if (id === 'R1' && result.error?.code === 'STALE_SNAPSHOT') {
        expect(events).toBe('');
        expect(commands).not.toContain('mousePressed');
        return;
      }
      expect(result.error).toBeUndefined();
      expect(result.result).toMatchObject({ success: true });
      if (rows) {
        expect(commands).toContain('mousePressed');
        expect(events).toBe('A:mousedown:true A:click:true');
      } else {
        expect(events).toMatch(/^A:click:(true|false)$/);
        expect(after).toEqual(before.map(([key, value]: string[]) => [key, key === 'A' ? label : value]));
      }
    } finally {
      vi.unstubAllGlobals();
      await browser.close();
    }
  },
);
