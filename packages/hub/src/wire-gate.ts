/**
 * Author: qingwa
 * Description: Wire-version compatibility payloads shared by hub WS/HTTP/router gates.
 */
import {
  negotiateWireCompatibility,
  VTX_WIRE_RANGE,
  vtxError,
  VtxErrorCode,
  type VtxErrorPayload,
  type WireCompatibility,
  type WireRange,
} from "@vortex-browser/shared";
import type { BrowserEntry } from "./registry.js";

export const HUB_WIRE_RANGE: WireRange = VTX_WIRE_RANGE;

function formatWireValue(value: unknown): string {
  if (value === undefined || value === null) return "missing";
  if (typeof value === "number" && Number.isInteger(value) && value > 0) return String(value);
  return "unreadable";
}

function rangeLabel(): string {
  return `${HUB_WIRE_RANGE.min}-${HUB_WIRE_RANGE.max}`;
}

export function clientWireIncompatible(
  reported: unknown,
  verdict: WireCompatibility,
  peer = "client",
): VtxErrorPayload {
  const shown = formatWireValue(reported);
  const required = rangeLabel();
  const hint = `Wire protocol mismatch: ${peer} reported wire version ${shown}, this hub supports ${required}. Update and restart both ends to a compatible version, then retry the action.`;
  return vtxError(
    VtxErrorCode.WIRE_VERSION_INCOMPATIBLE,
    `${peer} wire version ${shown} is incompatible with this hub (supports ${required}, verdict: ${verdict})`,
    { extras: { peer, reported: typeof reported === "number" ? reported : null, verdict, required: HUB_WIRE_RANGE } },
    { hint },
  ).toJSON();
}

export function browserWireVerdict(browser: Pick<BrowserEntry, "serverWireVersion" | "extensionWireVersion">): {
  server: WireCompatibility;
  extension: WireCompatibility;
} {
  return {
    server: negotiateWireCompatibility(HUB_WIRE_RANGE, browser.serverWireVersion),
    extension: negotiateWireCompatibility(HUB_WIRE_RANGE, browser.extensionWireVersion),
  };
}

export function browserWireIncompatible(browser: BrowserEntry): VtxErrorPayload {
  const verdict = browser.wireVerdict ?? browserWireVerdict(browser);
  const serverShown = formatWireValue(browser.serverWireVersion);
  const extensionShown = formatWireValue(browser.extensionWireVersion);
  const required = rangeLabel();
  const message =
    `Browser agent wire versions are incompatible with this hub (supports ${required}): ` +
    `server=${serverShown} (${verdict.server}), extension=${extensionShown} (${verdict.extension})`;
  const hint =
    `Wire protocol mismatch: browser server=${serverShown} (${verdict.server}), extension=${extensionShown} ` +
    `(${verdict.extension}), hub supports ${required}. Update the extension and hub, then retry the action.`;
  return vtxError(
    VtxErrorCode.WIRE_VERSION_INCOMPATIBLE,
    message,
    { extras: { required: HUB_WIRE_RANGE, serverWireVersion: browser.serverWireVersion ?? null, extensionWireVersion: browser.extensionWireVersion ?? null, verdict } },
    { hint },
  ).toJSON();
}

export function isBrowserWireCompatible(browser: Pick<BrowserEntry, "wireCompatible">): boolean {
  return browser.wireCompatible !== false;
}
