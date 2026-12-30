import type { NmMessageFromExtension, NmMessageFromServer } from "@vortex-browser/shared";

export class NativeMessagingReader {
  private readonly header = Buffer.alloc(4);
  private headerBytes = 0;
  private remaining = 0;
  private parts: Buffer[] = [];
  private onMessage: (msg: NmMessageFromExtension) => void;

  constructor(onMessage: (msg: NmMessageFromExtension) => void) {
    this.onMessage = onMessage;
  }

  feed(chunk: Buffer): void {
    let offset = 0;
    while (offset < chunk.length) {
      if (this.headerBytes < 4) {
        const copied = chunk.copy(this.header, this.headerBytes, offset, offset + 4 - this.headerBytes);
        offset += copied;
        this.headerBytes += copied;
        if (this.headerBytes < 4) return;
        this.remaining = this.header.readUInt32LE(0);
      }

      // Keep views until the full payload arrives; never allocate from the length prefix alone.
      const size = Math.min(this.remaining, chunk.length - offset);
      const part = chunk.subarray(offset, offset + size);
      offset += size;
      this.remaining -= size;
      if (this.remaining > 0) {
        if (size) this.parts.push(part);
        return;
      }
      const payload = this.parts.length ? Buffer.concat([...this.parts, part]) : part;
      this.parts = [];
      this.headerBytes = 0;
      const jsonStr = payload.toString("utf-8");
      try {
        const msg = JSON.parse(jsonStr) as NmMessageFromExtension;
        this.onMessage(msg);
      } catch {
        // skip unparseable messages
      }
    }
  }
}

export function writeNmMessage(stream: NodeJS.WritableStream, msg: NmMessageFromServer): void {
  const json = JSON.stringify(msg);
  const buf = Buffer.from(json, "utf-8");
  const header = Buffer.alloc(4);
  header.writeUInt32LE(buf.length, 0);
  stream.write(header);
  stream.write(buf);
}
