import type { NmRequest, NmResponse } from '@vortex-browser/shared';

type Frame = { tabId: number; frameId: number; documentId?: string; url: string };
type Source = { tabId?: number; sessionId?: string };
type Injection = { frameId: number; documentId?: string; result?: { error?: string } };
type Entry = { at: number } & (
  | { kind: 'commit'; doc: number | null; target: 'blank' | 'fixture' | 'other' }
  | { kind: 'start' | 'injection-rejected' | 'no-main-result'; seq: number }
  | { kind: 'ok' | 'page-error'; seq: number; doc: number | null }
  | { kind: 'navigation-error' | 'detach' | 'target-crashed' }
);

// One instance per preselected session. Only the creation reply establishes ownership.
export class ExtensionProbe {
  private tab?: number;
  private readonly documents = new Map<string, number>();
  private readonly entries: Entry[] = [];
  private sequence = 0;

  constructor(private readonly session: string) {}

  created(request: NmRequest, response: NmResponse) {
    if (this.tab !== undefined || request.sessionId !== this.session || request.tool !== 'tab.create' ||
        request.args.url !== 'about:blank' || response.requestId !== request.requestId || response.error) return;
    const result = response.result;
    if (result && typeof result === 'object' && 'id' in result && typeof result.id === 'number' &&
        Number.isSafeInteger(result.id) && result.id > 0) this.tab = result.id;
  }

  private documentNumber(id?: string) {
    if (!id) return null;
    if (!this.documents.has(id)) this.documents.set(id, this.documents.size + 1);
    return this.documents.get(id)!;
  }

  committed(frame: Frame) {
    if (frame.tabId !== this.tab || frame.frameId !== 0) return;
    const target = frame.url === 'about:blank' ? 'blank' :
      frame.url === 'http://127.0.0.1:5173/hybrid-locator.html' ? 'fixture' : 'other';
    this.entries.push({ at: Date.now(), kind: 'commit', doc: this.documentNumber(frame.documentId), target });
  }

  navigationError(frame: Frame) {
    if (frame.tabId === this.tab && frame.frameId === 0)
      this.entries.push({ at: Date.now(), kind: 'navigation-error' });
  }

  debuggerEvent(source: Source, method: string) {
    if (this.tab !== undefined && source.tabId === this.tab && source.sessionId === undefined &&
        method === 'Inspector.targetCrashed') this.entries.push({ at: Date.now(), kind: 'target-crashed' });
  }

  detached(source: Source) {
    if (this.tab !== undefined && source.tabId === this.tab && source.sessionId === undefined)
      this.entries.push({ at: Date.now(), kind: 'detach' });
  }

  async inject<T extends Injection[]>(request: NmRequest, tabId: number, run: () => Promise<T>): Promise<T> {
    if (request.sessionId !== this.session || request.tool !== 'js.evaluateAsync' || tabId !== this.tab ||
        request.tabId !== tabId || (request.args.frameId != null && request.args.frameId !== 0)) return run();
    const seq = ++this.sequence;
    this.entries.push({ at: Date.now(), kind: 'start', seq });
    let results: T;
    try {
      results = await run();
    } catch (error) {
      if (this.tab === tabId) this.entries.push({ at: Date.now(), kind: 'injection-rejected', seq });
      throw error;
    }
    if (this.tab === tabId) {
      const main = results.find(r => r.frameId === 0);
      if (!main?.result) this.entries.push({ at: Date.now(), kind: 'no-main-result', seq });
      else this.entries.push({ at: Date.now(), kind: main.result.error ? 'page-error' : 'ok',
        seq, doc: this.documentNumber(main.documentId) });
    }
    return results;
  }

  // Stop before issuing tabs.remove so cleanup events never explain an earlier failure.
  beginClose(request: NmRequest) {
    if (this.tab === undefined || request.sessionId !== this.session || request.tool !== 'tab.close' ||
        (request.args.tabId ?? request.tabId) !== this.tab) return;
    const trace = this.entries.slice();
    this.removed(this.tab);
    return trace;
  }

  removed(tabId: number) {
    if (tabId !== this.tab) return;
    this.tab = undefined;
    this.documents.clear();
    this.entries.length = 0;
  }
}
