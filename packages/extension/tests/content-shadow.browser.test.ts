import { createRequire } from "node:module";
import { expect, it, vi } from "vitest";
import { registerContentHandlers } from "../src/handlers/content.js";
import { ActionRouter } from "../src/lib/router.js";
import { stubBrowserChrome } from "./helpers/chromium-chrome.js";

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH!);

it("extract only returns rendered open shadow text, including nested components", async () => {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_PATH });
  try {
    const page = await browser.newPage();
    await page.setContent(`<div id="host"></div><section hidden><div id="hiddenHost"></div></section>`);
    await page.evaluate(() => {
      const root = document.querySelector("#host")!.attachShadow({ mode: "open" });
      root.innerHTML = `<style>.price{color:red}</style><span class="price">¥99</span>
        <div hidden>旧价 ¥199</div><div style="visibility:hidden">隐藏<span style="visibility:visible">优惠</span></div>
        <div style="display:contents">包邮<span hidden>旧说明</span><div id="nested"></div></div>`;
      root.querySelector("#nested")!.attachShadow({ mode: "open" }).innerHTML = "<span>现货</span>";
      document.querySelector("#hiddenHost")!.attachShadow({ mode: "open" }).innerHTML = "<span>缺货</span>";
    });
    stubBrowserChrome(page);
    const router = new ActionRouter();
    registerContentHandlers(router);
    const res = await router.dispatch({ type: "tool_request", tool: "content.getText", args: {}, tabId: 42, requestId: "shadow" });
    expect(res.error).toBeUndefined();
    expect(String(res.result).trim().split(/\s+/)).toEqual(["¥99", "优惠", "包邮", "现货"]);
  } finally {
    vi.unstubAllGlobals();
    await browser.close();
  }
});
