import type { PersistedState, TabSession } from "../types";

export type ResolvedPermStatus = "allowed" | "always_allowed" | "denied";

export function collectResolvedPerms(
  tab: TabSession
): Map<string, ResolvedPermStatus> {
  const resolved = new Map<string, ResolvedPermStatus>();
  for (const msg of tab.messages) {
    for (const perm of msg.permissionRequests ?? []) {
      if (perm.status !== "pending") {
        resolved.set(perm.requestId, perm.status);
      }
    }
  }
  return resolved;
}

export function applyResolvedPermsToTab(
  tab: TabSession,
  resolved: Map<string, ResolvedPermStatus>
): { tab: TabSession; changed: boolean } {
  if (resolved.size === 0) return { tab, changed: false };
  let changed = false;
  const messages = tab.messages.map((msg) => {
    if (!msg.permissionRequests?.length) return msg;
    let msgChanged = false;
    const permissionRequests = msg.permissionRequests.map((perm) => {
      if (perm.status === "pending") {
        const nextStatus = resolved.get(perm.requestId);
        if (nextStatus) {
          msgChanged = true;
          changed = true;
          return { ...perm, status: nextStatus };
        }
      }
      return perm;
    });
    return msgChanged ? { ...msg, permissionRequests } : msg;
  });
  return changed
    ? { tab: { ...tab, messages }, changed: true }
    : { tab, changed: false };
}

/**
 * Merges incoming tabs from mobile into the desktop's current tab list.
 * Desktop wins when it has more messages, is actively streaming/compacting
 * with at least as many messages, or has the same message count and a newer
 * updatedAt timestamp. Resolved permissions are reconciled in both directions.
 */
export function mergeDesktopTabsFromMobile(
  prevTabs: TabSession[],
  incomingTabs: TabSession[],
  explicitCloseId: string | null
): { tabs: TabSession[]; modified: boolean } {
  const incomingById = new Map(incomingTabs.map((t) => [t.id, t]));
  const nextTabs: TabSession[] = [];
  const seenIds = new Set<string>();
  let modified = false;

  for (const cur of prevTabs) {
    if (explicitCloseId && cur.id === explicitCloseId) {
      modified = true;
      continue;
    }
    seenIds.add(cur.id);
    const inc = incomingById.get(cur.id);
    if (!inc) {
      nextTabs.push(cur);
      continue;
    }
    const curRunning = cur.status === "running" || cur.status === "compacting";
    const desktopWins =
      cur.messages.length > inc.messages.length ||
      (curRunning && inc.messages.length <= cur.messages.length) ||
      (cur.messages.length === inc.messages.length &&
        cur.updatedAt >= inc.updatedAt);

    if (desktopWins) {
      const incResolved = collectResolvedPerms(inc);
      const applied = applyResolvedPermsToTab(cur, incResolved);
      if (applied.changed) modified = true;
      nextTabs.push(applied.tab);
    } else {
      const curResolved = collectResolvedPerms(cur);
      const applied = applyResolvedPermsToTab(inc, curResolved);
      const mergedTab =
        !applied.tab.cliSessionId && cur.cliSessionId
          ? { ...applied.tab, cliSessionId: cur.cliSessionId }
          : applied.tab;
      modified = true;
      nextTabs.push(mergedTab);
    }
  }

  for (const inc of incomingTabs) {
    if (explicitCloseId && inc.id === explicitCloseId) continue;
    if (!seenIds.has(inc.id)) {
      seenIds.add(inc.id);
      nextTabs.push(inc);
      modified = true;
    }
  }

  return { tabs: modified ? nextTabs : prevTabs, modified };
}

