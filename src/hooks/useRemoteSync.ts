import {
  useEffect,
  useRef,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { closeCliTab, fetchRemoteControlStatus } from "../cliAdapter";
import { discussorTabId } from "../delegation";
import { isTauriRuntime } from "../platform";
import { makeId, savePersistedState } from "../store";
import { mergeDesktopTabsFromMobile } from "../utils/stateMerge";
import {
  appendMessageBlockRef,
  appendMessageDelta,
} from "./useStreamingDeltas";
import type {
  ApprovalMode,
  ChatMessage,
  ClosedTabRecord,
  LastModelSelection,
  NormalizedEvent,
  Project,
  RemoteControlStatus,
  TabSession,
} from "../types";

export interface UseRemoteSyncOptions {
  hydrated: boolean;
  mobileServerRunning?: boolean;
  projects: Project[];
  tabs: TabSession[];
  activeTabId: string | null;
  closedTabs: ClosedTabRecord[];
  lastSelection: LastModelSelection | null;
  lastApprovalMode: ApprovalMode | null;
  tabsRef: MutableRefObject<TabSession[]>;
  abortControllers: MutableRefObject<Map<string, AbortController>>;
  remoteStatuses: RemoteControlStatus[];
  setRemoteStatuses: Dispatch<SetStateAction<RemoteControlStatus[]>>;
  setProjects: Dispatch<SetStateAction<Project[]>>;
  setTabs: Dispatch<SetStateAction<TabSession[]>>;
  setActiveTabId: Dispatch<SetStateAction<string>>;
}

function parseRunSeq(runId: string): number {
  const idx = runId.lastIndexOf("-");
  if (idx < 0) return -1;
  const n = Number.parseInt(runId.slice(idx + 1), 10);
  return Number.isFinite(n) ? n : -1;
}

export function useRemoteSync({
  hydrated,
  mobileServerRunning = true,
  projects,
  tabs,
  activeTabId,
  closedTabs,
  lastSelection,
  lastApprovalMode,
  tabsRef,
  abortControllers,
  remoteStatuses,
  setRemoteStatuses,
  setProjects,
  setTabs,
  setActiveTabId,
}: UseRemoteSyncOptions) {
  const anyRemoteRunning = remoteStatuses.some((r) => r.running);
  useEffect(() => {
    if (!anyRemoteRunning) return;
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      fetchRemoteControlStatus()
        .then((list) => setRemoteStatuses(list))
        .catch(() => {});
    }, 2500);
    return () => window.clearInterval(timer);
  }, [anyRemoteRunning, setRemoteStatuses]);

  const projectsRef = useRef<Project[]>(projects);
  projectsRef.current = projects;

  const remoteRunIdByTabRef = useRef<Map<string, string>>(new Map());
  const skipNextSaveRef = useRef(false);
  const didInitSyncRef = useRef(false);
  const prevStructuralSigRef = useRef("");
  const prevNonDraftSigRef = useRef("");
  const prevRunningCountRef = useRef(0);
  const mobileServerRunningRef = useRef(mobileServerRunning);
  mobileServerRunningRef.current = mobileServerRunning;

  const runningCount = tabs.filter(
    (t) => t.status === "running" || t.status === "compacting"
  ).length;
  const anyTabRunning = runningCount > 0;
  const structuralSig = [
    projects.map((p) => p.id).join(","),
    ...tabs.map(
      (t) =>
        `${t.id}|${t.harness}|${t.delegated}|${JSON.stringify(t.discussor)}|${t.delegationStage}|${t.status}|${t.title}|${t.messages.length}|${t.model}|${t.effort ?? ""}|${t.approvalMode}|${t.allowedTools}|${t.cliSessionId ?? ""}|${t.projectId ?? ""}`
    ),
  ].join(";;");
  const nonDraftSig = [
    structuralSig,
    activeTabId ?? "",
    closedTabs.length,
    closedTabs[0]?.tab.id ?? "",
    lastSelection ? `${lastSelection.harness}:${lastSelection.model}` : "",
    lastApprovalMode ?? "",
    projects.map((p) => `${p.id}:${p.name}:${p.lastUsedAt}`).join(","),
    ...tabs.map((t) => {
      const lastMsg = t.messages[t.messages.length - 1];
      return `${t.id}|${t.titleLocked ? 1 : 0}|${t.draftAttachments?.length ?? 0}|${t.queuedPrompts?.length ?? 0}|${t.usage.contextUsed}|${t.decoration.icon}:${t.decoration.color}:${t.decoration.frame}|${lastMsg ? `${lastMsg.id}:${lastMsg.content.length}:${lastMsg.thinking?.length ?? 0}:${lastMsg.toolCalls?.length ?? 0}:${lastMsg.permissionRequests?.length ?? 0}:${lastMsg.isStreaming ? 1 : 0}` : ""}`;
    }),
  ].join(";;");

  // Immediately save on run completion & structural changes, push silent
  // throttled live-state updates during pure token streaming (only when mobile
  // server is running, excluding closedTabs and base64 previews), and debounce
  // idle saves at 600ms for structural/message changes or 4000ms for draft-only edits.
  const lastLiveSyncAtRef = useRef(0);
  const liveSyncTimerRef = useRef<number | null>(null);
  const idleSaveTimerRef = useRef<number | null>(null);
  const idleSaveIsDraftOnlyRef = useRef(false);
  const latestStateRef = useRef<{
    projects: Project[];
    tabs: TabSession[];
    activeTabId: string | null;
    closedTabs: ClosedTabRecord[];
    lastSelection: LastModelSelection | null;
    lastApprovalMode: ApprovalMode | null;
  } | null>(null);
  latestStateRef.current = {
    projects,
    tabs,
    activeTabId,
    closedTabs,
    lastSelection,
    lastApprovalMode,
  };

  useEffect(() => {
    if (!hydrated) return;

    if (!didInitSyncRef.current) {
      didInitSyncRef.current = true;
      prevStructuralSigRef.current = structuralSig;
      prevNonDraftSigRef.current = nonDraftSig;
      prevRunningCountRef.current = runningCount;
      return;
    }

    if (skipNextSaveRef.current) {
      skipNextSaveRef.current = false;
      prevStructuralSigRef.current = structuralSig;
      prevNonDraftSigRef.current = nonDraftSig;
      prevRunningCountRef.current = runningCount;
      return;
    }

    const structuralChanged = structuralSig !== prevStructuralSigRef.current;
    const nonDraftChanged = nonDraftSig !== prevNonDraftSigRef.current;
    const runJustFinished = runningCount < prevRunningCountRef.current;
    prevStructuralSigRef.current = structuralSig;
    prevNonDraftSigRef.current = nonDraftSig;
    prevRunningCountRef.current = runningCount;

    const clearTimers = () => {
      if (liveSyncTimerRef.current !== null) {
        window.clearTimeout(liveSyncTimerRef.current);
        liveSyncTimerRef.current = null;
      }
      if (idleSaveTimerRef.current !== null) {
        window.clearTimeout(idleSaveTimerRef.current);
        idleSaveTimerRef.current = null;
        idleSaveIsDraftOnlyRef.current = false;
      }
    };

    if (runJustFinished || (anyTabRunning && structuralChanged)) {
      clearTimers();
      lastLiveSyncAtRef.current = Date.now();
      void savePersistedState({
        version: 1,
        projects,
        tabs,
        activeTabId,
        closedTabs,
        lastSelection,
        lastApprovalMode,
      });
    } else if (anyTabRunning && isTauriRuntime()) {
      if (idleSaveTimerRef.current !== null) {
        window.clearTimeout(idleSaveTimerRef.current);
        idleSaveTimerRef.current = null;
        idleSaveIsDraftOnlyRef.current = false;
      }
      if (!mobileServerRunningRef.current) {
        if (liveSyncTimerRef.current !== null) {
          window.clearTimeout(liveSyncTimerRef.current);
          liveSyncTimerRef.current = null;
        }
        return;
      }
      const pushLive = () => {
        liveSyncTimerRef.current = null;
        if (!mobileServerRunningRef.current) return;
        const snap = latestStateRef.current;
        if (!snap) return;
        lastLiveSyncAtRef.current = Date.now();
        const sanitizedTabs = snap.tabs.map((t) =>
          t.draftAttachments?.some((a) => a.previewDataUrl)
            ? {
                ...t,
                draftAttachments: t.draftAttachments.map(
                  ({ previewDataUrl: _drop, ...rest }) => rest
                ),
              }
            : t
        );
        void invoke("sync_mobile_live_state", {
          json: JSON.stringify({
            version: 1,
            ...snap,
            tabs: sanitizedTabs,
            closedTabs: [],
          }),
          broadcast: false,
        }).catch(() => {});
      };
      const elapsed = Date.now() - lastLiveSyncAtRef.current;
      if (elapsed >= 800) {
        if (liveSyncTimerRef.current !== null) {
          window.clearTimeout(liveSyncTimerRef.current);
          liveSyncTimerRef.current = null;
        }
        pushLive();
      } else if (liveSyncTimerRef.current === null) {
        liveSyncTimerRef.current = window.setTimeout(pushLive, 800 - elapsed);
      }
    } else if (!anyTabRunning) {
      if (liveSyncTimerRef.current !== null) {
        window.clearTimeout(liveSyncTimerRef.current);
        liveSyncTimerRef.current = null;
      }
      // Keep an already-scheduled faster (non-draft) save intact if only draft changed afterwards
      const isDraftOnly = !nonDraftChanged;
      if (
        isDraftOnly &&
        idleSaveTimerRef.current !== null &&
        !idleSaveIsDraftOnlyRef.current
      ) {
        return;
      }
      if (idleSaveTimerRef.current !== null) {
        window.clearTimeout(idleSaveTimerRef.current);
      }
      idleSaveIsDraftOnlyRef.current = isDraftOnly;
      const delayMs = isDraftOnly ? 4000 : 600;
      idleSaveTimerRef.current = window.setTimeout(() => {
        idleSaveTimerRef.current = null;
        idleSaveIsDraftOnlyRef.current = false;
        const snap = latestStateRef.current;
        if (!snap) return;
        void savePersistedState({
          version: 1,
          ...snap,
        });
      }, delayMs);
    }
  }, [
    hydrated,
    anyTabRunning,
    runningCount,
    structuralSig,
    nonDraftSig,
    projects,
    tabs,
    activeTabId,
    closedTabs,
    lastSelection,
    lastApprovalMode,
  ]);

  useEffect(() => {
    return () => {
      if (liveSyncTimerRef.current !== null) {
        window.clearTimeout(liveSyncTimerRef.current);
        liveSyncTimerRef.current = null;
      }
      if (idleSaveTimerRef.current !== null) {
        window.clearTimeout(idleSaveTimerRef.current);
        idleSaveTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!hydrated) return;
    const onBeforeUnload = () => {
      void savePersistedState({
        version: 1,
        projects,
        tabs: tabsRef.current,
        activeTabId,
        closedTabs,
        lastSelection,
        lastApprovalMode,
      });
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [
    hydrated,
    projects,
    tabsRef,
    activeTabId,
    closedTabs,
    lastSelection,
    lastApprovalMode,
  ]);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let unlisten: (() => void) | undefined;
    listen<{
      projects?: Project[];
      tabs?: TabSession[];
      activeTabId?: string | null;
      closedTabId?: string | null;
    }>("mobile-state-updated", (ev) => {
      const payload = ev.payload;
      if (!payload) return;

      const explicitCloseId =
        typeof payload.closedTabId === "string" && payload.closedTabId
          ? payload.closedTabId
          : null;

      if (explicitCloseId) {
        const controller = abortControllers.current.get(explicitCloseId);
        if (controller) {
          controller.abort();
          abortControllers.current.delete(explicitCloseId);
        }
        remoteRunIdByTabRef.current.delete(explicitCloseId);
        void closeCliTab(explicitCloseId);
        void closeCliTab(discussorTabId(explicitCloseId));
      }

      // Compute synchronously BEFORE calling setProjects/setTabs so React 19
      // async state updaters don't miss skipNextSaveRef.
      let projectsChanged = false;
      if (Array.isArray(payload.projects) && payload.projects.length > 0) {
        const existingIds = new Set(projectsRef.current.map((p) => p.id));
        projectsChanged = payload.projects.some((p) => p && !existingIds.has(p.id));
      }

      let tabsChanged = false;
      if (Array.isArray(payload.tabs)) {
        tabsChanged = mergeDesktopTabsFromMobile(
          tabsRef.current,
          payload.tabs,
          explicitCloseId
        ).modified;
      }

      if (projectsChanged || tabsChanged) {
        skipNextSaveRef.current = true;
      }

      if (Array.isArray(payload.projects) && payload.projects.length > 0) {
        setProjects((prev) => {
          const existingIds = new Set(prev.map((p) => p.id));
          const added = payload.projects!.filter((p) => p && !existingIds.has(p.id));
          if (added.length === 0) return prev;
          return [...prev, ...added];
        });
      }

      if (Array.isArray(payload.tabs)) {
        setTabs((prev) => {
          const result = mergeDesktopTabsFromMobile(
            prev,
            payload.tabs!,
            explicitCloseId
          );
          if (!result.modified) return prev;
          return result.tabs;
        });

        // Only update desktop activeTabId if desktop currently has none or its active tab was explicitly closed
        if (explicitCloseId) {
          setActiveTabId((prev) => {
            if (prev && prev !== explicitCloseId) return prev;
            const remaining = payload.tabs!.filter((t) => t.id !== explicitCloseId);
            return remaining[0]?.id ?? "";
          });
        } else if (typeof payload.activeTabId === "string" && payload.activeTabId) {
          setActiveTabId((prev) => prev || payload.activeTabId || "");
        }
      }
    })
      .then((fn) => {
        unlisten = fn;
      })
      .catch(() => {});
    return () => {
      if (unlisten) unlisten();
    };
  }, [abortControllers, setActiveTabId, setProjects, setTabs, tabsRef]);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let unlisten: (() => void) | undefined;
    listen<{ tabId: string }>("mobile-run-cancelled", (ev) => {
      const tabId = ev.payload?.tabId;
      if (!tabId) return;
      const controller = abortControllers.current.get(tabId);
      if (controller) {
        controller.abort();
        abortControllers.current.delete(tabId);
      }
      remoteRunIdByTabRef.current.delete(tabId);
      const now = Date.now();
      setTabs((prev) =>
        prev.map((tab) => {
          if (tab.id !== tabId) return tab;
          return {
            ...tab,
            status: "idle",
            updatedAt: now,
            messages: tab.messages.map((m) => {
              const hasRunningTool = Boolean(
                m.toolCalls?.some((tc) => tc.status === "running")
              );
              if (!m.isStreaming && !hasRunningTool) return m;
              return {
                ...m,
                isStreaming: false,
                completedAt: m.completedAt ?? now,
                toolCalls: hasRunningTool
                  ? m.toolCalls?.map((tc) =>
                      tc.status === "running"
                        ? {
                            ...tc,
                            status: "done" as const,
                            output: tc.output ?? "(cancelled)",
                          }
                        : tc
                    )
                  : m.toolCalls,
              };
            }),
          };
        })
      );
    })
      .then((fn) => {
        unlisten = fn;
      })
      .catch(() => {});
    return () => {
      if (unlisten) unlisten();
    };
  }, [abortControllers, setTabs]);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let unlisten: (() => void) | undefined;
    listen<{
      tabId: string;
      requestId: string;
      decision: "allow" | "always_allow" | "deny";
      status: "allowed" | "always_allowed" | "denied";
      toolName?: string | null;
    }>("mobile-permission-resolved", (ev) => {
      const payload = ev.payload;
      if (!payload?.tabId || !payload?.requestId || !payload?.status) return;
      setTabs((prev) =>
        prev.map((tab) => {
          if (tab.id !== payload.tabId) return tab;
          let changed = false;
          let nextAllowedTools = tab.allowedTools;
          const messages = tab.messages.map((msg) => {
            if (!msg.permissionRequests?.length) return msg;
            let msgChanged = false;
            const permissionRequests = msg.permissionRequests.map((perm) => {
              if (
                perm.requestId === payload.requestId &&
                perm.status !== payload.status
              ) {
                msgChanged = true;
                changed = true;
                if (payload.decision === "always_allow") {
                  const name = payload.toolName || perm.toolName;
                  const parts = nextAllowedTools
                    .split(/[,\n]/)
                    .map((s) => s.trim())
                    .filter(Boolean);
                  if (name && !parts.includes(name)) {
                    parts.push(name);
                    nextAllowedTools = parts.join(", ");
                  }
                }
                return { ...perm, status: payload.status };
              }
              return perm;
            });
            return msgChanged ? { ...msg, permissionRequests } : msg;
          });
          if (!changed) return tab;
          return { ...tab, allowedTools: nextAllowedTools, messages };
        })
      );
    })
      .then((fn) => {
        unlisten = fn;
      })
      .catch(() => {});
    return () => {
      if (unlisten) unlisten();
    };
  }, [setTabs]);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let unlisten: (() => void) | undefined;
    listen<{
      tabId: string;
      runId: string;
      event: NormalizedEvent;
    }>("cli-event", (ev) => {
      const payload = ev.payload;
      if (!payload?.tabId || !payload?.event) return;
      // Skip runs started directly by this desktop window (already handled by runCliStream).
      if (payload.tabId.endsWith(":discussor") || abortControllers.current.has(payload.tabId)) return;
      const { tabId, runId, event } = payload;

      if (runId) {
        const trackedRunId = remoteRunIdByTabRef.current.get(tabId);
        if (trackedRunId && trackedRunId !== runId) {
          const incomingSeq = parseRunSeq(runId);
          const trackedSeq = parseRunSeq(trackedRunId);
          if (incomingSeq >= 0 && trackedSeq >= 0 && incomingSeq < trackedSeq) {
            return;
          }
          remoteRunIdByTabRef.current.set(tabId, runId);
        } else if (!trackedRunId && event.type !== "done" && event.type !== "error") {
          remoteRunIdByTabRef.current.set(tabId, runId);
        }
      }

      if (event.type === "error" || event.type === "done") {
        remoteRunIdByTabRef.current.delete(tabId);
      }

      setTabs((prev) =>
        prev.map((tab) => {
          if (tab.id !== tabId) return tab;
          const messages = [...tab.messages];
          let usage = { ...tab.usage };
          let status = tab.status;
          let cliSessionId = tab.cliSessionId;

          const ensureAssistantMsg = (): ChatMessage => {
            const last = messages[messages.length - 1];
            if (last && last.role === "assistant" && last.isStreaming) {
              const cloned: ChatMessage = { ...last };
              messages[messages.length - 1] = cloned;
              return cloned;
            }
            const fresh: ChatMessage = {
              id: makeId(),
              role: "assistant",
              content: "",
              toolCalls: [],
              isStreaming: true,
              createdAt: Date.now(),
            };
            messages.push(fresh);
            return fresh;
          };

          switch (event.type) {
            case "init":
              cliSessionId = event.sessionId;
              status = tab.status === "compacting" ? "compacting" : "running";
              break;
            case "message_delta": {
              const m = ensureAssistantMsg();
              messages[messages.length - 1] = appendMessageDelta(
                m,
                "text",
                event.text
              );
              break;
            }
            case "thinking_delta": {
              const m = ensureAssistantMsg();
              messages[messages.length - 1] = appendMessageDelta(
                m,
                "thinking",
                event.text
              );
              break;
            }
            case "message_done": {
              const m = ensureAssistantMsg();
              const hasTextBlock = Boolean(
                m.blocks?.some((b) => b.type === "text" && b.text.length > 0)
              );
              const next =
                hasTextBlock || !event.text
                  ? { ...m, content: m.content || event.text }
                  : appendMessageDelta(m, "text", event.text);
              next.isStreaming = false;
              next.completedAt = next.completedAt ?? Date.now();
              messages[messages.length - 1] = next;
              break;
            }
            case "tool_use": {
              const m = ensureAssistantMsg();
              messages[messages.length - 1] = appendMessageBlockRef(
                {
                  ...m,
                  toolCalls: [
                    ...(m.toolCalls ?? []),
                    {
                      id: event.id,
                      name: event.name,
                      input: event.input,
                      status: "running",
                    },
                  ],
                },
                { type: "tool_use", id: event.id }
              );
              break;
            }
            case "tool_result": {
              let targetIdx = -1;
              for (let i = messages.length - 1; i >= 0; i--) {
                if (
                  messages[i].role === "assistant" &&
                  messages[i].toolCalls?.some((tc) => tc.id === event.id)
                ) {
                  targetIdx = i;
                  break;
                }
              }
              if (targetIdx >= 0) {
                const target = messages[targetIdx];
                messages[targetIdx] = {
                  ...target,
                  toolCalls: (target.toolCalls ?? []).map((tc) =>
                    tc.id === event.id
                      ? {
                          ...tc,
                          output: event.output,
                          status: event.isError ? "error" : "done",
                          isError: event.isError,
                        }
                      : tc
                  ),
                };
              }
              break;
            }
            case "permission_request": {
              const m = ensureAssistantMsg();
              const existing = m.permissionRequests ?? [];
              if (!existing.some((p) => p.requestId === event.requestId)) {
                messages[messages.length - 1] = appendMessageBlockRef(
                  {
                    ...m,
                    permissionRequests: [
                      ...existing,
                      {
                        requestId: event.requestId,
                        toolName: event.toolName,
                        input: event.input,
                        reason: event.reason,
                        status: "pending",
                      },
                    ],
                  },
                  { type: "permission_request", requestId: event.requestId }
                );
              }
              break;
            }
            case "usage":
              usage = { ...usage, ...event.stats };
              break;
            case "error": {
              const now = Date.now();
              const last = messages[messages.length - 1];
              if (last && last.role === "assistant" && last.isStreaming) {
                messages[messages.length - 1] = {
                  ...last,
                  isStreaming: false,
                  completedAt: last.completedAt ?? now,
                };
              }
              messages.push({
                id: makeId(),
                role: "assistant",
                content: event.message,
                createdAt: now,
                isError: true,
              });
              status = "error";
              break;
            }
            case "done": {
              const now = Date.now();
              for (let i = 0; i < messages.length; i++) {
                const m = messages[i];
                const hasRunningTool = Boolean(
                  m.toolCalls?.some((tc) => tc.status === "running")
                );
                if (m.isStreaming || hasRunningTool) {
                  messages[i] = {
                    ...m,
                    isStreaming: false,
                    completedAt: m.completedAt ?? now,
                    toolCalls: hasRunningTool
                      ? m.toolCalls?.map((tc) =>
                          tc.status === "running"
                            ? { ...tc, status: "done" as const }
                            : tc
                        )
                      : m.toolCalls,
                  };
                }
              }
              if (status !== "error") status = "idle";
              break;
            }
          }

          return {
            ...tab,
            messages,
            usage,
            status,
            cliSessionId,
            updatedAt: Date.now(),
          };
        })
      );
    })
      .then((fn) => {
        unlisten = fn;
      })
      .catch(() => {});
    return () => {
      if (unlisten) unlisten();
    };
  }, [abortControllers, setTabs]);

  return { anyRemoteRunning };
}
