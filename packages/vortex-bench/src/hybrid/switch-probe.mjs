import { pathToFileURL } from 'node:url';

export async function readTab(uri, send, port) {
  const id = Number(/^hybrid:\/\/tab\/([1-9]\d*)$/.exec(uri)?.[1]);
  if (!Number.isSafeInteger(id)) throw new Error('Invalid tab resource');
  // A top-level tabId would change the Hub session's current tab.
  const { result, error } = await send('tab.getInfo', { tabId: id }, port, undefined, 5000, undefined, undefined, true);
  if (error || result?.id !== id || typeof result.active !== 'boolean' ||
      !Number.isSafeInteger(result.windowId) || result.windowId < 0) throw new Error('Invalid Chrome state');
  return { id, active: result.active, windowId: result.windowId };
}

export async function frameEvidence(tabId, send, port, store, browserId) {
  const { result, error } = await send('frames.list', {}, port, tabId, 5000, undefined, undefined, true);
  if (error || !Array.isArray(result)) throw new Error('Frame probe failed');
  const main = result.find(f => f.frameId === 0);
  const classify = url => url === 'http://127.0.0.1:5173/hybrid-locator.html' ? 'fixture' :
    url === 'about:blank' ? 'blank' : 'other';
  const sub = store.subscribe({ types: ['page.navigated'], minLevel: 'notice', tabId });
  try {
    const completed = store.drain().filter(e => e.event === 'page.navigated' &&
      e.tabId === tabId && e.browserId === browserId).map(e => classify(e.data?.url));
    return { target: main ? classify(main.url) : 'missing', error: main?.errorOccurred ?? null, completed };
  } finally {
    store.unsubscribe(sub);
  }
}

export function activationReader(store, browserId) {
  const counts = new Map();
  let disconnected = false;
  return (tabId, windowId) => {
    if (disconnected) throw new Error('disconnected');
    const active = store.subscribe({ types: ['user.switched_tab'], tabId });
    const lost = store.subscribe({ types: ['extension.disconnected'] });
    try {
      const events = store.drain();
      if (events.some(e => e.event === 'extension.disconnected')) {
        disconnected = true;
        throw new Error('disconnected');
      }
      let count = counts.get(tabId) ?? 0;
      for (const e of events) {
        if (e.tabId !== tabId || e.browserId !== browserId || e.data?.windowId !== windowId ||
            (e.unowned && count !== 0)) throw new Error('Invalid activation');
        count++;
      }
      counts.set(tabId, count);
      return count;
    } finally {
      store.unsubscribe(active);
      store.unsubscribe(lost);
    }
  };
}

async function restrictedServer() {
  const { registerHooks } = await import('node:module');
  const serverUrl = new URL('../../../mcp/dist/src/server.js', import.meta.url).href;
  const client = JSON.stringify(new URL('./client.js', serverUrl).href);
  // The original singleton is also used by readTab. Never reconnect between check and dispatch.
  const source = `
    import { sendRequest as send } from ${client};
    export { RequestOutcomeUnknownError } from ${client};
    let first = true;
    export function sendRequest(action, params, port, tab, timeout, signal, batch, onlyConnected) {
      const open = first && action === 'tab.create' && !onlyConnected;
      first = false;
      if (open) signal ??= new AbortController().signal;
      return send(action, params, port, tab, timeout, signal, batch, !open);
    }`;
  let matched = false;
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL !== serverUrl || specifier !== './client.js') return next(specifier, context);
      matched = true;
      return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true };
    },
  });
  try {
    const { server } = await import(serverUrl);
    if (!matched) throw new Error('Missing restricted MCP client');
    return server;
  } finally {
    hook.deregister();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { sendRequest } = await import('../../../mcp/dist/src/client.js');
  const { eventStore } = await import('../../../mcp/dist/src/lib/event-store.js');
  const activations = activationReader(eventStore, process.env.VORTEX_BROWSER);
  const server = await restrictedServer();
  const { ReadResourceRequestSchema } = await import('@modelcontextprotocol/sdk/types.js');
  const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js');
  server.registerCapabilities({ resources: {} });
  let probeTab;
  server.setRequestHandler(ReadResourceRequestSchema, async ({ params: { uri } }) => {
    if (probeTab && uri === `hybrid://frame/${probeTab}`) {
      const evidence = await frameEvidence(probeTab, sendRequest, Number(process.env.VORTEX_PORT), eventStore, process.env.VORTEX_BROWSER);
      return { contents: [{ uri, text: JSON.stringify(evidence) }] };
    }
    const state = await readTab(uri, sendRequest, Number(process.env.VORTEX_PORT));
    const count = activations(state.id, state.windowId);
    if (process.argv[2] === '--frame-probe' && state.active && count === 1) probeTab ??= state.id;
    return { contents: [{ uri, text: JSON.stringify({ ...state, activations: count }) }] };
  });
  await server.connect(new StdioServerTransport());
}
