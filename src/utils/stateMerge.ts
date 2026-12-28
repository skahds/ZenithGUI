import type {
  MessageBlock,
  PermissionRequestItem,
  PersistedState,
  TabSession,
  ToolCallItem,
  UsageStats,
} from "../types";

export type ResolvedPermStatus = "allowed" | "always_allowed" | "denied";

export function blocksContentSize(blocks?: MessageBlock[]): number {
  if (!blocks || blocks.length === 0) return 0;
  let size = blocks.length * 10;
  for (const b of blocks) {
    if (b.type === "text" || b.type === "thinking") {
      size += b.text.length;
    }
  }
  return size;
}

export function mergeToolCalls(
  local?: ToolCallItem[],
  incoming?: ToolCallItem[]
): ToolCallItem[] | undefined {
  if (!local?.length && !incoming?.length) return local ?? incoming;
  if (!local?.length) return incoming;
  if (!incoming?.length) return local;

  const incById = new Map(incoming.map((tc) => [tc.id, tc]));
  const seen = new Set<string>();
  const merged: ToolCallItem[] = [];

  for (const l of local) {
    seen.add(l.id);
    const inc = incById.get(l.id);
    if (!inc) {
      merged.push(l);
      continue;
    }
    const lFinished = l.status === "done" || l.status === "error";
    const incFinished = inc.status === "done" || inc.status === "error";
    const status: ToolCallItem["status"] =
      lFinished && !incFinished
        ? l.status
        : incFinished && !lFinished
          ? inc.status
          : l.status === "error" || inc.status === "error"
            ? "error"
            : inc.status;

    const lOut = l.output ?? "";
    const incOut = inc.output ?? "";
    const output =
      lOut.length > 0 && incOut.length === 0
        ? l.output
        : incOut.length > 0 && lOut.length === 0
          ? inc.output
          : incOut.length >= lOut.length && incOut.length > 0
            ? inc.output
            : lOut.length > 0
              ? l.output
              : (inc.output ?? l.output);

    const isError = l.isError || inc.isError ? true : (inc.isError ?? l.isError);
    merged.push({
      ...l,
      ...inc,
      input:
        Object.keys(inc.input ?? {}).length > 0 ? inc.input : (l.input ?? inc.input),
      status,
      output,
      isError,
    });
  }

  for (const inc of incoming) {
    if (!seen.has(inc.id)) {
      seen.add(inc.id);
      merged.push(inc);
    }
  }

  return merged;
}

export function mergePermissionRequests(
  local?: PermissionRequestItem[],
  incoming?: PermissionRequestItem[]
): PermissionRequestItem[] | undefined {
  if (!local?.length && !incoming?.length) return local ?? incoming;
  if (!local?.length) return incoming;
  if (!incoming?.length) return local;

  const incById = new Map(incoming.map((pr) => [pr.requestId, pr]));
  const seen = new Set<string>();
  const merged: PermissionRequestItem[] = [];

  for (const l of local) {
    seen.add(l.requestId);
    const inc = incById.get(l.requestId);
    if (!inc) {
      merged.push(l);
      continue;
    }
    const status = l.status !== "pending" ? l.status : inc.status;
    merged.push({ ...inc, ...l, status });
  }

  for (const inc of incoming) {
    if (!seen.has(inc.requestId)) {
      seen.add(inc.requestId);
      merged.push(inc);
    }
  }

  return merged;
}