export function mergeAllowedTools(base: string, extra: string): string {
  const parts = base
    .split(/[,\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
  for (const p of extra
    .split(/[,\n]/)
    .map((s) => s.trim())
    .filter(Boolean)) {
    if (!parts.includes(p)) parts.push(p);
  }
  return parts.join(", ");
}

export interface MergeAuthoritativeStateOptions {
  preferLocalActive?: boolean;
  preferredActiveId?: string | null;
  isStreamingLocally?: (tabId: string) => boolean;
  onRunFinished?: (tabId: string) => void;
}

/**
 * Merges an authoritative state snapshot (from desktop) into the mobile
 * client's current state. Preserves newer local streaming chunks, merges
 * fuller message fields (thinking/content/toolCalls/blocks) so neither side
 * loses output, reconciles resolved permissions in both directions, and
 * merges allowedTools.
 */
export function mergeAuthoritativeState(
  prev: PersistedState | null,
  incoming: PersistedState,
  opts?: MergeAuthoritativeStateOptions
): PersistedState {
  if (!prev) return incoming;
  const prevById = new Map(prev.tabs.map((t) => [t.id, t]));
  const mergedTabs = incoming.tabs.map((incTab) => {
    const localTab = prevById.get(incTab.id);
    if (!localTab) return incTab;

    const isStreamingLocally = opts?.isStreamingLocally?.(incTab.id) ?? false;
    const isTabActive =
      incTab.status === "running" ||
      incTab.status === "compacting" ||
      localTab.status === "running" ||
      localTab.status === "compacting";

    // If desktop explicitly finished a run, clear stale run tracking on mobile
    if (
      isStreamingLocally &&
      incTab.status !== "running" &&
      incTab.status !== "compacting"
    ) {
      opts?.onRunFinished?.(incTab.id);
    }

    if (isStreamingLocally || isTabActive) {
      const localLast = localTab.messages[localTab.messages.length - 1];
      const incLast = incTab.messages[incTab.messages.length - 1];
      const localAhead =
        localTab.messages.length > incTab.messages.length ||
        (localTab.messages.length === incTab.messages.length &&
          ((localLast?.content?.length ?? 0) > (incLast?.content?.length ?? 0) ||
            (localLast?.thinking?.length ?? 0) >
              (incLast?.thinking?.length ?? 0) ||
            (localLast?.toolCalls?.length ?? 0) >
              (incLast?.toolCalls?.length ?? 0) ||
            (localLast?.permissionRequests?.length ?? 0) >
              (incLast?.permissionRequests?.length ?? 0)));
      if (localAhead && (isStreamingLocally || localLast?.role === "assistant")) {
        const incResolved = collectResolvedPerms(incTab);
        const patched = applyResolvedPermsToTab(localTab, incResolved).tab;
        // Merge fuller fields from incoming snapshot so neither side loses COT/reply
        const mergedMessages = patched.messages.map((lm, i) => {
          const im = incTab.messages[i];
          if (
            !im ||
            (lm.id !== im.id &&
              !(
                i === patched.messages.length - 1 &&
                lm.role === "assistant" &&
                im.role === "assistant"
              ))
          ) {
            return lm;
          }
          const thinking =
            (im.thinking?.length ?? 0) > (lm.thinking?.length ?? 0)
              ? im.thinking
              : lm.thinking;
          const content =
            (im.content?.length ?? 0) > (lm.content?.length ?? 0)
              ? im.content
              : lm.content;
          const toolCalls =
            (im.toolCalls?.length ?? 0) > (lm.toolCalls?.length ?? 0)
              ? im.toolCalls
              : lm.toolCalls;
          const blocks =
            (im.blocks?.length ?? 0) > (lm.blocks?.length ?? 0)
              ? im.blocks
              : lm.blocks;
          return { ...lm, thinking, content, toolCalls, blocks };
        });
        const mergedTab: TabSession = {
          ...patched,
          messages: mergedMessages,
          status: incTab.status,
          cliSessionId: incTab.cliSessionId ?? patched.cliSessionId,
        };
        return incTab.allowedTools !== mergedTab.allowedTools
          ? {
              ...mergedTab,
              allowedTools: mergeAllowedTools(
                mergedTab.allowedTools,
                incTab.allowedTools
              ),
            }
          : mergedTab;
      }
    }

    const localResolved = collectResolvedPerms(localTab);
    const patched = applyResolvedPermsToTab(incTab, localResolved).tab;
    const keepLocalTools =
      localResolved.size > 0 && localTab.allowedTools !== patched.allowedTools;
    return keepLocalTools
      ? {
          ...patched,
          allowedTools: mergeAllowedTools(
            patched.allowedTools,
            localTab.allowedTools
          ),
        }
      : patched;
  });

  const merged: PersistedState = { ...incoming, tabs: mergedTabs };
  const desiredActive =
    opts?.preferLocalActive && opts.preferredActiveId
      ? opts.preferredActiveId
      : prev.activeTabId;
  if (!desiredActive) return merged;
  const keepActive = merged.tabs.some((t) => t.id === desiredActive);
  return keepActive ? { ...merged, activeTabId: desiredActive } : merged;
}
