const worker = chrome.runtime.connect({ name: "vortex-code-sandbox" });
let frame;
let channel;
worker.onMessage.addListener((message) => {
  if (message.type === "reply") {
    channel?.port1.postMessage(message);
    return;
  }
  if (message.type !== "start" || frame) return;
  frame = document.createElement("iframe");
  frame.sandbox.add("allow-scripts");
  frame.src = chrome.runtime.getURL("sandbox/run.html");
  frame.addEventListener("load", () => {
    channel = new MessageChannel();
    channel.port1.onmessage = (event) => {
      try {
        const json = JSON.stringify(event.data);
        const limit = event.data?.type === "call" ? 256 * 1024 : 1024 * 1024;
        if (json === undefined || new TextEncoder().encode(json).byteLength > limit) {
          worker.postMessage({ type: "error", message: "Sandbox message exceeds its size limit" });
          return;
        }
        worker.postMessage(event.data);
      } catch (error) {
        worker.postMessage({ type: "error", message: `Invalid sandbox message: ${String(error)}` });
      }
    };
    frame.contentWindow.postMessage({ type: "start", source: message.source, input: message.input }, "*", [channel.port2]);
  }, { once: true });
  document.body.append(frame);
});
worker.onDisconnect.addListener(() => {
  channel?.port1.close();
  frame?.remove();
  window.close();
});
