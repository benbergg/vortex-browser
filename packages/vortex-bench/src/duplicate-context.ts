import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { createMcpConnection, closeMcpConnection } from './runner/mcp-client.js';

const hidden = ['HXQK', 'HXVN'];
const masked = ['MZPT', 'MZRB'];
type Hit = { row: string; isTrusted: boolean };

function buttons(tree: string) {
  return tree.split('\n').filter(line => line.includes('复制此行') && /\bbutton\b/.test(line));
}

export function choose(tree: string, target: string) {
  const matches = buttons(tree).filter(line => line.match(/LOG-\d+/g)?.includes(target));
  if (matches.length === 1) return matches[0].match(/\[ref=(@[\w-]+:e\d+)\]/)?.[1];
}

export function markers(tree: string) {
  return [...hidden, ...masked].filter(token => tree.includes(token));
}

export function received(events: Hit[], target: string) {
  return events.length === 1 && events[0].row === target;
}

async function connect(prefix = '') {
  const port = process.env[prefix + 'VORTEX_PORT'];
  const id = process.env[prefix + 'VORTEX_BROWSER'];
  const POC_STAMP_FILE = process.env[prefix + 'POC_STAMP_FILE'];
  assert(port && /^\d+$/.test(port) && id && POC_STAMP_FILE);
  const stamp = readFileSync(POC_STAMP_FILE, 'utf8').trim();
  assert(stamp);
  const health = await fetch(`http://127.0.0.1:${port}/health`, { redirect: 'error', signal: AbortSignal.timeout(3000) });
  const hub = await health.json() as { status: string; browsers: { nmConnected: boolean; browserId: string; buildStamp: string }[] };
  const online = hub.browsers.filter(b => b.nmConnected);
  assert.equal(hub.status, 'ok');
  assert.equal(online.length, 1);
  assert.equal(online[0].browserId, id);
  assert.equal(online[0].buildStamp, stamp);
  const conn = await createMcpConnection({ command: process.execPath, args: ['../mcp/dist/src/server.js'],
    env: { VORTEX_PORT: port, VORTEX_BROWSER: id, VORTEX_SESSION_ID: randomUUID() } });
  async function call(name: string, args: Record<string, unknown>) {
    const response = await conn.client.callTool({ name, arguments: args });
    const text = (response.content as { text: string }[]).map(b => b.text).join('\n');
    assert(!response.isError, `${name}: ${text}`);
    return text;
  }
  return { call, conn, id, stamp };
}

const target = 'LOG-42';
async function run(mode: string, POC_OUT: string) {
  const group = mode === 'smoke' ? 'A' : process.env.POC_GROUP;
  assert(group === 'A' || group === 'B');
  const { call, conn, id, stamp } = await connect();
  try {
    const samples = mode === 'smoke' ? ['control', 'hidden'] : ['control', 'hidden', 'control&reverse', 'hidden&reverse'];
    for (const sample of samples) {
      const tab = JSON.parse(await call('vortex_tab_create', { url: 'about:blank', active: true }));
      const tabId = tab.tabId ?? tab.id;
      assert.equal(typeof tabId, 'number');
      try {
        const url = `http://localhost:5173/duplicate-context.html?${sample}`;
        await call('vortex_navigate', { tabId, url, waitUntil: 'load' });
        const tree = await call('vortex_observe', { tabId });
        writeFileSync(`${POC_OUT}/${sample}.txt`, tree);
        const ref = choose(tree, target);
        const hits = markers(tree);
        assert.equal(buttons(tree).length, 2, tree);
        const action = ref ? await call('vortex_act', { tabId, action: 'click', target: ref }) : null;
        const evidence = JSON.parse(await call('vortex_evaluate', { tabId, code: `return {
          rows: [...document.querySelectorAll('div')].map(row => row.querySelector('span:not([hidden])').textContent),
          events: JSON.parse(document.body.dataset.clicks),
          masks: [...document.querySelectorAll('.mask')].map(el => getComputedStyle(el).webkitTextSecurity),
          prefixes: [...document.querySelectorAll('[hidden]')].map(el => [getComputedStyle(el).display, el.textContent.length])
        };` }));
        const record = { group, id, stamp, sample, hits, ref, action, evidence };
        writeFileSync(`${POC_OUT}/${sample}.json`, JSON.stringify(record, null, 2));
        console.log(record);
        assert.deepEqual(evidence.masks, ['disc', 'disc']);
        const reverse = sample.includes('reverse');
        const hasPrefix = sample.startsWith('hidden');
        assert.deepEqual(evidence.rows, reverse ? ['LOG-42', 'LOG-17'] : ['LOG-17', 'LOG-42']);
        assert.deepEqual(evidence.prefixes, hasPrefix ? [['none', 80], ['none', 80]] : []);
        if (!hasPrefix || group === 'B') {
          assert.deepEqual(hits, []);
          assert(ref && action && JSON.parse(action).success === true && received(evidence.events, target));
        } else {
          assert.deepEqual(hits, hidden);
          assert(!tree.includes(target), tree);
          assert.equal(ref, undefined);
          assert.deepEqual(evidence.events, []);
        }
      } finally {
        await call('vortex_tab_close', { tabId });
      }
    }
  } finally {
    await closeMcpConnection(conn);
  }
}

