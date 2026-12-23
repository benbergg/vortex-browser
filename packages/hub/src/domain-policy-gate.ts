/**
 * Hub-side domain policy decisions, gate rules and stable error payloads.
 */
import {
  VtxErrorCode,
  DomainPolicyActions,
  getDomainPolicyDecision,
  isAboutBlankUrl,
  isHttpUrl,
  vtxError,
  type NormalizedDomainPolicy,
  type VtxErrorPayload,
} from "@vortex-browser/shared";

export const DOMAIN_POLICY_ACTIONS = new Set<string>(Object.values(DomainPolicyActions));

/** Actions that never target an existing tab's content and stay allowed under a policy. */
export const DOMAIN_POLICY_EXEMPT_ACTIONS = new Set([
  "tab.list",
  "tab.close",
  "diagnostics.version",
  "events.drain",
  "code.next",
  "code.cancel",
]);

const NEW_TAB_INTERNAL_RE = /^(?:chrome|edge):\/\/(?:newtab|startpage)(?:\/|$)/i;

export type DomainPolicyBlockReason =
  | "allowedDomains"
  | "blockedDomains"
  | "unsupported-scheme"
  | "url-unavailable";

/** Browser-internal blank/new-tab pages are allowed as a navigation starting point under a policy. */
export function isBlankOrNewTabUrl(url: string): boolean {
  return isAboutBlankUrl(url) || NEW_TAB_INTERNAL_RE.test(url);
}

/**
 * Destination checks (`page.navigate`, `tab.create({url})`): under an active policy only
 * http(s) URLs matching the policy or exact about:blank are allowed.
 */
export function evaluateDestinationUrl(
  url: string,
  policy: NormalizedDomainPolicy | null,
): DomainPolicyBlockReason | null {
  if (!policy) return null;
  if (isAboutBlankUrl(url)) return null;
  if (!isHttpUrl(url)) return "unsupported-scheme";
  const decision = getDomainPolicyDecision(url, policy);
  return decision.action === "block" ? decision.reason : null;
}

/**
 * Current-tab checks: http(s) pages are evaluated against the policy; blank/new-tab
 * internal pages are allowed so a freshly created tab can navigate to an allowed URL;
 * other schemes are rejected while a policy is active.
 */
export function evaluateCurrentTabUrl(
  url: string | undefined | null,
  policy: NormalizedDomainPolicy | null,
): DomainPolicyBlockReason | null {
  if (!policy) return null;
  if (!url) return null;
  if (isBlankOrNewTabUrl(url)) return null;
  if (!isHttpUrl(url)) return "unsupported-scheme";
  const decision = getDomainPolicyDecision(url, policy);
  return decision.action === "block" ? decision.reason : null;
}

export function isTabAllowedForPolicy(
  url: string | undefined | null,
  policy: NormalizedDomainPolicy | null,
): boolean {
  return evaluateCurrentTabUrl(url, policy) === null;
}

export function hostnameOf(url: string): string | null {
  try {
    return new URL(url).hostname || null;
  } catch {
    return null;
  }
}

export function domainPolicyBlockedPayload(args: {
  policyId: string | null;
  action: string;
  url?: string;
  tabId?: number;
  reason: DomainPolicyBlockReason;
  hostname?: string | null;
}): VtxErrorPayload {
  const shownUrl = args.url ?? "(unknown URL)";
  return vtxError(
    VtxErrorCode.DOMAIN_POLICY_BLOCKED,
    `Action ${args.action} blocked by session domain policy (${args.reason}): ${shownUrl}`,
    {
      ...(args.tabId !== undefined ? { tabId: args.tabId } : {}),
      extras: {
        policyId: args.policyId,
        action: args.action,
        url: args.url ?? null,
        hostname: args.hostname ?? (args.url ? hostnameOf(args.url) : null),
        reason: args.reason,
        ...(args.tabId !== undefined ? { tabId: args.tabId } : {}),
      },
    },
  ).toJSON();
}

export function domainPolicyUnavailablePayload(args: {
  action: string;
  reason: "missing-capability" | "sync-timeout" | "sync-failed";
  message?: string;
  cause?: VtxErrorPayload;
}): VtxErrorPayload {
  const message = args.message ??
    (args.reason === "missing-capability"
      ? `Browser does not support the domain policy capability required by ${args.action}`
      : args.reason === "sync-timeout"
        ? `Timed out waiting for the extension to apply the domain policy before ${args.action}`
        : `Domain policy sync failed before ${args.action}`);
  return vtxError(
    VtxErrorCode.DOMAIN_POLICY_UNAVAILABLE,
    message,
    {
      extras: {
        action: args.action,
        reason: args.reason,
        ...(args.cause ? { cause: args.cause } : {}),
      },
    },
  ).toJSON();
}

export function domainPolicySyncFailedPayload(action: string, cause?: VtxErrorPayload): VtxErrorPayload {
  return vtxError(
    VtxErrorCode.DOMAIN_POLICY_BLOCKED,
    `Domain policy sync failed; refusing ${action} (${cause?.message ?? "extension could not apply DNR policy"})`,
    {
      extras: {
        action,
        reason: "policy-sync-failed",
        ...(cause ? { cause } : {}),
      },
    },
  ).toJSON();
}
