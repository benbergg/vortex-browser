import { expect, it } from 'vitest';
import { choose, markers, received, compare, metrics, type Trial } from '../src/duplicate-context.js';

const base: Trial = { group: 'A', pair: 0, prefix: true, reverse: false, calls: 3, observe: 10, ms: 30, ok: true, trusted: false, degraded: null };
const candidate: Trial = { ...base, group: 'B', calls: 2, ms: 20 };

it('最近秩统计保留失败成本与长尾，零成功无单位成本', () => {
  const failed = { ...base, ok: false, ms: 100 };
  expect(metrics([failed]).perSuccess).toBeNull();
  expect(metrics([...Array(19).fill(base), failed])).toMatchObject({ perSuccess: 60 / 19, p95: 30 });
  expect(metrics([base, failed])).toMatchObject({ p95: 100, successP95: 30, perSuccess: 6 });
});

it('拒绝单侧降级、可信状态不同、缺测、错配与观察超预算', () => {
  expect(compare([base], [candidate], 1).faster).toBe(true);
  for (const change of [{ degraded: 'cdp-busy-synthetic' }, { trusted: true }, { trusted: undefined }, { pair: 2 }]) {
    expect(compare([base], [{ ...candidate, ...change }], 1).comparable).toBe(false);
  }
  expect(compare([base], [candidate], 40).comparable).toBe(false);
  expect(compare([base], [{ ...candidate, observe: 12 }], 1).withinBudget).toBe(false);
});

const button = (i: number, ctx: string) => `- button "复制此行" [ref=@abcd:e${i}] ctx="${ctx}"`;
const tree = [button(1, 'LOG-17'), button(2, 'LOG-42')].join('\n');

it('仅凭唯一行号选当前 ref，缺失或歧义时不猜', () => {
  expect(choose(tree, 'LOG-42')).toBe('@abcd:e2');
  expect(choose(tree, 'LOG-4')).toBeUndefined();
  expect(choose(tree.replace('LOG-17', 'LOG-42'), 'LOG-42')).toBeUndefined();
});

it('扫描整树，包括截断到 60 字的非目标行和掩码标记', () => {
  expect(markers(tree)).toEqual([]);
  expect(markers(tree.replace('LOG-17', 'HXQK'.padEnd(60, 'x')) + '\nMZPT')).toEqual(['HXQK', 'MZPT']);
});

it('按实际接收事件拒绝零击、错行及双击', () => {
  const hit = { row: 'LOG-42', isTrusted: false };
  expect(received([hit], 'LOG-42')).toBe(true);
  expect(received([], 'LOG-42')).toBe(false);
  expect(received([hit], 'LOG-17')).toBe(false);
  expect(received([hit, hit], 'LOG-42')).toBe(false);
});