export interface Trial {
  group: 'A' | 'B'; pair: number; prefix: boolean; reverse: boolean;
  calls: number; observe: number; ms: number; ok: boolean;
  trusted?: boolean; degraded: string | null; judgeMs?: number;
  ref?: string; events?: Hit[]; error?: string; tree?: string;
}

function percentile(values: number[], q: number) {
  return values.sort((a, b) => a - b)[Math.ceil(values.length * q) - 1] ?? null;
}

export function metrics(rows: Trial[]) {
  const times = rows.map(r => r.ms);
  const good = rows.filter(r => r.ok).map(r => r.ms);
  const calls = rows.reduce((sum, r) => sum + r.calls, 0);
  return { started: rows.length, successes: good.length, calls, perSuccess: good.length ? calls / good.length : null,
    first: rows.filter(r => r.ok && r.ref).length,
    observeP95: percentile(rows.map(r => r.observe), .95),
    p50: percentile(times, .5), p95: percentile(times, .95),
    successP50: percentile(good, .5), successP95: percentile(good, .95) };
}

export function compare(a: Trial[], b: Trial[], count: number) {
  const A = metrics(a), B = metrics(b);
  const comparable = a.length === count && b.length === count && new Set(a.map(r => r.pair)).size === count &&
    a.every((r, i) => r.group === 'A' && b[i].group === 'B' && r.pair === b[i].pair &&
      r.prefix === b[i].prefix && r.reverse === b[i].reverse && typeof r.trusted === 'boolean' &&
      r.trusted === b[i].trusted && r.degraded === b[i].degraded);
  const ratio = A.observeP95 > 0 && B.observeP95 > 0 ? B.observeP95 / A.observeP95 : null;
  const withinBudget = comparable && ratio !== null && ratio <= 1.1;
  const faster = comparable && B.successes >= A.successes && A.successes > 0 &&
    B.p50 < A.p50 && B.p95 < A.p95 && B.successP50 < A.successP50 && B.successP95 < A.successP95;
  return { A, B, comparable, ratio, withinBudget, faster };
}

