import { describe, expect, it, vi } from "vitest";
import { NativeMessagingReader } from "../src/native-messaging.js";

function frame(text: string) {
  const payload = Buffer.from(text);
  const header = Buffer.alloc(4);
  header.writeUInt32LE(payload.length);
  return Buffer.concat([header, payload]);
}

describe("NativeMessagingReader", () => {
  it("handles split headers, partial UTF-8, invalid JSON and coalesced frames in order", () => {
    const messages: unknown[] = [];
    const reader = new NativeMessagingReader(msg => messages.push(msg));
    const first = frame('{"text":"你好"}');
    const rest = Buffer.concat([frame(""), frame("bad"), frame('{"id":2}'), frame('{"id":3}')]);
    for (const byte of first.subarray(0, -1)) reader.feed(Buffer.of(byte));
    expect(messages).toEqual([]);
    reader.feed(Buffer.concat([first.subarray(-1), rest]));
    expect(messages).toEqual([{ text: "你好" }, { id: 2 }, { id: 3 }]);
  });

  it("assembles a fragmented 1 MiB screenshot without repeatedly copying its prefix", () => {
    const msg = { data: "A".repeat(1024 * 1024 - 4 - Buffer.byteLength('{"data":""}')) };
    const bytes = frame(JSON.stringify(msg));
    const received: unknown[] = [];
    const reader = new NativeMessagingReader(value => received.push(value));
    const concat = vi.spyOn(Buffer, "concat");
    try {
      for (let i = 0; i < bytes.length; i += 65536) reader.feed(bytes.subarray(i, i + 65536));
      const copied = concat.mock.results.reduce((n, r) => n + r.value.length, 0);
      expect(copied).toBeLessThanOrEqual(bytes.length);
    } finally {
      concat.mockRestore();
    }
    expect(received).toEqual([msg]);
  });
});
