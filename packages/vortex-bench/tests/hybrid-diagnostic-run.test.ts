import {it,expect} from 'vitest';
import {mkdtempSync,writeFileSync,readFileSync,mkdirSync,rmSync,readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {withDiagnostic, align, patchSource} from '../src/hybrid/diagnostic-run.js';

it.each(['normal','failure','conflict','wrong-stamp','partial'])('restores only owned changes: %s',async mode=>{
  const root=mkdtempSync(join(tmpdir(),'hybrid-'));
  const dist=join(root,'dist'),work=join(root,'work');
  for(const path of [dist,work,`${dist}/assets`]) mkdirSync(path);
  const loader=`${dist}/service-worker-loader.js`,stamp=`${dist}/build-stamp.txt`;
  writeFileSync(loader,'original');writeFileSync(stamp,'old');
  const original={loader:Buffer.from('original'),stamp:Buffer.from('old')};
  const diagnostic={loader:Buffer.from('temporary'),stamp:Buffer.from('new'),asset:'assets/background.ts-probe.js',bytes:Buffer.from('asset')};
  const seen:string[]=[];
  try {
    const result=withDiagnostic(dist,work,original,diagnostic,async expected=>{
      seen.push(expected);
      expect(readFileSync(stamp,'utf8')).toBe(expected);
      if(mode==='wrong-stamp' && seen.length===1) throw Error('not pinned');
      if(mode==='partial' && expected==='new') throw Error('not loaded');
    },async()=>{
      expect(readFileSync(loader,'utf8')).toBe('temporary');
      expect(readFileSync(`${dist}/${diagnostic.asset}`,'utf8')).toBe('asset');
      if(mode==='failure') throw Error('experiment');
      if(mode==='conflict') writeFileSync(loader,'external');
    });
    if(mode==='normal') await result; else await expect(result).rejects.toThrow();
    expect(readFileSync(loader,'utf8')).toBe(mode==='conflict'?'external':'original');
    if(mode!=='conflict') {
      expect(readFileSync(stamp,'utf8')).toBe('old');
      expect(readdirSync(`${dist}/assets`)).toEqual([]);
      expect(seen).toEqual(mode==='wrong-stamp'?['old']:['old','new','old']);
    }
  } finally {rmSync(root,{recursive:true});}
});
it('refuses ambiguous source and incomplete sequence evidence',()=>{
  expect(()=>patchSource('missing','background')).toThrow();
  const steps=[{stage:'bind',seq:1}];
  expect(align(steps,[{kind:'start',seq:1}])).toBe(false);
  expect(align(steps,[{kind:'start',seq:2},{kind:'ok',seq:2}])).toBe(false);
  expect(align(steps,[{kind:'start',seq:1},{kind:'injection-rejected',seq:1}])).toBe(true);
});
