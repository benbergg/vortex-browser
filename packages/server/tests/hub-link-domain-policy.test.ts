import { describe, expect, it, vi } from "vitest";
import { HubLink } from "../src/hub-link.js";

class FakeSocket {
  readyState = 0;
  readonly sent: string[] = [];
  private readonly listeners = new Map<string, Array<(...args: any[]) => void>>();
  on(event: string, listener: (...args: any[]) => void): this {
    const listeners = this.listeners.get(event) ?? [];
    listeners.push(listener);
    this.listeners.set(event, listeners);
    return this;
  }
  emit(event: string, ...args: any[]): void {
    for (const listener of this.listeners.get(event) ?? []) listener(...args);
  }
  send(payload: string): void { this.sent.push(payload); }
  close(): void { this.readyState = 3; this.emit("close"); }
}

function decodeNmFrames(chunks: Buffer[]): Array<Record<string, unknown>> {
  const all = Buffer.concat(chunks);
  const messages: Array<Record<string, unknown>> = [];
  let offset = 0;
  while (offset + 4 <= all.length) {
    const len = all.readUInt32LE(offset);
    if (offset + 4 + len > all.length) break;
    messages.push(JSON.parse(all.subarray(offset + 4, offset + 4 + len).toString("utf8")));
    offset += 4 + len;
  }
  return messages;
}

function setup(opts: { detectTrustedMode?: () => boolean | Promise<boolean> } = {}) {
  const chunks: Buffer[] = [];
  const stdout = {
    write: vi.fn((chunk: Buffer | string) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      return true;
    }),
  } as unknown as NodeJS.WritableStream;
  const sockets: FakeSocket[] = [];
  const link = new HubLink({
    stdout,
    extensionDist: "/worktree/packages/extension/dist",
    repoRoot: "/worktree",
    ppid: 123,
    resolvePort: () => 4321,
    createSocket: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
    random: () => 0.5,
    ...opts,
  });
  link.start();
  link.handleNmMessage({
    type: "hello",
    browserId: "browser-policy",
    extensionVersion: "4.1.0",
    wireVersion: 2,
    capabilities: ["domain-policy"],
  });
  const socket = sockets[sockets.length - 1];
  socket.readyState = 1;
  socket.emit("open");
  return { link, socket, chunks };
}

