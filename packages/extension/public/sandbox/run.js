let started = false;
window.addEventListener("message", async (event) => {
  if (started || event.source !== window.parent || event.data?.type !== "start" || !event.ports[0]) return;
  started = true;
  const port = event.ports[0];
  let nextId = 0;
  let pending;
  port.onmessage = ({ data }) => {
    if (data.type !== "reply" || !pending || data.callId !== pending.id) return;
    const current = pending;
    pending = undefined;
    if (data.error !== undefined) {
      const error = new Error(typeof data.error.message === "string" ? data.error.message : "Browser action failed");
      if (typeof data.error.code === "string") error.code = data.error.code;
      if (typeof data.error.hint === "string") error.hint = data.error.hint;
      current.reject(error);
    } else current.resolve(data.result);
  };
  const api = Object.freeze({
    call(action, params = {}) {
      if (pending) return Promise.reject(new Error("Concurrent sandbox calls are not supported"));
      return new Promise((resolve, reject) => {
        const callId = ++nextId;
        pending = { id: callId, resolve, reject };
        try { port.postMessage({ type: "call", callId, action, params }); }
        catch (error) { pending = undefined; reject(error); }
      });
    },
  });
  try {
    const callback = (0, eval)(`(${event.data.source})`);
    if (typeof callback !== "function") throw new TypeError("Sandbox source must evaluate to a function");
    const result = await callback(api, event.data.input);
    if (pending) throw new Error("Sandbox callback returned while a call was pending");
    port.postMessage({ type: "done", result: result === undefined ? null : result });
  } catch (error) {
    port.postMessage({
      type: "error",
      message: error instanceof Error ? error.message : String(error),
      ...(typeof error?.code === "string" ? { code: error.code } : {}),
      ...(typeof error?.hint === "string" ? { hint: error.hint } : {}),
    });
  }
});
