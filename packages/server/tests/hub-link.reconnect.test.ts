/**
 * Author: qingwa
 * Description: Verifies browser-agent reconnects and periodically rechecks hub readiness.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HubLink } from "../src/hub-link.js";
import { HubRouter } from '../../hub/src/router.js';
import { BrowserRegistry, SessionRegistry, type BrowserEntry } from '../../hub/src/registry.js';
import { getOrCreateVirtualSession } from '../../hub/src/virtual-session.js';
import { makeBrowser } from '../../hub/tests/browser-fixture.js';
import type { VtxRequest } from '@vortex-browser/shared';

class FakeSocket {
  readyState = 0;
  closeCalls = 0;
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

  send(payload: string): void {
    this.sent.push(payload);
  }

  close(): void {
    this.closeCalls += 1;
    this.readyState = 3;
    this.emit("close");
  }
}

function hello() {
  return {
    type: "hello" as const,
    browserId: "browser-test",
    extensionVersion: "0.5.0",
  };
}

describe("HubLink reconnect", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it.each([false, true])('isolates late extension replies across hub epochs (implicit tab=%s)', async implicit => {
    const sockets: FakeSocket[] = [];
    const link = new HubLink({
      stdout: { write: vi.fn() } as unknown as NodeJS.WritableStream,
      extensionDist: '/worktree/packages/extension/dist', repoRoot: '/worktree', ppid: 123,
      resolvePort: () => 4321, random: () => 0.5,
      createSocket: () => { const socket = new FakeSocket(); sockets.push(socket); return socket; },
      ensureHubRunning: vi.fn(async () => ({ status: 'ok' })),
    });
    link.handleNmMessage(hello());
    link.start();
    const dispatch = async (hubEpoch: string, socket: FakeSocket) => {
      socket.readyState = 1;
      socket.emit('open');
      const sessions = new SessionRegistry();
      const frames: VtxRequest[] = [];
      const replies: object[] = [];
      const router = new HubRouter({
        hubEpoch, sessions, browsers: new BrowserRegistry(),
        sendToSession: (_, frame) => { if ((frame as { type: string }).type === 'response') replies.push(frame); },
        sendToBrowser: (_, frame) => {
          if ((frame as VtxRequest).type === 'request') frames.push(frame as VtxRequest);
          socket.emit('message', JSON.stringify(frame));
          return true;
        },
      });
      router.registerBrowser(makeBrowser('browser-test', { ws: socket as unknown as BrowserEntry['ws'], wireCompatible: true }));
      const session = getOrCreateVirtualSession({ sessions, now: Date.now }, 'stable');
      router.assignSession(session, false);
      router.handleRequest('stable', { action: 'page.info', id: 'original', ...(implicit ? {} : { tabId: 7 }) }, null);
      await vi.advanceTimersByTimeAsync(0);
      expect(frames.map(f => f.action)).toEqual([implicit ? 'tab.list' : 'page.info']);
      return { frames, replies, router };
    };
    try {
      const old = await dispatch('first', sockets[0]);
      sockets[0].close();
      await vi.advanceTimersByTimeAsync(200);
      const current = await dispatch('second', sockets[1]);
      const respond = async (id: string, result: object) => {
        const offset = sockets[1].sent.length;
        link.handleNmMessage({ type: 'tool_response', requestId: id, result });
        const responses = sockets[1].sent.slice(offset).map(raw => JSON.parse(raw)).filter(f => f.type === 'response');
        for (const response of responses) current.router.handleAgentFrame('browser-test', response);
        await vi.advanceTimersByTimeAsync(0);
        return responses.length;
      };
      expect(await respond(old.frames[0].id, implicit ? [{ id: 99 }] : { stale: true })).toBe(0);
      expect(current.replies).toHaveLength(0);
      expect(current.frames).toHaveLength(1);
      if (implicit) {
        expect(await respond(current.frames[0].id, [{ id: 7, url: 'https://allowed.test' }])).toBe(1);
        expect(current.frames[1]).toMatchObject({ action: 'page.info', tabId: 7 });
      }
      expect(await respond(current.frames.at(-1)!.id, { fresh: true })).toBe(1);
      expect(current.replies).toMatchObject([{ id: 'original', result: { fresh: true } }]);
    } finally { link.stop(); }
  });

  it("redials after disconnect and calls ensureHubRunning after five failed attempts", async () => {
    const sockets: FakeSocket[] = [];
    const ensureHubRunning = vi.fn(async () => ({ status: "ok" }));
    const link = new HubLink({
      stdout: { write: vi.fn() } as unknown as NodeJS.WritableStream,
      extensionDist: "/worktree/packages/extension/dist",
      repoRoot: "/worktree",
      ppid: 123,
      resolvePort: () => 4321,
      createSocket: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
      ensureHubRunning,
      random: () => 0.5,
    });
    link.handleNmMessage(hello());
    link.start();

    for (const delay of [200, 400, 800, 1600]) {
      sockets[sockets.length - 1].close();
      vi.advanceTimersByTime(delay);
    }
    expect(sockets).toHaveLength(5);

    sockets[4].close();
    await Promise.resolve();
    expect(ensureHubRunning).toHaveBeenCalledTimes(1);
    expect(ensureHubRunning).toHaveBeenCalledWith({ port: 4321, role: "browser-agent" });

    link.stop();
  });

  it("reconnects after the hub announces shutdown", () => {
    const sockets: FakeSocket[] = [];
    const ensureHubRunning = vi.fn(async () => ({ status: "ok" }));
    const link = new HubLink({
      stdout: { write: vi.fn() } as unknown as NodeJS.WritableStream,
      extensionDist: "/worktree/packages/extension/dist",
      repoRoot: "/worktree",
      ppid: 123,
      resolvePort: () => 4321,
      createSocket: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
      ensureHubRunning,
      relaunchTrusted: vi.fn(),
      random: () => 0.5,
    });
    link.handleNmMessage(hello());
    link.start();

    try {
      expect(sockets).toHaveLength(1);

      sockets[0].emit("message", JSON.stringify({ type: "notice", notice: "hub-shutdown" }));

      expect(sockets[0].closeCalls).toBe(1);
      expect(ensureHubRunning).not.toHaveBeenCalled();
      vi.advanceTimersByTime(199);
      expect(sockets).toHaveLength(1);
      vi.advanceTimersByTime(1);
      expect(sockets).toHaveLength(2);
    } finally {
      link.stop();
    }
  });

  it("rechecks hub after five failed reconnects from hub shutdown", () => {
    const sockets: FakeSocket[] = [];
    const ensureHubRunning = vi.fn(async () => ({ status: "ok" }));
    const relaunchTrusted = vi.fn();
    const link = new HubLink({
      stdout: { write: vi.fn() } as unknown as NodeJS.WritableStream,
      extensionDist: "/worktree/packages/extension/dist",
      repoRoot: "/worktree",
      ppid: 123,
      resolvePort: () => 4321,
      createSocket: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
      ensureHubRunning,
      relaunchTrusted,
      random: () => 0.5,
    });
    link.handleNmMessage(hello());
    link.start();

    try {
      sockets[0].emit("message", JSON.stringify({ type: "notice", notice: "hub-shutdown" }));
      for (const delay of [200, 400, 800, 1600]) {
        vi.advanceTimersByTime(delay);
        sockets[sockets.length - 1].close();
      }

      expect(sockets).toHaveLength(5);
      expect(ensureHubRunning).toHaveBeenCalledTimes(1);
      expect(ensureHubRunning).toHaveBeenCalledWith({ port: 4321, role: "browser-agent" });
      expect(relaunchTrusted).not.toHaveBeenCalled();
    } finally {
      link.stop();
    }
  });

  it("does not reconnect after a manual stop", () => {
    const sockets: FakeSocket[] = [];
    const ensureHubRunning = vi.fn(async () => ({ status: "ok" }));
    const link = new HubLink({
      stdout: { write: vi.fn() } as unknown as NodeJS.WritableStream,
      extensionDist: "/worktree/packages/extension/dist",
      repoRoot: "/worktree",
      ppid: 123,
      resolvePort: () => 4321,
      createSocket: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
      ensureHubRunning,
      relaunchTrusted: vi.fn(),
      random: () => 0.5,
    });
    link.handleNmMessage(hello());
    link.start();

    link.stop("manual");
    vi.advanceTimersByTime(60_000);

    expect(sockets).toHaveLength(1);
    expect(ensureHubRunning).not.toHaveBeenCalled();
  });

  it("reconnects with the real browserId when NmHello arrives after fallback", () => {
    const sockets: FakeSocket[] = [];
    const link = new HubLink({
      stdout: { write: vi.fn() } as unknown as NodeJS.WritableStream,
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
    vi.advanceTimersByTime(3_000);
    sockets[0].readyState = 1;
    sockets[0].emit("open");
    expect(JSON.parse(sockets[0].sent[0]).browserId).toMatch(/^legacy-/);

    link.handleNmMessage({
      type: "hello",
      browserId: "browser-persisted",
      extensionVersion: "0.5.0",
    });
    expect(sockets).toHaveLength(2);
    sockets[1].readyState = 1;
    sockets[1].emit("open");
    expect(JSON.parse(sockets[1].sent[0]).browserId).toBe("browser-persisted");

    link.stop();
  });
});
