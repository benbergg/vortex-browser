import { afterEach, expect, it, vi } from 'vitest';
import * as client from '../src/client.js';
import { handleCallTool } from '../src/server.js';

afterEach(() => { vi.restoreAllMocks(); });
const step = { action: 'click', target: '#submit' };
const fields = [{ target: '#first', value: 'a' }, { target: '#last', value: 'b' }];

it.each([
  ['vortex_act', { ...step }, 1],
  ['vortex_sequence', { steps: [step, step] }, 1],
  ['vortex_sequence', { steps: [step, step], onFailure: 'continue' }, 2],
  ['vortex_fill_form', { fields }, 2],
] as const)('exposes uncertain results in %s (%j)', async (name, args, count) => {
  const send = vi.spyOn(client, 'sendRequest').mockRejectedValueOnce(new client.RequestOutcomeUnknownError('Timeout'))
    .mockResolvedValue({ type: 'response', id: 'next', action: 'dom.fill', result: { success: true } });
  const result = await handleCallTool({ params: { name, arguments: args } });
  const text = result.content[0].text;
  expect(text).toMatch(/结果未知.*核对/);
  expect(text).not.toMatch(/wait and retry/);
  expect(send).toHaveBeenCalledTimes(count);
  if (name === 'vortex_act') expect(result.isError).toBe(true);
  if (name === 'vortex_sequence') {
    const { steps } = JSON.parse(text);
    expect(steps[0].state).toBe('failed');
    expect(steps[1].state === 'not_executed').toBe(count === 1);
  }
  if (name === 'vortex_fill_form') expect(JSON.parse(text).results).toMatchObject([{ ok: false }, { ok: true }]);
});
