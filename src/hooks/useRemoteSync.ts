import {
  useEffect,
  useRef,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { fetchRemoteControlStatus } from "../cliAdapter";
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

export function useRemoteSync({
  hydrated,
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

  const anyTabRunning = tabs.some(
    (t) => t.status === "running" || t.status === "compacting"
  );
  const skipNextSaveRef = useRef(false);
  const lastSyncedMsgCountRef = useRef(0);
  const totalMsgCount = tabs.reduce((sum, t) => sum + t.messages.length, 0);

  // Immediately sync when a new message is added on desktop while a run starts,
  // and push throttled live in-memory snapshots to mobile while streaming so
  // reconnecting phones never lose COT (thinking) or mid-work replies.
  const lastLiveSyncAtRef = useRef(0);
  const liveSyncTimerRef = useRef<number | null>(null);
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
    if (skipNextSaveRef.current) {
      lastSyncedMsgCountRef.current = totalMsgCount;
      return;
    }
    if (anyTabRunning && totalMsgCount > lastSyncedMsgCountRef.current) {
      lastSyncedMsgCountRef.current = totalMsgCount;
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
      const pushLive = () => {
        liveSyncTimerRef.current = null;
        const snap = latestStateRef.current;
        if (!snap) return;
        lastLiveSyncAtRef.current = Date.now();
        void invoke("sync_mobile_live_state", {
          json: JSON.stringify({ version: 1, ...snap }),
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
      lastSyncedMsgCountRef.current = totalMsgCount;
    }
  }, [
    hydrated,
    anyTabRunning,
    totalMsgCount,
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
    };
  }, []);

  useEffect(() => {
    if (!hydrated || anyTabRunning) return;
    if (skipNextSaveRef.current) {
      skipNextSaveRef.current = false;
      return;
    }
    const timer = window.setTimeout(() => {
      void savePersistedState({
        version: 1,
        projects,
        tabs,
        activeTabId,
        closedTabs,
        lastSelection,
        lastApprovalMode,
      });
    }, 1500);
    return () => window.clearTimeout(timer);
  }, [
    hydrated,
    anyTabRunning,
    projects,
    tabs,
    activeTabId,
    closedTabs,
    lastSelection,
    lastApprovalMode,
  ]);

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

      let anyChanged = false;

      if (Array.isArray(payload.projects) && payload.projects.length > 0) {
        setProjects((prev) => {
          const existingIds = new Set(prev.map((p) => p.id));
          const added = payload.projects!.filter((p) => p && !existingIds.has(p.id));
          if (added.length === 0) return prev;
          anyChanged = true;
          return [...prev, ...added];
        });
      }

      if (Array.isArray(payload.tabs)) {
        const explicitCloseId =
          typeof payload.closedTabId === "string" && payload.closedTabId
            ? payload.closedTabId
            : null;
        setTabs((prev) => {
          const result = mergeDesktopTabsFromMobile(
            prev,
            payload.tabs!,
            explicitCloseId
          );
          if (!result.modified) return prev;
          anyChanged = true;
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

      if (anyChanged) {
        skipNextSaveRef.current = true;
        window.setTimeout(() => {
          skipNextSaveRef.current = false;
        }, 200);
      }
    })
      .then((fn) => {
        unlisten = fn;
      })
      .catch(() => {});
    return () => {
      if (unlisten) unlisten();
    };
  }, [setActiveTabId, setProjects, setTabs]);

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
      if (abortControllers.current.has(payload.tabId)) return;
      const { tabId, event } = payload;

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
              const m = ensureAssistantMsg();
              m.toolCalls = (m.toolCalls ?? []).map((tc) =>
                tc.id === event.id
                  ? {
                      ...tc,
                      output: event.output,
                      status: event.isError ? "error" : "done",
                      isError: event.isError,
                    }
                  : tc
              );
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
            case "error":
              messages.push({
                id: makeId(),
                role: "assistant",
                content: event.message,
                createdAt: Date.now(),
                isError: true,
              });
              status = "error";
              break;
            case "done": {
              const last = messages[messages.length - 1];
              if (last && last.role === "assistant" && last.isStreaming) {
                messages[messages.length - 1] = { ...last, isStreaming: false };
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