type Session = Awaited<ReturnType<typeof connect>>;
async function trial(session: Session, tabId: number, row: Trial) {
  const { call } = session;
  const params = `dense&n=${row.pair}${row.prefix ? '&hidden' : ''}${row.reverse ? '&reverse' : ''}`;
  await call('vortex_navigate', { tabId, url: `http://localhost:5173/duplicate-context.html?${params}`, waitUntil: 'load' });
  const start = performance.now();
  try {
    row.calls++;
    try { row.tree = await call('vortex_observe', { tabId }); }
    finally { row.observe = performance.now() - start; }
    assert.equal(buttons(row.tree).length, 20);
    const tokens = row.tree.match(/HX_[A-Z]/g) ?? [];
    assert.equal(new Set(tokens).size, row.prefix && row.group === 'A' ? 20 : 0);
    assert(!row.tree.includes('MZ_'));
    row.ref = choose(row.tree, target);
    let selector = row.ref;
    if (!selector) {
      row.calls++;
      selector = JSON.parse(await call('vortex_evaluate', { tabId, code: `
        const matches = [...document.querySelectorAll('.label')].filter(el => el.innerText === 'LOG-42' && el.checkVisibility());
        return matches.length === 1 ? '#' + matches[0].parentElement.querySelector('button').id : null;` }));
      assert(selector);
    }
    row.calls++;
    const result = JSON.parse(await call('vortex_act', { tabId, action: 'click', target: selector }));
    row.degraded = result.degraded ?? null;
    assert.equal(result.success, true);
  } finally {
    const before = performance.now();
    try {
      const judge = JSON.parse(await call('vortex_evaluate', { tabId, code: `
        const labels = [...document.querySelectorAll('.label')];
        const rect = labels.find(el => el.innerText === 'LOG-42').nextElementSibling.nextElementSibling.getBoundingClientRect();
        return {events: JSON.parse(document.body.dataset.clicks), first: labels[0].innerText,
          visible: rect.top >= 0 && rect.bottom <= innerHeight,
          masked: [...document.querySelectorAll('.mask')].every(el => getComputedStyle(el).webkitTextSecurity === 'disc')};` }));
      row.events = judge.events;
      row.trusted = judge.events[0]?.isTrusted;
      assert(judge.visible && judge.masked && judge.first === (row.reverse ? 'LOG-52' : 'LOG-33'));
      assert(received(judge.events, target));
    } finally {
      const end = performance.now();
      row.ms = end - start;
      row.judgeMs = end - before;
    }
  }
  assert.equal(Boolean(row.ref), !(row.prefix && row.group === 'A'));
  row.ok = true;
}

async function paired(out: string) {
  const sessions: Session[] = [];
  const tabs: number[] = [];
  const rows: Trial[] = [];
  try {
    for (const key of ['A_', 'B_']) {
      const session = await connect(key);
      sessions.push(session);
      const tab = JSON.parse(await session.call('vortex_tab_create', { url: 'about:blank', active: true }));
      assert.equal(typeof (tab.tabId ?? tab.id), 'number');
      tabs.push(tab.tabId ?? tab.id);
    }
    assert.notEqual(sessions[0].id, sessions[1].id);
    assert.notEqual(sessions[0].stamp, sessions[1].stamp);
    writeFileSync(`${out}/instances.json`, JSON.stringify(sessions.map(({ id, stamp }) => ({ id, stamp }))));
    for (let i = -2; i < 40; i++) {
      for (const prefix of [false, true]) {
        const reverse = i % 2 !== 0;
        const ab = (Math.floor(i / 2) % 2 === 0) !== reverse;
        for (const index of (ab ? [0, 1] : [1, 0])) {
          const row: Trial = { group: index ? 'B' : 'A', pair: i, prefix, reverse,
            calls: 0, observe: 0, ms: 0, ok: false, degraded: null };
          try { await trial(sessions[index], tabs[index], row); }
          catch (err) { row.error = String(err); throw err; }
          finally {
            appendFileSync(`${out}/${i < 0 ? 'warmup' : 'trials'}.jsonl`, JSON.stringify(row) + '\n');
            if (i >= 0) rows.push(row);
          }
        }
      }
    }
  } finally {
    const stats = (prefix: boolean) => compare(rows.filter(r => r.prefix === prefix && r.group === 'A'),
      rows.filter(r => r.prefix === prefix && r.group === 'B'), 40);
    const control = stats(false), hidden = stats(true);
    if (!control.comparable || !hidden.comparable) control.faster = hidden.faster = false;
    writeFileSync(`${out}/summary.json`, JSON.stringify({ control, hidden }, null, 2));
    await Promise.all(sessions.map(async ({ conn, call }, i) => {
      try { if (tabs[i] !== undefined) await call('vortex_tab_close', { tabId: tabs[i] }); }
      finally { await closeMcpConnection(conn); }
    }));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const mode = process.argv[2];
  const out = process.env.POC_OUT;
  assert(out && (mode === 'smoke' || mode === 'check' || mode === 'paired'));
  mkdirSync(out);
  if (mode === 'paired') await paired(out);
  else await run(mode, out);
}
