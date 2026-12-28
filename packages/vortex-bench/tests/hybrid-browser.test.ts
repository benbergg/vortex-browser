import { it, expect, vi, afterEach } from "vitest";
import { createServer } from "node:http";
import { runInNewContext } from 'node:vm';
import { once } from "node:events";
import { createRequire } from "node:module";
import { EventStore } from "../../mcp/dist/src/lib/event-store.js";
import { connect, currentChrome } from "../src/hybrid/browser.js";
import { modeOf, execute } from "../src/hybrid/run.js";
import { createMcpConnection, closeMcpConnection } from "../src/runner/mcp-client.js";
import { writeFile, readFile } from "node:fs/promises";
vi.mock("node:fs/promises", () => ({ writeFile: vi.fn(), readFile: vi.fn() }));
vi.mock("../src/runner/mcp-client.js", () => ({ createMcpConnection: vi.fn(), closeMcpConnection: vi.fn() }));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});
import {
  isolated,
  calibration,
  guard,
  experiments,
} from "../src/hybrid/browser.js";
import { trial, css, png } from "../src/hybrid/engine.js";
import { offline, schedule, controls } from "../src/hybrid/run.js";
const job = schedule()[0];
const chrome = { label: "Google Chrome", nmConnected: true, browserId: "full-id" };
it("requires current alone and a single matching Chrome", () => {
  expect(modeOf(["--current"])).toBe("current");
  for (const flag of ["--live", "--browser"]) expect(() => modeOf([flag, "--current"])).toThrow();
  expect(currentChrome([chrome])).toBe(chrome.browserId);
  for (const list of [[], [chrome, chrome], ...["Edge", ""].map(label => [{ ...chrome, label }])])
    expect(() => currentChrome(list)).toThrow();
  expect(() => currentChrome([chrome], "full")).toThrow();
});
function mockSession(fault: string, failure?: string) {
  vi.stubEnv("VORTEX_BROWSER", undefined);
  vi.stubEnv("VORTEX_PORT", "6800");
  let captured = false, initialized = false, ready = false, nextTab = 42, returned = false;
  vi.stubGlobal("fetch", async () => Response.json({ status: "ok", browsers: [
    { ...chrome, browserId: captured && fault === "instance" ? "changed" : chrome.browserId },
  ] }));
  const base = { doc: "one", url: "http://127.0.0.1:5173/hybrid-locator.html", tabVisible: true,
    changes: 0, scale: 1, viewport: [800, 600], root: [], rect: [] };
  const data = Buffer.alloc(510000);
  Buffer.from("89504e470d0a1a0a0000000d49484452", "hex").copy(data);
  data.writeUInt32BE(800, 16); data.writeUInt32BE(fault === "startup" ? 560 : 600, 20);
  const callTool = vi.fn(async ({ name, arguments: args }) => {
    if (name === "vortex_act") return { isError: true, content: [{ type: "text", text: `[${fault}]` }] };
    if (name === "vortex_screenshot") {
      captured = true;
      return { content: [ { type: "text", text: "events" },
        ...(fault === "missing" ? [] : [{ type: "image", mimeType: "image/png", data: data.toString("base64") }]),
        ...(fault === "file" ? [{ type: "text", text: '{"savedTo":"never.png"}' }] : []) ] };
    }
    if (name === "vortex_observe") {
      if (fault === "startup" && !initialized) base.viewport = [800, 560];
      if (fault === "resize" && ready) base.viewport = [800, 540];
      initialized = true;
      return { content: [{ type: "text", text:
        `SnapshotId: ${ready ? "stub" : "discard"}\nURL: ${base.url}\n- button [ref=@stub:e7]\n- textbox [ref=@stub:e8]` }] };
    }
    const code = args.code ?? "";
    if (fault === "denied" && captured && code.includes(".bind("))
      return { isError: true, content: [{ type: "text", text: `Error ${failure} private details\nHint: Cannot access` }] };
    if (code.includes(".reset(")) ready = true;
    if (name === 'vortex_tab_close' && fault === 'diagnostic') return {content:[{type:'text',text:JSON.stringify({success:true,hybridTrace:[{at:1,kind:'start',seq:1}]})}]};
    if (name === "vortex_tab_close" && fault === "cleanup") return { isError: true, content: [] };
    if (name === "vortex_tab_close") returned = true;
    if (nextTab === 44 && code.includes(".bind(")) {
      const n = returned ? 2 : 1;
      const state = { ...base, tabVisible: n === 2 || fault === "visible",
        changes: fault === "extra" ? n + 2 : fault === "visible" ? 0 : n, doc: fault === "reloaded" ? "two" : base.doc };
      return { content: [{ type: "text", text: JSON.stringify(state) }] };
    }
    const value = name === "vortex_tab_create" ? { tabId: nextTab++ } : code.includes(".reset(") ? { base } :
      code.includes(".public(") ? { version: "v" } : code.includes(".bind(") ? {
        ...base, changes: captured && fault === "switch" ? 2 : 0,
        doc: captured && fault === "doc" ? "two" : base.doc,
      } : {};
    return { content: [{ type: "text", text: JSON.stringify(value) }] };
  });
  let reads = 0;
  const readResource = vi.fn(async ({ uri }: { uri: string }) => {
    if (uri === 'hybrid://frame/42') return { contents: [{uri, text: JSON.stringify(fault === 'missingFrame' ?
      {target:'missing', error:null, completed:[]} : {target:'fixture', error:false, completed:[]})}] };
    const id = Number(uri.split("/").pop());
    const active = id === 43 || nextTab === 43 || returned || fault === "inactive";
    reads++;
    const activations = fault === "duplicate" || fault === "cleanup" ? 2 : fault === "absent" ? 0 :
      (returned && fault !== "no-return") || (captured && fault === "reactivated") ||
      (fault === "pre" && ready && reads === 3) || (fault === "dispatch" && captured && reads === 6) ? 2 : 1;
    const windowId = fault === "window" && id === 43 ? 2 : 1;
    return { contents: [{ uri, text: JSON.stringify({ id, active, windowId, activations }) }] };
  });
  vi.mocked(createMcpConnection).mockResolvedValue({ client: { callTool, readResource } } as unknown as Awaited<ReturnType<typeof createMcpConnection>>);
  return callTool;
}
it.each(["startup", "resize"])("binds only after initialization and rejects later resize: %s", async fault => {
  const calls = mockSession(fault);
  const session = await connect("unused", undefined, true);
  await session.io.reset(experiments()[0]);
  const view = session.io.observe();
  if (fault === "startup") {
    await expect(view).resolves.toMatchObject({ viewport: [800, 560] });
    expect(calls.mock.calls.find(([a]) => a.name === "vortex_screenshot")?.[0].arguments.snapshotId).toBe("stub");
  } else {
    await expect(view).rejects.toThrow("fixture binding changed: viewport");
    expect(calls.mock.calls.some(([a]) => a.name === "vortex_screenshot")).toBe(false);
  }
});
it.each(["marks", "append", "calibrate"])("forces inline before %s", async fault => {
  const call = mockSession("missing");
  const session = await connect("unused", undefined, true);
  await session.io.reset(experiments().find(item => item.fault === fault)!);
  await expect(session.io.observe()).rejects.toThrow("inline PNG");
  expect(call.mock.calls.at(-1)?.[0]).toMatchObject({
    name: "vortex_screenshot", arguments: { tabId: 42, returnMode: "inline",
      ...(fault === "marks" && { marks: true, snapshotId: "stub" }) },
  });
  expect(writeFile).not.toHaveBeenCalled();
  expect(readFile).not.toHaveBeenCalled();
});
it("reads only the selected main frame and redacts navigation targets", async () => {
  const { frameEvidence } = await import("../src/hybrid/switch-probe.mjs");
  const url = "http://127.0.0.1:5173/hybrid-locator.html";
  const send = vi.fn(async () => ({ result: [{ frameId: 2, url: "private" }, { frameId: 0, errorOccurred: false, url }] }));
  const store = new EventStore();
  const event = {event:'page.navigated', browserId:'one', timestamp:Date.now(), level:'notice' as const};
  store.ingest({...event,tabId:42,data:{url:'private'}});
  store.ingest({...event,tabId:43,data:{url}});
  expect(await frameEvidence(42, send, 6800, store, 'one')).toEqual({ target: 'fixture', error: false, completed: ['other'] });
  expect(send).toHaveBeenCalledWith('frames.list', {}, 6800, 42, 5000, undefined, undefined, true);
  expect(store.listSubscriptions()).toEqual([]);
  expect(await frameEvidence(43, send, 6800, store, 'one')).toMatchObject({completed:['fixture']});
  send.mockResolvedValueOnce({ result: [] });
  expect(await frameEvidence(42, send, 6800, store, 'one')).toMatchObject({ target: 'missing', error: null });
});
it('keeps the normal postcheck after frame reads and never saves probe images', async () => {
  const calls = mockSession('denied', '[JS_EXECUTION_ERROR]: Frame with ID 0 was removed');
  const trace = vi.fn();
  const session = await connect('unused', undefined, true, trace);
  await session.io.reset({scene:'editor',group:'C',round:1,seed:0});
  await expect(session.io.observe()).rejects.toThrow('before.postcheck frame-removed');
  expect(trace.mock.calls.map(([stage])=>stage)).toEqual(['pre','post']);
  expect(calls.mock.calls.filter(([c])=>c.name==='vortex_screenshot')).toHaveLength(1);
  expect(writeFile).not.toHaveBeenCalled();
  await session.close();
});
it("stops before screenshot on missing probe frame without writing page data", async () => {
  const calls = mockSession('missingFrame');
  const trace = vi.fn();
  const session = await connect('unused', undefined, true, trace);
  await session.io.reset({scene:'editor',group:'C',round:1,seed:0});
  await expect(session.io.observe()).rejects.toThrow('main frame mismatch');
  expect(trace).toHaveBeenCalledWith('pre', {target:'missing',error:null,completed:[]});
  expect(calls.mock.calls.some(([c])=>c.name==='vortex_screenshot')).toBe(false);
  expect(writeFile).not.toHaveBeenCalled();
  await session.close();
});
it("uses a params-only read without adopting the other tab", async () => {
  const { readTab } = await import("../src/hybrid/switch-probe.mjs");
  let current = 43;
  const send = vi.fn(async (action, params, port, tabId) => {
    const wire = JSON.parse(JSON.stringify({ action, params, tabId }));
    if (wire.tabId != null) current = wire.tabId;
    expect(wire).toEqual({ action: "tab.getInfo", params: { tabId: 42 } });
    return { result: { id: 42, windowId: 1, active: false, title: "private", url: "private" } };
  });
  expect(await readTab("hybrid://tab/42", send, 6800)).toEqual({ id: 42, windowId: 1, active: false });
  expect(send).toHaveBeenCalledWith("tab.getInfo", { tabId: 42 }, 6800, undefined, 5000, undefined, undefined, true);
  expect(current).toBe(43);
});
it("handshakes over restricted stdio without a browser connection", async () => {
  const real = await vi.importActual<typeof import("../src/runner/mcp-client.js")>("../src/runner/mcp-client.js");
  const conn = await real.createMcpConnection({ command: process.execPath,
    args: ["--permission", "--allow-fs-read=*", "src/hybrid/switch-probe.mjs"], env: { VORTEX_PORT: "1" } });
  try {
    expect(conn.client.getServerCapabilities()?.resources).toBeDefined();
    await expect(conn.client.readResource({ uri: "hybrid://tab/42" })).rejects.toThrow();
  } finally { await real.closeMcpConnection(conn); }
});
it.each(["window", "inactive"])("rejects unexpected Chrome state: %s", async fault => {
  mockSession(fault);
  const session = await connect("unused", undefined, true);
  await expect(session.switchCheck()).rejects.toThrow("Chrome switch mismatch");
  expect(session.switchEvidence).toEqual([]);
  await session.close();
});
it("never queries a tab removed from the owned set", async () => {
  mockSession("ok");
  const session = await connect("unused", undefined, true);
  session.owned.pop();
  await expect(session.switchCheck()).rejects.toThrow("unowned tab");
  expect(session.activity.map(s => s.stage)).toEqual(["initial"]);
  await session.close();
});
it.each(["ok", "visible", "extra", "reloaded"])("isolates switch evidence: %s", async fault => {
  const calls = mockSession(fault);
  const session = await connect("unused", undefined, true);
  if (fault === "ok" || fault === "visible") {
    await expect(session.switchCheck()).resolves.toMatchObject({ away: "inactive", back: "reactivated", blocked: true });
    expect(session.activity.slice(-3).map(s => s.active)).toEqual([false, true, true]);
    expect(modeOf(["--current", "--switch-only"])).toBe("switch");
    expect(() => modeOf(["--live", "--switch-only"])).toThrow();
  } else {
    await expect(session.switchCheck()).rejects.toThrow("switch not observed");
  }
  expect(session.switchEvidence[0]).toMatchObject({ visible: fault === "visible",
    changes: fault === "extra" ? 3 : fault === "visible" ? 0 : 1, sameDoc: fault !== "reloaded", sameUrl: true });
  await session.close();
  const requests = calls.mock.calls.map(([r]) => r);
  expect(requests.filter(r => r.name === "vortex_tab_close").map(r => r.arguments.tabId)).toEqual([43, 42]);
  expect(requests.some(r => /screenshot|mouse_click|_act$|tab_list/.test(r.name))).toBe(false);
  expect(requests.filter(r => r.name === "vortex_tab_create")).toHaveLength(2);
});
it("retains startup failure and unclosed owned ID when cleanup fails", async () => {
  mockSession("cleanup");
  await expect(connect("unused", undefined, true)).rejects.toMatchObject({ message: "activation mismatch", remainingTabs: [42] });
});
it.each(["absent", "duplicate", "no-return"])("rejects invalid activation history: %s", async fault => {
  mockSession(fault);
  if (fault !== "no-return") return expect(connect("unused", undefined, true)).rejects.toThrow("activation");
  const s = await connect("unused", undefined, true);
  await expect(s.switchCheck()).rejects.toThrow("activation");
  await s.close();
});
it.each([
  { name:'identical', width:3, changes:[], different:0, bounds:null },
  { name:'multiple channels of one pixel', width:3, changes:[4,5,6], different:1, bounds:[1,0,1,0] },
  { name:'alpha and last pixel', width:3, changes:[3,23], different:2, bounds:[0,0,2,1] },
  { name:'dimensions', width:2, changes:[], different:null, bounds:null },
])('compares decoded RGBA: $name', async ({width,changes,different,bounds}) => {
  const calls = mockSession('ok');
  const session = await connect('unused', undefined, true);
  await session.io.reset(job);
  const original = calls.getMockImplementation()!;
  const decoded: string[] = [];
  class Image {
    src = ''; naturalWidth = 3; naturalHeight = 2;
    async decode() {
      decoded.push(this.src);
      if(this.src.endsWith(',Qg==')) this.naturalWidth = width;
    }
  }
  const document = {createElement(tag:string) {
    expect(tag).toBe('canvas');
    let image:Image;
    return { getContext:()=>({
      drawImage(img:Image) {image=img;},
      getImageData(_x:number,_y:number,w:number,h:number) {
        const data = new Uint8ClampedArray(w*h*4);
        if(image.src.endsWith(',Qg==')) for(const i of changes) data[i]=1;
        return {width:w,height:h,data};
      },
    }) };
  }};
  calls.mockClear();
  calls.mockImplementation(async request=>{
    const code=request.arguments.code;
    if(request.name !== 'vortex_evaluate' || !code.includes('new Image()')) return original(request);
    const result=await runInNewContext(`(async()=>{${code}})()`,{Image,document,
      location:{href:'http://127.0.0.1:5173/hybrid-locator.html'},window:{hybrid:{bind:()=>({doc:'one'})}}});
    return {content:[{type:'text',text:JSON.stringify(result)}]};
  });
  const image={mimeType:'image/png',base64:'QQ=='};
  expect(await session.equalPixels(image,{...image,base64:'Qg=='})).toBe(different===0);
  expect(decoded).toEqual(['data:image/png;base64,QQ==','data:image/png;base64,Qg==']);
  expect(calls.mock.calls.map(([r])=>r.name)).toEqual(Array(3).fill('vortex_evaluate'));
  expect(session.timeline.at(-1)).toEqual({at:expect.any(Number),stage:'pixels',pixels:{width:3,height:2,freshWidth:width,freshHeight:2,different,bounds}});
  expect(writeFile).not.toHaveBeenCalled();
  await session.close();
});
it.each(['true','"true"','null','{"different":0,"private":"secret"}','undefined',
  '{"width":3,"height":2,"freshWidth":2,"freshHeight":2,"different":0,"bounds":null}',
  '{"width":3,"height":2,"freshWidth":3,"freshHeight":2,"different":1,"bounds":[0,0,3,1]}'])('rejects malformed pixel response %s',async text=>{
  const calls=mockSession('ok');
  const session=await connect('unused',undefined,true);
  await session.io.reset(job);
  const original=calls.getMockImplementation()!;
  calls.mockImplementation(async request=>request.name === 'vortex_evaluate' && request.arguments.code.includes('new Image()') ? {content:[{type:'text',text}]} : original(request));
  const image={mimeType:'image/png',base64:'QQ=='};
  await expect(session.equalPixels(image,image)).rejects.toThrow('invalid pixel result');
  expect(JSON.stringify(session.timeline)).not.toContain('secret');
  await session.close();
});
it('pins diagnostic identity and collects close evidence without extra requests',async()=>{
  const calls=mockSession('diagnostic');
  const diagnostic={sessionId:'hybrid-test',entries:[]};
  const s=await connect('unused',undefined,true,vi.fn(),diagnostic);
  expect(vi.mocked(createMcpConnection).mock.calls[0][0].env?.VORTEX_SESSION_ID).toBe('hybrid-test');
  await s.io.reset(job);
  await s.close();
  expect(diagnostic.entries).toEqual([{at:1,kind:'start',seq:1}]);
  expect(s.timeline.filter(e=>e.seq).map(e=>e.seq)).toEqual([1,2]);
  expect(calls.mock.calls.at(-1)?.[0].name).toBe('vortex_tab_close');
});
it.each([0, 1, 2])('traces binding reads without extra requests, failure at %i', async failAt => {
  const calls = mockSession('ok');
  const session = await connect('unused', undefined, true);
  await session.io.reset({scene:'editor',group:'A',round:1,seed:0});
  const view = await session.io.observe();
  const original = calls.getMockImplementation()!;
  calls.mockClear();
  calls.mockImplementation(async request => {
    if (calls.mock.calls.length === failAt) return {isError:true, content:[{type:'text',text:'Error [JS_EXECUTION_ERROR]: Frame with ID 0 was removed private details'}]};
    return original(request);
  });
  const stages = ['bound.baseline','bound.dispatch'].slice(0, failAt || 2);
  if (failAt) await expect(session.io.bound(view)).rejects.toThrow(`vortex_evaluate ${stages[failAt-1]} frame-removed`);
  else await expect(session.io.bound(view)).resolves.toBe(true);
  expect(calls.mock.calls.map(([r])=>r.name)).toEqual(stages.map(()=> 'vortex_evaluate'));
  const reads = session.timeline.filter(e=>e.stage.startsWith('bound.'));
  expect(reads).toEqual(stages.map((stage,i)=>({stage,at:expect.any(Number),ms:expect.any(Number),result:i+1===failAt?'frame-removed':'ok'})));
  expect(reads.every(e=>e.ms! >= 0)).toBe(true);
  await session.close();
});
it.each(["pre", "dispatch", "reactivated"])("blocks at %s without replay", async fault => {
  const calls = mockSession(fault);
  const s = await connect("unused", undefined, true);
  const j = experiments()[0];
  await s.io.reset(j);
  if (fault === "dispatch") {
    const view = await s.io.observe();
    await expect(s.io.bound(view)).rejects.toThrow("reactivated");
  } else {
    await expect(s.io.observe()).rejects.toThrow("reactivated");
    expect(writeFile).not.toHaveBeenCalled();
  }
  expect(calls.mock.calls.filter(([a]) => a.name === "vortex_screenshot")).toHaveLength(fault === "pre" ? 0 : 1);
  await s.close();
});
it("consumes only matching activations, latches unscoped disconnect before activation", async () => {
  const { activationReader } = await import("../src/hybrid/switch-probe.mjs");
  const store = new EventStore();
  const read = activationReader(store, chrome.browserId);
  const event = { event: "user.switched_tab", browserId: chrome.browserId, tabId: 42,
    timestamp: Date.now(), level: "urgent" as const, data: { windowId: 1 } };
  store.ingest({ ...event, tabId: 43 });
  store.ingest({ ...event, unowned: true });
  expect(read(42, 1)).toBe(1);
  expect(store.listSubscriptions()).toEqual([]);
  expect(read(43, 1)).toBe(1);
  store.ingest(event);
  expect(read(42, 1)).toBe(2);
  for (const bad of [{ ...event, unowned: true }, { ...event, browserId: "other" }, { ...event, data: { windowId: 4 } }]) {
    store.ingest(bad);
    expect(() => read(42, 1)).toThrow();
  }
  store.ingest(event);
  store.ingest({ event: "extension.disconnected", level: "urgent", timestamp: Date.now(), data: {} });
  expect(() => read(42, 1)).toThrow("disconnected");
  expect(() => read(42, 1)).toThrow("disconnected");
  expect(store.listSubscriptions()).toEqual([]);
});
it("does not serve stdio if the server bypassed the client hook", async () => {
  const real = await vi.importActual<typeof import("../src/runner/mcp-client.js")>("../src/runner/mcp-client.js");
  await expect(real.createMcpConnection({ command: process.execPath,
    args: ["--permission", "--allow-fs-read=*", "--import", "../mcp/dist/src/server.js", "src/hybrid/switch-probe.mjs"],
    env: { VORTEX_PORT: "1" } })).rejects.toThrow();
});
it.each(["connected", "closed", "first-close", "isolated-stages"])("restricted real tool transport: %s", async mode => {
  const real = await vi.importActual<typeof import("../src/runner/mcp-client.js")>("../src/runner/mcp-client.js");
  const { WebSocketServer } = createRequire(new URL("../../mcp/package.json", import.meta.url))("ws") as typeof import("../../mcp/node_modules/ws");
  const server = createServer((_req, res) => res.end(JSON.stringify({ status: "ok", browsers: [chrome] })));
  const ws = new WebSocketServer({ server });
  let connections = 0;
  const hellos: {sessionId:string; preferBrowser:string}[] = [];
  const actions: string[] = [];
  ws.on("connection", socket => {
    connections++;
    socket.on("message", data => {
      const req = JSON.parse(data.toString());
      if (req.type === "hello") {
        hellos.push({sessionId:req.sessionId, preferBrowser:req.preferBrowser});
        return socket.send(JSON.stringify({ type: "welcome", wireVersion: req.wireVersion }));
      }
      actions.push(req.action);
      if (mode === "first-close") return socket.close();
      if (req.action === "tab.create") socket.send(JSON.stringify({ event: "user.switched_tab", timestamp: Date.now(),
        level: "urgent", tabId: 42, browserId: chrome.browserId, data: { windowId: 1 }, unowned: true }));
      socket.send(JSON.stringify({ id: req.id, result: { id: 42, tabId: 42, windowId: 1, active: true } }));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("loopback");
  let conn;
  try {
    if (mode === 'isolated-stages') {
      vi.stubEnv('VORTEX_PORT', String(address.port));
      vi.stubEnv('VORTEX_BROWSER', chrome.browserId);
      vi.stubEnv('VORTEX_SESSION_ID', 'parent');
      for (const stage of ['sample', 'rebuild']) {
        vi.mocked(createMcpConnection).mockImplementationOnce(real.createMcpConnection);
        vi.mocked(closeMcpConnection).mockImplementationOnce(real.closeMcpConnection);
        const session = await connect(stage, undefined, true);
        await session.close();
      }
      expect(hellos.map(h=>h.preferBrowser)).toEqual([chrome.browserId, chrome.browserId]);
      expect(new Set(hellos.map(h=>h.sessionId)).size).toBe(2);
      expect(hellos.every(h=>h.sessionId && h.sessionId !== 'parent')).toBe(true);
      expect(process.env.VORTEX_SESSION_ID).toBe('parent');
      expect(actions).toEqual(['tab.create','tab.getInfo','tab.close','tab.create','tab.getInfo','tab.close']);
      return;
    }
    conn = await real.createMcpConnection({ command: process.execPath,
      args: ["--permission", "--allow-fs-read=*", "src/hybrid/switch-probe.mjs"],
      env: { VORTEX_PORT: String(address.port), VORTEX_BROWSER: chrome.browserId } });
    const create = () => conn!.client.callTool({ name: "vortex_tab_create", arguments: { active: true, url: "about:blank" } });
    const first = await create();
    if (mode === "first-close") {
      expect(first.isError).toBe(true);
      expect((await create()).isError).toBe(true);
      expect(actions).toEqual(["tab.create"]);
    } else {
      expect(first.isError).not.toBe(true);
      const evidence = await conn.client.readResource({ uri: "hybrid://tab/42" });
      if (mode === "closed") {
        const [socket] = ws.clients;
        socket.close();
        await once(socket, "close");
      }
      for (const [name, args] of [["vortex_screenshot", { returnMode: "inline" }],
        ["vortex_mouse_click", { x: 4, y: 5, coordSpace: "viewport" }]] as const) {
        const result = await conn.client.callTool({ name, arguments: { tabId: 42, ...args } });
        if (mode === "closed") expect(result.isError).toBe(true);
      }
      expect(actions.slice(0, 2)).toEqual(["tab.create", "tab.getInfo"]);
      expect(actions.slice(2)).toEqual(mode === "closed" ? [] : [expect.stringMatching(/capture|screenshot/i), "mouse.click"]);
      expect(JSON.parse(String(evidence.contents[0].text)).activations).toBe(1);
    }
    expect(connections).toBe(1);
  } finally {
    if (conn) await real.closeMcpConnection(conn);
    for (const s of ws.clients) s.terminate();
    ws.close(); server.close();
  }
}, 12000);
it("does not retry unrestricted on permission failure", async () => {
  mockSession("");
  vi.mocked(createMcpConnection).mockRejectedValueOnce(new Error("permission"));
  await expect(connect("unused", undefined, true)).rejects.toThrow("permission");
  expect(createMcpConnection).toHaveBeenCalledTimes(1);
});
it.each([
  ["PERMISSION_DENIED", "Cannot access contents of url", "contents-unknown"],
  ["PERMISSION_DENIED", "Cannot access contents of url \"http://127.0.0.1:5173/hybrid-locator.html\". Extension manifest must request permission to access this host.", "contents-fixture"],
  ["PERMISSION_DENIED", "Cannot access contents of url 'about:blank'", "contents-blank"],
  ["PERMISSION_DENIED", "Cannot access contents of url \"http://127.0.0.1:5173/hybrid-locator.html?private\"", "contents-other"],
  ["PERMISSION_DENIED", "Cannot access a chrome:// URL", "restricted-scheme"],
  ["PERMISSION_DENIED", "Missing host permission for the tab", "host-permission"],
  ["PERMISSION_DENIED", "Cannot access 'private' before initialization", "script-initialization"],
  ["TIMEOUT", "private timeout details", "timeout"],
  ["JS_EXECUTION_ERROR", "Execution context was destroyed", "context-lost"],
  ["JS_EXECUTION_ERROR", "Frame with ID 0 was removed", "frame-removed"],
  ["JS_EXECUTION_ERROR", "fixture", "fixture-mismatch"],
  ["JS_EXECUTION_ERROR", "TypeError: failed", "script-error"],
  ["JS_EXECUTION_ERROR", "unrecognized", "unknown"],
])("reports only safe postcheck diagnostics: %s %s", async (code, message, reason) => {
  const calls = mockSession("denied", `[${code}]: ${message}`);
  const session = await connect("unused", undefined, true);
  const tab = experiments().find(j => j.fault === "tab")!;
  const rows = await execute([tab, tab], session.io);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ stop: true, sent: false, missing: "observe",
    error: code === "TIMEOUT" ? expect.stringMatching(/^TIMEOUT vortex_evaluate before\.postcheck \d+ms$/) : `${code} vortex_evaluate before.postcheck ${reason}` });
  expect(calls.mock.calls.at(-1)?.[0].name).toBe("vortex_evaluate");
  await session.close();
  expect(session.timeline.map(e => e.stage)).toEqual([
    "navigate.blank", "navigate.fixture", "ready", "before.precheck",
    "before.capture", "before.postcheck", "error", "close",
  ]);
  expect(session.timeline[2]).toEqual({ stage: "ready", doc: "one", at: expect.any(Number) });
  expect(JSON.stringify(session.timeline)).not.toContain("private details");
  expect(writeFile).not.toHaveBeenCalled();
});
it.each(["file", "missing", "doc", "switch", "instance", "reactivated", "ok"])("guards shared post image: %s", async fault => {
  const call = mockSession(fault);
  const session = await connect("unused", undefined, true);
  const opts = vi.mocked(createMcpConnection).mock.calls[0][0];
  expect(opts.args).toEqual(["--permission", "--allow-fs-read=*", expect.stringContaining("switch-probe.mjs")]);
  expect(opts.env?.VORTEX_BROWSER).toBe(chrome.browserId);
  const io = offline();
  const reset = io.reset;
  io.reset = async j => {
    await reset(j);
    await session.io.reset(experiments().find(item => item.fault === "flash")!);
  };
  io.freeze = async () => "v";
  io.judge = session.io.judge;
  const score = vi.spyOn(io, "score");
  const rows = await execute(fault === "ok" ? [job] : [job, job], io);
  expect(rows).toHaveLength(1);
  const shots = call.mock.calls.filter(([a]) => a.name === "vortex_screenshot");
  expect(shots).toHaveLength(1);
  expect(shots[0][0].arguments).toMatchObject({ tabId: 42, returnMode: "inline" });
  expect(session.io.counts().model).toBe(0);
  expect(readFile).not.toHaveBeenCalled();
  if (fault === "ok") expect(writeFile).toHaveBeenCalledTimes(1);
  else {
    expect(rows[0].stop).toBe(true);
    if (fault === "switch" || fault === "doc")
      expect(rows[0].error).toBe(`fixture binding changed: ${fault === "switch" ? "changes" : "doc"}`);
    expect(score).not.toHaveBeenCalled();
    expect(writeFile).not.toHaveBeenCalled();
  }
});
it("scores a known cover refusal only with independent negative truth", async () => {
  mockSession("OBSCURED");
  const session = await connect("unused", undefined, true);
  const cover = experiments().find(j => j.fault === "cover")!;
  await session.io.reset(cover);
  const io = offline();
  io.act = session.io.act;
  const row = await trial(cover, io);
  expect(row.error).toBe("OBSCURED");
  expect(row.stop).not.toBe(true);
  expect(row.truth?.achieved).toBe(false);
  expect(controls([row, { ...row, truth: undefined }, { ...row, fault: "hover" }]).map(c => c.pass))
    .toEqual([true, false, false]);
  mockSession("TIMEOUT");
  const other = await connect("unused", undefined, true);
  await other.io.reset(cover);
  await expect(other.io.act({ ref: "@stub:e7" })).rejects.toThrow("TIMEOUT");
});
it("checks exact sole connected instance and explicit port", () => {
  const b = { browserId: "chrome-123", nmConnected: true };
  expect(isolated([b], b.browserId)).toBe(true);
  expect(isolated([b, b], b.browserId)).toBe(false);
  expect(isolated([b], "chrome")).toBe(false);
  expect(isolated([], b.browserId)).toBe(false);
});
it("rejects stale binding before action and version change after action", async () => {
  for (const field of ["tab", "doc", "scroll", "width", "rect"]) {
    const io = offline();
    io.bound = async () =>
      guard(JSON.stringify({ [field]: 1 }), JSON.stringify({ [field]: 2 }));
    const act = vi.spyOn(io, "act");
    expect((await trial(job, io)).missing).toBe("binding");
    expect(act).not.toHaveBeenCalled();
  }
  const io = offline(),
    score = io.score;
  io.score = async (...args) => ({
    ...(await score(...args)),
    version: "late",
  });
  expect(await trial(job, io)).toMatchObject({
    missing: "version",
    verdict: "unknown",
  });
});
it("preserves known side effects after missing post evidence, but never confirms them", async () => {
  const io = offline();
  io.judge = async () => {
    throw new Error("post unavailable");
  };
  const r = await trial(job, io);
  expect(r.verdict).toBe("unknown");
  expect(r.truth?.achieved).toBe(true);
  expect(r.error).toBeDefined();
});
it("requires evidence of the injected fault, not just an unsuccessful action", async () => {
  const r = await trial(job, offline());
  r.verdict = "unknown";
  r.truth!.achieved = false;
  expect(
    controls([
      { ...r, fault: "format" },
      { ...r, fault: "shift" },
    ]).map((c) => c.pass),
  ).toEqual([false, false]);
  expect(
    controls([{ ...r, fault: "cover", error: "ELEMENT_OCCLUDED" }])[0].pass,
  ).toBe(true);
});
it("checks actual receiver and independently measured center", () => {
  expect(css({ x: 1500, y: 900 }, [1200, 800], [2400, 1600])).toEqual({
    x: 750,
    y: 450,
  });
  expect(calibration([750, 450], [751, 449], true)).toBe(true);
  expect(calibration([750, 450], [758, 450], true)).toBe(false);
  expect(calibration([750, 450], [750, 450], false)).toBe(false);
  expect(() => png({ base64: "AAAA", mimeType: "image/png" })).toThrow();
  expect(experiments().map((j) => j.fault)).toEqual(
    expect.arrayContaining([
      "late",
      "early",
      "shift",
      "hover",
      "replace",
      "reject",
      "format",
      "position",
      "wrong",
      "flash",
      "cover",
      "stale",
      "tab",
    ]),
  );
});
