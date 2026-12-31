import { expect, it, vi } from 'vitest';
import { sendRequest } from '../src/client.js';
import { handleCallTool } from '../src/server.js';

vi.mock('../src/client.js', () => ({ sendRequest: vi.fn() }));
vi.mock('../src/lib/event-store.js', () => ({ eventStore: { drain: () => [] } }));

const limit = 100_000;
const list = (length: number) =>
  Array.from({ length }, (_, id) => ({
    id,
    title: `库存记录${id}`,
    meta: { status: '正常', tags: ['现货', '华东'] },
  }));
const inventory = Array.from({ length: 1100 }, (_, i) => ({
  sku: `SKU-${String(i).padStart(4, '0')}`,
  quantity: i % 50,
  bins: ['A01', 'B02'],
  enabled: true,
}));

it.each([
  { id: 'J0', rows: list(100) },
  { id: 'J1', rows: list(900) },
  { id: 'J2', rows: list(2000) },
  { id: 'H+', rows: inventory },
])('$id complete read cost', async ({ id, rows }) => {
  expect(process.env.VORTEX_RESPONSE_SIZE_LIMIT).toBeUndefined();
  const pretty = JSON.stringify(rows, null, 2).length;
  const compact = JSON.stringify(rows).length;
  expect(pretty > limit).toBe(id !== 'J0');
  expect(compact > limit).toBe(id === 'J2');
  let calls = 0;
  let bytes = 0;
  async function read(start: number, end: number) {
    vi.mocked(sendRequest).mockResolvedValueOnce({
      action: 'js.evaluate',
      id: `read-${calls}`,
      result: rows.slice(start, end),
    });
    const resp = await handleCallTool({
      params: { name: 'vortex_evaluate', arguments: { code: `rows.slice(${start},${end})` } },
    });
    expect(resp.isError).toBeFalsy();
    calls++;
    for (const item of resp.content) if (item.type === 'text') bytes += Buffer.byteLength(item.text);
    const item = resp.content[0];
    if (item.type !== 'text') throw new Error('Expected JSON text');
    return item.text;
  }
  const first = await read(0, rows.length);
  const truncated = first.includes('[TRUNCATED:');
  expect(truncated).toBe(compact > limit);
  if (pretty <= limit) expect(first).toBe(JSON.stringify(rows, null, 2));
  const received: unknown[] = [];
  if (truncated) {
    for (let i = 0; i < rows.length; i += 100) received.push(...JSON.parse(await read(i, i + 100)));
  } else received.push(...JSON.parse(first));
  expect(received).toEqual(rows);
  expect(calls).toBe(id === 'J2' ? 21 : 1);
  console.info(
    JSON.stringify({ id, rows: rows.length, pretty, compact, first: first.length, truncated, calls, bytes }),
  );
});
