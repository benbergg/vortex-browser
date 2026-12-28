import {expect,it,vi} from 'vitest';
import {offline,schedule} from '../src/hybrid/run.js';
import {HybridError} from '../src/hybrid/engine.js';
import {runNine} from '../src/hybrid/rebuild-nine.js';

it.each(['ok','cleanup','compare','fixture','binding'])('ordinary two-stage check: %s',async fault=>{
  const opened=vi.fn(async()=>{
    const io=offline(), timeline:Awaited<ReturnType<typeof import('../src/hybrid/browser.js').connect>>['timeline']=[];
    const observe=io.observe;
    io.observe=async()=>{const v=await observe();return {...v,image:v.size?{mimeType:'image/png',base64:'AA=='}:undefined};};
    const second=opened.mock.calls.length===2;
    if(second && fault==='binding') io.bound=async()=>false;
    return {io,timeline,owned:[],blind:async()=>{throw Error('unexpected blind');},post:()=>undefined,describe:async()=>({task:'synthetic',layout:second&&fault==='compare'?'private':'same'}),
      equalPixels:async()=>{timeline.push({at:1,stage:'pixels',pixels:{width:1,height:1,freshWidth:1,freshHeight:1,different:0,bounds:null}});return true;},
      close:async()=>{if(fault==='cleanup'||(second&&fault==='compare')) throw Error('private');}};
  });
  const verify=vi.fn(async()=>{if(fault==='fixture'&&verify.mock.calls.length===2) throw new HybridError('fixture mismatch');});
  const result=await runNine(schedule(),verify,opened);
  expect(JSON.stringify(result)).not.toContain('private');
  expect(result.passed).toBe(fault==='ok');
  expect(result.completed).toEqual([9,fault==='ok'?9:0]);
  expect(opened).toHaveBeenCalledTimes(['fixture','cleanup'].includes(fault)?1:2);
  if(fault==='compare') {
    expect(result.failure).toBe('layout changed');
    expect(result.cleanupFailed).toBe(true);
  }
});
