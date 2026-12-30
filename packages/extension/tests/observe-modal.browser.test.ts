import { createRequire } from "node:module";
import { expect, it, vi } from "vitest";
import { ActionRouter } from "../src/lib/router.js";
import { registerObserveHandlers } from "../src/handlers/observe.js";
import { getSnapshotEntry } from "../src/lib/snapshot-store.js";
import { bundle, stubBrowserChrome } from "./helpers/chromium-chrome.js";

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH!);

it("only a modal dialog escapes inert ancestors in observe and action checks", async () => {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_PATH });
  try {
    const page = await browser.newPage();
    await page.setContent(`<main inert><button id="background">背景</button>
      <dialog><button id="confirm">确认</button><div inert><button id="blocked">禁用</button></div></dialog>
    </main><a href="#help">帮助</a>`);
    stubBrowserChrome(page);
    await page.addScriptTag({ content: await bundle("page-side/dom-resolve.ts") });
    const router = new ActionRouter();
    registerObserveHandlers(router, {} as Parameters<typeof registerObserveHandlers>[1]);
    for (const mode of ["normal", "modal", "inert"]) {
      const enabled = await page.evaluate((mode: string) => {
        const dialog = document.querySelector("dialog")!;
        dialog.close();
        dialog.inert = mode === "inert";
        if (mode === "normal") dialog.show();
        else dialog.showModal();
        return Array.from(document.querySelectorAll("button"), el => (window as any).__vortexDomResolve.isEnabled(el));
      }, mode);
      const snapshot = await router.dispatch({ type: "tool_request", tool: "observe.snapshot", args: { includeAX: false }, requestId: mode, tabId: 42 });
      expect(snapshot.error).toBeUndefined();
      const { snapshotId } = snapshot.result as { snapshotId: string };
      const selectors = getSnapshotEntry(snapshotId)!.elements.map(el => el.selector);
      expect.soft(selectors.includes("#confirm"), mode).toBe(mode === "modal");
      expect(selectors).not.toContain("#blocked");
      expect(selectors).not.toContain("#background");
      expect.soft(enabled, mode).toEqual([false, mode === "modal", false]);
    }
  } finally {
    vi.unstubAllGlobals();
    await browser.close();
  }
});
