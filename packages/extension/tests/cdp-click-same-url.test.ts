import { afterEach, expect, it, vi } from 'vitest';
import { cdpClickElement } from '../src/adapter/cdp.js';
import type { DebuggerManager } from '../src/lib/debugger-manager.js';
import { getIframeOffset } from '../src/lib/iframe-offset.js';

vi.mock('../src/lib/iframe-offset.js', () => ({ getIframeOffset: vi.fn() }));
afterEach(() => vi.unstubAllGlobals());

function setup() {
  const button = {
    tagName: 'BUTTON', innerText: 'Probe B',
    getBoundingClientRect: () => ({ left: 20, top: 10, width: 40, height: 20, right: 60, bottom: 30 }),
  };
  const first = { src: 'https://example.test/child' };
  const parentDoc = { elementFromPoint: vi.fn() };
  const owner = {
    src: first.src, ownerDocument: parentDoc, isConnected: true, clientLeft: 2, clientTop: 3,
    getBoundingClientRect: () => ({ left: 200, top: 50 }),
  };
  parentDoc.elementFromPoint.mockReturnValue(owner);
  const parent = { document: parentDoc };
  const win = {
    parent, top: parent, frameElement: owner, innerWidth: 200, innerHeight: 120,
    __vortexDomResolve: {
      queryAllDeep: () => [button], isEnabled: () => true,
      deepElementFromPoint: () => button, classifyHit: () => ({ ok: true }),
    },
  };
  vi.stubGlobal('chrome', { scripting: {
    executeScript: async ({ func, args = [] }: { func: Function; args?: unknown[] }) => {
      const inject = new Function('window', `return (${String(func)})`)(win);
      return [{ result: await inject(...args) }];
    },
  } });
  vi.mocked(getIframeOffset).mockReset().mockResolvedValue({ x: 7, y: 5 });
  const sendCommand = vi.fn(async () => ({}));
  const mgr = { attach: vi.fn(), sendCommand } as unknown as DebuggerManager;
  const click = () => cdpClickElement(mgr, 1, 12, 'button', { checkFrameOwner: true });
  return { win, owner, first, parentDoc, sendCommand, click, mgr };
}

it('uses the actual second iframe content origin for hit testing, dispatch and result', async () => {
  const { click, parentDoc, sendCommand } = setup();
  await expect(click()).resolves.toMatchObject({ x: 242, y: 73, mode: 'realMouse' });
  expect(parentDoc.elementFromPoint).toHaveBeenCalledWith(242, 73);
  expect(sendCommand).toHaveBeenCalledWith(1, 'Input.dispatchMouseEvent', expect.objectContaining({ type: 'mousePressed', x: 242, y: 73 }));
  expect(getIframeOffset).not.toHaveBeenCalled();
});

it('keeps zero offsets and follows open shadow roots', async () => {
  const { click, owner, parentDoc } = setup();
  Object.assign(owner, { clientLeft: 0, clientTop: 0, getBoundingClientRect: () => ({ left: 0, top: 0 }) });
  parentDoc.elementFromPoint.mockReturnValue({ shadowRoot: { elementFromPoint: () => owner } });
  await expect(click()).resolves.toMatchObject({ x: 40, y: 20 });
  expect(getIframeOffset).not.toHaveBeenCalled();
});

it.each(['other frame', 'no hit', 'detached'] as const)('does not dispatch: %s', async reason => {
  const { click, parentDoc, owner, first, sendCommand } = setup();
  if (reason === 'detached') owner.isConnected = false;
  else parentDoc.elementFromPoint.mockReturnValue(reason === 'other frame' ? first : null);
  await expect(click()).rejects.toMatchObject({ code: reason === 'detached' ? 'STALE_SNAPSHOT' : 'ELEMENT_OCCLUDED' });
  expect(sendCommand).not.toHaveBeenCalled();
  expect(getIframeOffset).not.toHaveBeenCalled();
});

it('keeps the existing cross-origin offset path', async () => {
  const { win, click } = setup();
  Object.defineProperty(win.parent, 'document', { get() { throw new DOMException('cross origin', 'SecurityError'); } });
  await expect(click()).resolves.toMatchObject({ x: 47, y: 25 });
  expect(getIframeOffset).toHaveBeenCalledOnce();
});

it('does not check parent ownership on the main frame', async () => {
  const { mgr, parentDoc } = setup();
  vi.mocked(getIframeOffset).mockResolvedValue({ x: 0, y: 0 });
  await expect(cdpClickElement(mgr, 1, 0, 'button')).resolves.toMatchObject({ x: 40, y: 20 });
  expect(parentDoc.elementFromPoint).not.toHaveBeenCalled();
});
