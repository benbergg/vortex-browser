/**
 * Author: qingwa
 * Description: Verifies NmHello wireVersion is forwarded in the browser-agent hello frame.
 */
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

function startLink(onSocket: (socket: FakeSocket) => void): HubLink {
  const link = new HubLink({
    stdout: { write: vi.fn() } as unknown as NodeJS.WritableStream,
    extensionDist: "/worktree/packages/extension/dist",
    repoRoot: "/worktree",
    ppid: 123,
    resolvePort: () => 4321,
    createSocket: () => {
      const socket = new FakeSocket();
      onSocket(socket);
      return socket;
    },
    random: () => 0.5,
  });
  link.start();
  return link;
}

describe("HubLink wire version hello", () => {
  it("forwards extension wireVersion and reports serverWireVersion", () => {
    const sockets: FakeSocket[] = [];
    const link = startLink((socket) => sockets.push(socket));
    link.handleNmMessage({
      type: "hello",
      browserId: "browser-wire",
      extensionVersion: "4.1.0",
      wireVersion: 2,
    });
    const socket = sockets[sockets.length - 1];
    socket.readyState = 1;
    socket.emit("open");
    const hello = JSON.parse(socket.sent[0]);
    expect(hello.extensionWireVersion).toBe(2);
    expect(hello.serverWireVersion).toBe(2);
    link.stop();
  });

  it("omits extensionWireVersion when the extension hello has no version (unknown)", () => {
    const sockets: FakeSocket[] = [];
    const link = startLink((socket) => sockets.push(socket));
    link.handleNmMessage({
      type: "hello",
      browserId: "browser-old",
      extensionVersion: "4.0.0",
    });
    const socket = sockets[sockets.length - 1];
    socket.readyState = 1;
    socket.emit("open");
    const hello = JSON.parse(socket.sent[0]);
    expect(hello).not.toHaveProperty("extensionWireVersion");
    expect(hello.serverWireVersion).toBe(2);
    link.stop();
  });
});
