/**
 * Serializes authoritative session domain policies into per-browser sync snapshots.
 */
import type {
  NormalizedDomainPolicy,
  VtxPolicyEntry,
  VtxPolicySync,
} from "@vortex-browser/shared";
import type { BrowserEntry, SessionEntry } from "./registry.js";

export function policyEntryForSession(
  session: SessionEntry,
  browser: BrowserEntry,
): VtxPolicyEntry | null {
  if (!session.domainPolicy || !session.policyId) return null;
  const tabIds: number[] = [];
  for (const [tabId, owner] of browser.tabOwner) {
    if (owner === session.sessionId) tabIds.push(tabId);
  }
  tabIds.sort((a, b) => a - b);
  return {
    sessionId: session.sessionId,
    policyId: session.policyId,
    allowedDomains: [...session.domainPolicy.allowedDomains],
    blockedDomains: [...session.domainPolicy.blockedDomains],
    tabIds,
  };
}

export function buildPolicySync(
  epoch: string,
  revision: number,
  sessions: Iterable<SessionEntry>,
  browser: BrowserEntry,
): VtxPolicySync {
  const policies: VtxPolicyEntry[] = [];
  for (const session of sessions) {
    let ownsTab = false;
    for (const owner of browser.tabOwner.values()) {
      if (owner === session.sessionId) {
        ownsTab = true;
        break;
      }
    }
    // Include sessions bound to this browser or still owning tabs here.
    if (!browser.sessions.has(session.sessionId) && !ownsTab) continue;
    const entry = policyEntryForSession(session, browser);
    if (entry) policies.push(entry);
  }
  policies.sort((a, b) => a.sessionId.localeCompare(b.sessionId));
  return { type: "policy-sync", epoch, revision, policies };
}

export function policySyncFingerprint(sync: VtxPolicySync): string {
  return JSON.stringify(sync.policies);
}

export function hasPolicyCapability(browser: BrowserEntry): boolean {
  return browser.capabilities?.has("domain-policy") === true;
}

export function normalizedPolicyDisplay(policy: NormalizedDomainPolicy | null): {
  allowedDomains: string[];
  blockedDomains: string[];
} {
  return {
    allowedDomains: policy?.allowedDomains ?? [],
    blockedDomains: policy?.blockedDomains ?? [],
  };
}