describe("HubLink domain policy transport", () => {
  it("drops a batch click canceled while waiting in the NM forward queue", async () => {
    let release!: (value: boolean) => void;
    const { link, socket, chunks } = setup({ detectTrustedMode: () => new Promise((resolve) => { release = resolve; }) });
    socket.emit("message", JSON.stringify({ type: "request", action: "dom.click", id: "s#1", sessionId: "s", tabId: 2, batchId: "r1", batchDeadline: Date.now() + 5000, params: {} }));
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    socket.emit("message", JSON.stringify({ type: "batch-cancel", runId: "r1", sessionId: "s", expiresAt: Date.now() + 5000 }));
    release(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(decodeNmFrames(chunks).some((frame) => frame.type === "tool_request" && frame.tool === "dom.click")).toBe(false);
    link.stop();
  });

  it("forwards cancellation immediately while start is queued", async () => {
    let release!: (value: boolean) => void;
    const { link, socket, chunks } = setup({ detectTrustedMode: () => new Promise((resolve) => { release = resolve; }) });
    socket.emit("message", JSON.stringify({ type: "request", action: "dom.click", id: "other", params: {} }));
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    socket.emit("message", JSON.stringify({ type: "request", action: "code.start", id: "s#1", sessionId: "s", batchId: "r1", batchDeadline: Date.now() + 5000, params: { runId: "r1" } }));
    socket.emit("message", JSON.stringify({ type: "batch-cancel", runId: "r1", sessionId: "s", expiresAt: Date.now() + 5000 }));
    expect(decodeNmFrames(chunks)).toContainEqual(expect.objectContaining({ type: "tool_request", tool: "code.cancel", sessionId: "s", args: { runId: "r1" } }));
    release(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(decodeNmFrames(chunks).some((frame) => frame.type === "tool_request" && frame.tool === "code.start")).toBe(false);
    link.stop();
  });

  it("cancels active batches and queued actions on hub-shutdown notice", async () => {
    let release!: (value: boolean) => void;
    const { link, socket, chunks } = setup({ detectTrustedMode: () => new Promise((resolve) => { release = resolve; }) });
    const deadline = Date.now() + 5000;
    socket.emit("message", JSON.stringify({ type: "request", action: "code.start", id: "start", sessionId: "s", batchId: "r1", batchDeadline: deadline, params: { runId: "r1" } }));
    await vi.waitFor(() => expect(decodeNmFrames(chunks).some((frame) => frame.tool === "code.start")).toBe(true));
    socket.emit("message", JSON.stringify({ type: "request", action: "dom.click", id: "queued", sessionId: "s", batchId: "r1", batchDeadline: deadline, params: {} }));
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    socket.emit("message", JSON.stringify({ type: "notice", notice: "hub-shutdown" }));
    expect(decodeNmFrames(chunks)).toContainEqual(expect.objectContaining({ tool: "code.cancel", sessionId: "s", args: { runId: "r1" } }));
    release(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(decodeNmFrames(chunks).some((frame) => frame.requestId === "queued")).toBe(false);
    link.stop();
  });

  it("drops an expired batch action and a queued action after hub disconnect", async () => {
    let release!: (value: boolean) => void;
    const { link, socket, chunks } = setup({ detectTrustedMode: () => new Promise((resolve) => { release = resolve; }) });
    socket.emit("message", JSON.stringify({ type: "request", action: "page.info", id: "expired", sessionId: "s", batchId: "r0", batchDeadline: Date.now() - 1, params: {} }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(decodeNmFrames(chunks).some((frame) => frame.requestId === "expired")).toBe(false);
    socket.emit("message", JSON.stringify({ type: "request", action: "dom.click", id: "queued", sessionId: "s", batchId: "r1", batchDeadline: Date.now() + 5000, params: {} }));
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    socket.close();
    release(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(decodeNmFrames(chunks).some((frame) => frame.requestId === "queued")).toBe(false);
    link.stop();
  });

  it("forwards extension capabilities in browser hello", () => {
    const { link, socket } = setup();
    const hello = JSON.parse(socket.sent[0]);
    expect(hello.capabilities).toEqual(["domain-policy", "code-batch-server-v1"]);
    link.stop();
  });

  it("forwards sessionId/policyId to NM tool_request", async () => {
    const { link, socket, chunks } = setup();
    socket.emit("message", JSON.stringify({
      type: "request",
      action: "page.navigate",
      params: { url: "about:blank" },
      id: "sess#1",
      tabId: 2,
      sessionId: "sess",
      policyId: "pol-1",
      batchId: "run-1",
      batchDeadline: Date.now() + 5000,
    }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    const frames = decodeNmFrames(chunks);
    const request = frames.find((frame) => frame.type === "tool_request");
    expect(request).toMatchObject({
      tool: "page.navigate",
      tabId: 2,
      sessionId: "sess",
      policyId: "pol-1",
      batchId: "run-1",
    });
    link.stop();
  });

  it("forwards hub policy-sync to NM control and NM policy_ack back to WS", () => {
    const { link, socket, chunks } = setup();
    socket.emit("message", JSON.stringify({
      type: "policy-sync",
      epoch: "e1",
      revision: 2,
      policies: [{
        sessionId: "sess",
        policyId: "pol-1",
        allowedDomains: ["allowed.test"],
        blockedDomains: [],
        tabIds: [2],
      }],
    }));
    const frames = decodeNmFrames(chunks);
    expect(frames.at(-1)).toEqual({
      type: "control",
      action: "policy-sync",
      epoch: "e1",
      revision: 2,
      policies: [{
        sessionId: "sess",
        policyId: "pol-1",
        allowedDomains: ["allowed.test"],
        blockedDomains: [],
        tabIds: [2],
      }],
    });

    link.handleNmMessage({
      type: "policy_ack",
      epoch: "e1",
      revision: 2,
    });
    const ack = JSON.parse(socket.sent.at(-1)!);
    expect(ack).toEqual({ type: "policy-ack", epoch: "e1", revision: 2 });
    link.stop();
  });

  it("forwards policy_ack errors back to the hub", () => {
    const { link, socket } = setup();
    link.handleNmMessage({
      type: "policy_ack",
      epoch: "e1",
      revision: 3,
      error: { code: "DOMAIN_POLICY_UNAVAILABLE" as never, message: "dnr failed" },
    });
    const ack = JSON.parse(socket.sent.at(-1)!);
    expect(ack).toMatchObject({
      type: "policy-ack",
      epoch: "e1",
      revision: 3,
      error: { code: "DOMAIN_POLICY_UNAVAILABLE", message: "dnr failed" },
    });
    link.stop();
  });
});