function mergeUsage(base: UsageStats, other?: UsageStats): UsageStats {
  if (!other) return base;
  const otherAhead =
    other.contextUsed > base.contextUsed ||
    other.outputTokens > base.outputTokens ||
    other.inputTokens > base.inputTokens ||
    other.costUsd > base.costUsd;
  if (!otherAhead) return base;
  return {
    ...base,
    ...other,
    contextUsed: Math.max(base.contextUsed, other.contextUsed),
    outputTokens: Math.max(base.outputTokens, other.outputTokens),
    inputTokens: Math.max(base.inputTokens, other.inputTokens),
    costUsd: Math.max(base.costUsd, other.costUsd),
    contextLimit: base.contextLimit || other.contextLimit,
  };
}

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
    if (!inc || inc.harness !== cur.harness || inc.projectId !== cur.projectId || cur.delegated) {
      nextTabs.push(cur);
      continue;
    }
    const curRunning = cur.status === "running" || cur.status === "compacting";
    const curMsgIds = new Set(cur.messages.map((m) => m.id));
    const incMsgIds = new Set(inc.messages.map((m) => m.id));
    const incLast = inc.messages[inc.messages.length - 1];
    const hasCurMissingFromInc = cur.messages.some((m) => !incMsgIds.has(m.id));
    const staleIncWithNewUserMsg =
      cur.messages.length === inc.messages.length &&
      inc.updatedAt > cur.updatedAt &&
      Boolean(incLast && incLast.role === "user" && !curMsgIds.has(incLast.id)) &&
      hasCurMissingFromInc;

    const desktopWins =
      cur.messages.length > inc.messages.length ||
      (curRunning && inc.messages.length <= cur.messages.length) ||
      (cur.messages.length === inc.messages.length &&
        cur.updatedAt >= inc.updatedAt);

    const reconcileNewerMetadata = (base: TabSession): { tab: TabSession; changed: boolean } => {
      if (inc.updatedAt <= cur.updatedAt) return { tab: base, changed: false };
      let next = base;
      let changed = false;
      if (inc.approvalMode !== undefined && inc.approvalMode !== next.approvalMode) {
        next = { ...next, approvalMode: inc.approvalMode };
        changed = true;
      }
      if (inc.allowedTools !== undefined && inc.allowedTools !== next.allowedTools) {
        const mergedTools = mergeAllowedTools(next.allowedTools, inc.allowedTools);
        if (mergedTools !== next.allowedTools) {
          next = { ...next, allowedTools: mergedTools };
          changed = true;
        }
      }
      if (inc.model !== undefined && inc.model !== next.model) {
        next = { ...next, model: inc.model };
        changed = true;
      }
      if (inc.effort !== undefined && inc.effort !== next.effort) {
        next = { ...next, effort: inc.effort };
        changed = true;
      }
      return { tab: next, changed };
    };

    if (staleIncWithNewUserMsg) {
      const incResolved = collectResolvedPerms(inc);
      const applied = applyResolvedPermsToTab(cur, incResolved);
      const trailingUserMsgs: typeof inc.messages = [];
      for (let i = inc.messages.length - 1; i >= 0; i--) {
        const m = inc.messages[i];
        if (m.role === "user" && !curMsgIds.has(m.id)) {
          trailingUserMsgs.unshift(m);
        } else {
          break;
        }
      }
      let next: TabSession = {
        ...applied.tab,
        messages: [...applied.tab.messages, ...trailingUserMsgs],
        status:
          inc.status === "running" || inc.status === "compacting"
            ? inc.status
            : applied.tab.status,
        updatedAt: Math.max(cur.updatedAt, inc.updatedAt),
      };
      next = reconcileNewerMetadata(next).tab;
      modified = true;
      nextTabs.push(next);
    } else if (desktopWins) {
      const incResolved = collectResolvedPerms(inc);
      const applied = applyResolvedPermsToTab(cur, incResolved);
      const meta = reconcileNewerMetadata(applied.tab);
      if (applied.changed || meta.changed) modified = true;
      nextTabs.push(meta.tab);
    } else {
      const curResolved = collectResolvedPerms(cur);
      const applied = applyResolvedPermsToTab(inc, curResolved);
      let mergedTab: TabSession = applied.tab;
      if (!mergedTab.cliSessionId && cur.cliSessionId) {
        mergedTab = { ...mergedTab, cliSessionId: cur.cliSessionId };
      }
      if (cur.decoration && !mergedTab.decoration) {
        mergedTab = { ...mergedTab, decoration: cur.decoration };
      } else if (cur.decoration) {
        mergedTab = { ...mergedTab, decoration: cur.decoration };
      }
      if (cur.titleLocked) {
        mergedTab = { ...mergedTab, title: cur.title, titleLocked: true };
      }
      const nextUsage = mergeUsage(mergedTab.usage, cur.usage);
      if (nextUsage !== mergedTab.usage) {
        mergedTab = { ...mergedTab, usage: nextUsage };
      }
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
  wasRecentlyFinishedLocally?: (tabId: string) => boolean;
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
    if (!localTab || localTab.harness !== incTab.harness || localTab.projectId !== incTab.projectId ||
        incTab.delegated || localTab.delegated) return incTab;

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

    const localLast = localTab.messages[localTab.messages.length - 1];
    const incLast = incTab.messages[incTab.messages.length - 1];
    // Guard against flipping a freshly finished local turn back to "running"
    // using mobile's own clock (avoids cross-device clock skew issues).
    const recentlyFinished =
      opts?.wasRecentlyFinishedLocally?.(incTab.id) ?? false;
    const localJustFinished =
      !isStreamingLocally &&
      recentlyFinished &&
      localTab.status === "idle" &&
      localLast?.role === "assistant" &&
      !localLast.isStreaming &&
      (incTab.status === "running" || incTab.status === "compacting") &&
      localTab.messages.length >= incTab.messages.length;
    const resolvedStatus = localJustFinished ? localTab.status : incTab.status;
    const forceNotStreaming =
      resolvedStatus === "idle" || resolvedStatus === "error";

    if (isStreamingLocally || isTabActive) {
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
            return forceNotStreaming && lm.isStreaming
              ? { ...lm, isStreaming: false }
              : lm;
          }
          const thinking =
            (im.thinking?.length ?? 0) > (lm.thinking?.length ?? 0)
              ? im.thinking
              : lm.thinking;
          const content =
            (im.content?.length ?? 0) > (lm.content?.length ?? 0)
              ? im.content
              : lm.content;
          const toolCalls = mergeToolCalls(lm.toolCalls, im.toolCalls);
          const permissionRequests = mergePermissionRequests(
            lm.permissionRequests,
            im.permissionRequests
          );
          const blocks =
            blocksContentSize(im.blocks) > blocksContentSize(lm.blocks)
              ? im.blocks
              : lm.blocks;
          const completedAt = im.completedAt ?? lm.completedAt;
          const isStreaming = forceNotStreaming ? false : lm.isStreaming;
          return {
            ...lm,
            thinking,
            content,
            toolCalls,
            permissionRequests,
            blocks,
            completedAt,
            isStreaming,
          };
        });
        const acceptIncTitle =
          Boolean(incTab.titleLocked) ||
          (Boolean(incTab.title) &&
            incTab.title !== patched.title &&
            incTab.title !== "New Chat");
        const mergedTab: TabSession = {
          ...patched,
          messages: mergedMessages,
          status: resolvedStatus,
          usage: mergeUsage(patched.usage, incTab.usage),
          title: acceptIncTitle ? incTab.title : patched.title,
          titleLocked: acceptIncTitle
            ? (incTab.titleLocked ?? patched.titleLocked)
            : patched.titleLocked,
          model: incTab.model || patched.model,
          effort: incTab.effort ?? patched.effort,
          approvalMode: incTab.approvalMode ?? patched.approvalMode,
          decoration: incTab.decoration ?? patched.decoration,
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
    let patched = applyResolvedPermsToTab(incTab, localResolved).tab;

    if (localTab.messages.length === patched.messages.length) {
      let msgsChanged = false;
      const mergedMessages = patched.messages.map((im, i) => {
        const lm = localTab.messages[i];
        if (
          !lm ||
          (lm.id !== im.id &&
            !(
              i === patched.messages.length - 1 &&
              lm.role === "assistant" &&
              im.role === "assistant"
            ))
        ) {
          if (localJustFinished && im.isStreaming) {
            msgsChanged = true;
            return { ...im, isStreaming: false };
          }
          return im;
        }
        const toolCalls = mergeToolCalls(lm.toolCalls, im.toolCalls);
        const permissionRequests = mergePermissionRequests(
          lm.permissionRequests,
          im.permissionRequests
        );
        const content =
          (lm.content?.length ?? 0) > (im.content?.length ?? 0)
            ? lm.content
            : im.content;
        const thinking =
          (lm.thinking?.length ?? 0) > (im.thinking?.length ?? 0)
            ? lm.thinking
            : im.thinking;
        const blocks =
          blocksContentSize(lm.blocks) > blocksContentSize(im.blocks)
            ? lm.blocks
            : im.blocks;
        const completedAt = im.completedAt ?? lm.completedAt;
        const isStreaming = localJustFinished ? false : im.isStreaming;

        if (
          toolCalls !== im.toolCalls ||
          permissionRequests !== im.permissionRequests ||
          content !== im.content ||
          thinking !== im.thinking ||
          blocks !== im.blocks ||
          completedAt !== im.completedAt ||
          isStreaming !== im.isStreaming
        ) {
          msgsChanged = true;
          return {
            ...im,
            content,
            thinking,
            toolCalls,
            permissionRequests,
            blocks,
            completedAt,
            isStreaming,
          };
        }
        return im;
      });
      if (msgsChanged) {
        patched = { ...patched, messages: mergedMessages };
      }
    }

    if (localJustFinished) {
      patched = { ...patched, status: resolvedStatus };
    }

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
