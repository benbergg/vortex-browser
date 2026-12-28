import { raceTimeout, TIMED_OUT } from "./race-timeout.js";

type PostText =
  | { status: "read"; text: string; truncated: boolean }
  | { status: "missing" | "ambiguous" | "invalid_selector" | "empty" | "unavailable" };

// 由 Chrome 序列化到隔离世界，不引用模块变量。
export function readTextLeaf(css: string): PostText {
  let nodes: NodeListOf<Element>;
  try {
    nodes = document.querySelectorAll(css);
  } catch (error) {
    if (error instanceof DOMException && error.name === "SyntaxError") return { status: "invalid_selector" };
    throw error;
  }
  if (!nodes.length) return { status: "missing" };
  if (nodes.length > 1) return { status: "ambiguous" };
  const leaf = nodes[0];
  if (!(leaf instanceof HTMLElement) || leaf.childElementCount || leaf.shadowRoot ||
      leaf.matches("input,textarea,select,option,button,script,style,template")) return { status: "unavailable" };
  const rect = leaf.getBoundingClientRect();
  if (!rect.width || !rect.height) return { status: "empty" };
  for (let node: Element | null = leaf; node; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (node.hasAttribute("hidden") || style.display === "none" || style.visibility !== "visible" ||
        style.opacity === "0" || style.contentVisibility === "hidden") return { status: "empty" };
  }
  const text = leaf.innerText.trim();
  if (!text) return { status: "empty" };
  let end = 0, count = 0;
  for (const char of text) {
    if (count++ === 512) break;
    end += char.length;
  }
  return { status: "read", text: text.slice(0, end), truncated: end < text.length };
}

export async function readClickText(tabId: number, documentId: string, css: string, deadlineAt?: number): Promise<PostText> {
  const unavailable: PostText = { status: "unavailable" };
  if (deadlineAt === undefined) return unavailable;
  const ms = Math.min(300, Math.floor(deadlineAt - performance.now() - 50));
  if (ms <= 0) return unavailable;
  try {
    const results = await raceTimeout(chrome.scripting.executeScript({
      target: { tabId, documentIds: [documentId] }, world: "ISOLATED", func: readTextLeaf, args: [css],
    }), ms);
    if (results === TIMED_OUT || results.length !== 1) return unavailable;
    const [entry] = results;
    return entry.frameId === 0 && entry.documentId === documentId ? entry.result ?? unavailable : unavailable;
  } catch (error) {
    console.warn("[vortex.dom] post-click injection failed", error instanceof Error ? error.name : "unknown");
    return unavailable;
  }
}
