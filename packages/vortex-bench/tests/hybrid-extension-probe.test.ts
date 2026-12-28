import { afterEach, expect, it, vi } from 'vitest';
import type { NmRequest } from '@vortex-browser/shared';
import { ActionRouter } from '../../extension/src/lib/router.js';
import { registerJsHandlers } from '../../extension/src/handlers/js.js';
import { registerTabHandlers } from '../../extension/src/handlers/tab.js';
import { ExtensionProbe } from '../src/hybrid/extension-probe.js';

const fixture = 'http://127.0.0.1:5173/hybrid-locator.html';
const create: NmRequest = {type:'tool_request', tool:'tab.create', requestId:'create', sessionId:'sample', args:{url:'about:blank',active:true}};
const evaluate: NmRequest = {...create,tool:'js.evaluateAsync',requestId:'evaluate',tabId:42,args:{code:'return 17'}};
const close: NmRequest = {...evaluate,tool:'tab.close',requestId:'close',args:{tabId:42}};
const frame = {tabId:42,frameId:0,url:fixture,documentId:'private-doc'};
const reply = {type:'tool_response' as const,requestId:'create',result:{id:42}};
afterEach(()=>vi.unstubAllGlobals());

it('requires a matching creation response and ignores other tabs, sessions and child frames',async()=>{
  const probe = new ExtensionProbe('sample');
  probe.created({...create,sessionId:'sample-other'},reply);
  probe.created({...create,args:{url:fixture}},reply);
  probe.created(create,{...reply,requestId:'other'});
  probe.created(create,{...reply,error:{code:'TAB_NOT_FOUND',message:'private'}});
  probe.committed(frame);
  expect(probe.beginClose(close)).toBeUndefined();
  probe.created(create,reply);
  probe.committed({...frame,tabId:43});
  probe.committed({...frame,frameId:1});
  probe.navigationError({...frame,frameId:1});
  probe.debuggerEvent({tabId:43},'Inspector.targetCrashed');
  probe.removed(43);
  const run=vi.fn(async()=>[]);
  await probe.inject({...evaluate,sessionId:'rebuild'},42,run);
  await probe.inject(evaluate,43,run);
  await probe.inject({...evaluate,args:{frameId:1}},42,run);
  expect(run).toHaveBeenCalledTimes(3);
  expect(probe.beginClose({...close,sessionId:'rebuild'})).toBeUndefined();
  expect(probe.beginClose({...close,args:{tabId:43}})).toBeUndefined();
  expect(probe.beginClose(close)).toEqual([]);
  expect(probe.beginClose(close)).toBeUndefined();
});

it('correlates same-URL commits across real async handlers and preserves the original results',async()=>{
  const probe = new ExtensionProbe('sample');
  const router = new ActionRouter();
  registerTabHandlers(router);
  registerJsHandlers(router);
  const remove = vi.fn(async()=>probe.removed(42));
  let request = evaluate;
  const executeScript = vi.fn(({target,func,args})=>probe.inject(request,target.tabId,async()=>{
    if(request.requestId==='reject') {
      probe.committed({...frame,documentId:'private-new'});
      throw new Error('Frame with ID 0 was removed private');
    }
    const result=await func(...args);
    return [{frameId:0,documentId:request.requestId==='page'?'private-new':'private-doc',result}];
  }));
  vi.stubGlobal('chrome',{tabs:{create:async()=>({id:42}),remove},scripting:{executeScript}});
  probe.created(create,await router.dispatch(create));
  probe.committed(frame);
  expect((await router.dispatch(request)).result).toBe(17);
  request={...evaluate,requestId:'reject'};
  expect((await router.dispatch(request)).error?.message).toContain('was removed');
  request={...evaluate,requestId:'page',args:{code:"throw new Error('private')"}};
  expect((await router.dispatch(request)).error?.message).toBe('private');
  const trace=probe.beginClose(close)!;
  expect((await router.dispatch(close)).result).toEqual({success:true});
  expect(remove).toHaveBeenCalledOnce();
  expect(executeScript).toHaveBeenCalledTimes(3);
  expect(trace.map(({at,...entry})=>entry)).toEqual([
    {kind:'commit',doc:1,target:'fixture'}, {kind:'start',seq:1}, {kind:'ok',seq:1,doc:1},
    {kind:'start',seq:2}, {kind:'commit',doc:2,target:'fixture'}, {kind:'injection-rejected',seq:2},
    {kind:'start',seq:3}, {kind:'page-error',seq:3,doc:2},
  ]);
  expect(trace.every(e=>Number.isSafeInteger(e.at))).toBe(true);
  expect(JSON.stringify(trace)).not.toMatch(/private|127\.0\.0\.1|sample|return 17/);
});

it('does not conflate detach, navigation errors or child events with root crashes',()=>{
  const probe=new ExtensionProbe('sample');
  probe.created(create,reply);
  probe.committed({...frame,url:'https://private.invalid'});
  probe.navigationError(frame);
  probe.debuggerEvent({tabId:42,sessionId:'child'},'Inspector.targetCrashed');
  probe.debuggerEvent({tabId:42},'Page.frameDetached');
  probe.detached({tabId:42});
  probe.debuggerEvent({tabId:42},'Inspector.targetCrashed');
  expect(probe.beginClose(close)?.map(({at,...e})=>e)).toEqual([
    {kind:'commit',doc:1,target:'other'}, {kind:'navigation-error'}, {kind:'detach'}, {kind:'target-crashed'},
  ]);
});

it('distinguishes absent main results from page errors and keeps rejected calls unchanged',async()=>{
  const probe=new ExtensionProbe('sample');
  probe.created(create,reply);
  const empty: {frameId:number}[]=[];
  expect(await probe.inject(evaluate,42,async()=>empty)).toBe(empty);
  const reason=new Error('private');
  await expect(probe.inject(evaluate,42,async()=>{throw reason;})).rejects.toBe(reason);
  expect(probe.beginClose(close)?.map(e=>e.kind)).toEqual(['start','no-main-result','start','injection-rejected']);
});

it('releases ownership on removal and excludes late completions after cleanup',async()=>{
  const probe=new ExtensionProbe('sample');
  probe.created(create,reply);
  const run=probe.inject(evaluate,42,async()=>[]);
  const trace=probe.beginClose(close)!;
  await run;
  expect(trace.map(e=>e.kind)).toEqual(['start']);
  const other=new ExtensionProbe('rebuild');
  other.created({...create,sessionId:'rebuild'},reply);
  other.removed(42);
  expect(other.beginClose({...close,sessionId:'rebuild'})).toBeUndefined();
});
