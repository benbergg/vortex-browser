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

function setup() {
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
  it("forwards extension capabilities in browser hello", () => {
    const { link, socket } = setup();
    const hello = JSON.parse(socket.sent[0]);
    expect(hello.capabilities).toEqual(["domain-policy"]);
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
    }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    const frames = decodeNmFrames(chunks);
    const request = frames.find((frame) => frame.type === "tool_request");
    expect(request).toMatchObject({
      tool: "page.navigate",
      tabId: 2,
      sessionId: "sess",
      policyId: "pol-1",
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
