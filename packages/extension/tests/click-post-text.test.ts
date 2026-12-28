// @vitest-environment jsdom
import { readTextLeaf } from '../src/lib/click-post-text.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DomActions, innerDeadlineFor, splitDiagnosis, vtxError, VtxErrorCode } from '@vortex-browser/shared';
import { ActionRouter } from '../src/lib/router.js';
import { registerDomHandlers } from '../src/handlers/dom.js';

const { cdp, resolve } = vi.hoisted(() => ({ cdp: vi.fn(), resolve: vi.fn() }));
vi.mock('../src/lib/resolve-target.js', () => ({ resolveTarget: resolve }));
vi.mock('../src/action/auto-wait.js', () => ({ waitActionable: vi.fn() }));
vi.mock('../src/adapter/page-side-loader.js', () => ({ loadPageSideModule: vi.fn() }));
vi.mock('../src/adapter/cdp.js', () => ({ cdpClickElement: cdp, clickBBox: vi.fn() }));
const router = new ActionRouter();
registerDomHandlers(router, {} as never);
const read = vi.fn();
const synthetic = vi.fn();
const evidence = { status: 'read', text: '标题', truncated: false };
const injection = { frameId: 0, documentId: 'doc', result: evidence };
const click = (args = {}, batchId?: string) => router.dispatch({ type: 'tool_request', tool: DomActions.CLICK,
  requestId: 'test', batchId, args: { readTextAfterClick: '#title', ...args } });
beforeEach(() => {
  vi.resetAllMocks();
  resolve.mockReturnValue({ selector: '#go', boundTabId: 42, boundDocumentId: 'doc' });
  cdp.mockResolvedValue({ success: true, dialogs: [{ type: 'alert', message: 'ok' }] });
  synthetic.mockResolvedValue([{ result: { result: { success: true, effect: { domMutations: 1 } } } }]);
  read.mockResolvedValue([injection]);
  vi.stubGlobal('chrome', { scripting: { executeScript: (options: chrome.scripting.ScriptInjection<unknown[], unknown>) =>
    options.target.documentIds ? read(options) : synthetic(options) } });
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); vi.unstubAllGlobals(); });

it('只交付唯一可见叶节点，按 Unicode 码点截断', () => {
  document.body.innerHTML = '<div><h2></h2><h2></h2></div>';
  const leaf = document.querySelector('h2')!;
  vi.spyOn(leaf, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 20, 10));
  const css = 'h2:first-child';
  expect(readTextLeaf('[')).toEqual({ status: 'invalid_selector' });
  expect(readTextLeaf('h1')).toEqual({ status: 'missing' });
  expect(readTextLeaf('h2')).toEqual({ status: 'ambiguous' });
  leaf.innerText = ' ';
  expect(readTextLeaf(css)).toEqual({ status: 'empty' });
  leaf.innerText = '😀'.repeat(513);
  expect(readTextLeaf(css)).toEqual({ status: 'read', text: '😀'.repeat(512), truncated: true });
  leaf.parentElement!.style.opacity = '0';
  expect(readTextLeaf(css)).toEqual({ status: 'empty' });
  leaf.parentElement!.style.opacity = '1';
  leaf.innerHTML = '<span style="opacity:0">旧标题</span>';
  expect(readTextLeaf(css)).toEqual({ status: 'unavailable' });
});

it.each(['direct', 'synthetic', 'defer', 'busy'])('%s 最终成功后只读原文档一次', async path => {
  if (path === 'defer') synthetic.mockResolvedValueOnce([{ result: { result: { deferToCdp: true } } }]);
  if (path === 'busy') cdp.mockRejectedValueOnce(vtxError(VtxErrorCode.CDP_NOT_ATTACHED, 'busy'));
  const response = await click({ useRealMouse: path === 'direct' || path === 'busy' });
  expect(response.error).toBeUndefined();
  const { value, diagnosis } = splitDiagnosis(response.result);
  expect(value).toMatchObject({ success: true, postText: evidence });
  expect(read).toHaveBeenCalledTimes(1);
  expect(read.mock.calls[0][0]).toMatchObject({ target: { tabId: 42, documentIds: ['doc'] }, args: ['#title'], world: 'ISOLATED' });
  expect(cdp).toHaveBeenCalledTimes(path === 'synthetic' ? 0 : 1);
  expect(synthetic).toHaveBeenCalledTimes(path === 'direct' ? 0 : 1);
  if (path === 'busy') {
    expect(diagnosis).toBeTruthy();
    expect(value).toMatchObject({ degraded: 'cdp-busy-synthetic', effect: { domMutations: 1 } });
  }
  if (path === 'direct') expect(value).toHaveProperty('dialogHandled.message', 'ok');
});
it('禁用、批处理、动作未知不附读', async () => {
  expect((await click({ readTextAfterClick: undefined })).result).not.toHaveProperty('postText');
  expect((await click({}, 'batch')).result).toMatchObject({ success: true });
  cdp.mockRejectedValueOnce(new Error('lost'));
  expect((await click({ useRealMouse: true })).error).toBeTruthy();
  expect(synthetic).toHaveBeenCalledTimes(2);
  expect(read).not.toHaveBeenCalled();
});
it.each([{ boundFrameId: 2 }, { boundDocumentId: undefined }])('未绑定主文档不点 %o', async fields => {
  resolve.mockReturnValue({ selector: '#go', boundTabId: 42, boundDocumentId: 'doc', ...fields });
  expect((await click()).error).toBeTruthy();
  expect(synthetic).not.toHaveBeenCalled();
});
it('拒绝新文档和注入异常，不降级再点', async () => {
  read.mockResolvedValueOnce([{ ...injection, documentId: 'other' }]).mockRejectedValueOnce(vtxError(VtxErrorCode.CDP_NOT_ATTACHED, 'gone'));
  for (let i = 0; i < 2; i++) expect((await click({ useRealMouse: true })).result).toMatchObject({ success: true, postText: { status: 'unavailable' } });
  expect(cdp).toHaveBeenCalledTimes(2);
  expect(synthetic).not.toHaveBeenCalled();
});
it.each([50, 90, 1000])('剩余 %i ms 仍保留动作回包', async left => {
  vi.useFakeTimers();
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
  cdp.mockImplementation(async () => {
    clock.mockReturnValue(innerDeadlineFor(DomActions.CLICK, undefined) - left);
    return { success: true };
  });
  read.mockImplementation(() => new Promise(resolve => setTimeout(() => resolve([injection]), 600)));
  const pending = click({ useRealMouse: true });
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(Math.min(300, left - 50));
  const response = await pending;
  await vi.advanceTimersByTimeAsync(600);
  expect(response.result).toEqual({ success: true, postText: { status: 'unavailable' } });
  expect(read).toHaveBeenCalledTimes(left === 50 ? 0 : 1);
  expect(cdp).toHaveBeenCalledTimes(1);
});
