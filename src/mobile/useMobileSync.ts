import { useEffect, useRef, useState } from "react";
import type { ChatMessage, NormalizedEvent, PersistedState } from "../types";
import { applyPaletteToDocument } from "../utils/themeApply";
import { makeId } from "../utils/tabHelpers";
import {
  appendMessageBlockRef,
  appendMessageDelta,
} from "../hooks/useStreamingDeltas";
import { mergeAuthoritativeState } from "../utils/stateMerge";
import {
  clearMobileToken,
  mobileApi,
  subscribeMobileEvents,
  UnauthorizedError,
} from "./remoteClient";

interface UseMobileSyncOptions {
  token: string;
  setToken: (token: string) => void;
  setAuthError: (err: string | null) => void;
  setBannerError: (err: string | null) => void;
}

type PendingDeltaSegment = {
  kind: "text" | "thinking";
  text: string;
};

function parseRunSeq(runId: string): number {
  const idx = runId.lastIndexOf("-");
  if (idx === -1) return 0;
  const parsed = Number(runId.slice(idx + 1));
  return Number.isFinite(parsed) ? parsed : 0;
}

export function useMobileSync({
  token,
  setToken,
  setAuthError,
  setBannerError,
}: UseMobileSyncOptions) {
  const [connected, setConnected] = useState(false);
  const [loading, setLoading] = useState(true);
  const [state, setState] = useState<PersistedState | null>(null);
  const stateRef = useRef<PersistedState | null>(null);
  stateRef.current = state;

  const activeRunIdByTab = useRef<Map<string, string>>(new Map());
  const assistantMsgIdByTab = useRef<Map<string, string>>(new Map());
  const recentlyFinishedAtByTabRef = useRef<Map<string, number>>(new Map());
  const pendingDeltasRef = useRef<Map<string, PendingDeltaSegment[]>>(new Map());
  const flushRafRef = useRef<number | null>(null);
  const catchUpTimerRef = useRef<number | null>(null);
  const syncRequest = useRef<AbortController | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);
  const catchUpPending = useRef(false);
  const reconnectRef = useRef<(() => void) | null>(null);

  const handleUnauthorized = () => {
    clearMobileToken();
    setToken("");
    setAuthError("Pairing token expired or changed. Please re-pair.");
  };

  const ensureAssistantMsg = (
    tabId: string,
    messages: ChatMessage[]
  ): { msg: ChatMessage; idx: number } => {
    const trackedId = assistantMsgIdByTab.current.get(tabId);
    if (trackedId) {
      const idx = messages.findIndex((m) => m.id === trackedId);
      if (idx !== -1) {
        const cloned = { ...messages[idx] };
        messages[idx] = cloned;
        return { msg: cloned, idx };
      }
    }
    const lastIdx = messages.length - 1;
    const last = messages[lastIdx];
    if (last && last.role === "assistant" && last.isStreaming) {
      const cloned = { ...last };
      messages[lastIdx] = cloned;
      assistantMsgIdByTab.current.set(tabId, cloned.id);
      return { msg: cloned, idx: lastIdx };
    }
    const fresh: ChatMessage = {
      id: makeId(),
      role: "assistant",
      content: "",
      createdAt: Date.now(),
      isStreaming: true,
    };
    assistantMsgIdByTab.current.set(tabId, fresh.id);
    messages.push(fresh);
    return { msg: fresh, idx: messages.length - 1 };
  };

  const flushPendingDeltas = () => {
    if (flushRafRef.current !== null) {
      window.cancelAnimationFrame(flushRafRef.current);
      flushRafRef.current = null;
    }
    const pending = pendingDeltasRef.current;
    if (pending.size === 0) return;
    const snapshot = new Map(pending);
    pending.clear();

    setState((prev) => {
      if (!prev) return prev;
      const now = Date.now();
      let changed = false;
      const tabs = prev.tabs.map((tab) => {
        const segments = snapshot.get(tab.id);
        if (!segments || segments.length === 0) return tab;
        changed = true;
        const messages = [...tab.messages];
        const { msg, idx } = ensureAssistantMsg(tab.id, messages);
        let next = msg;
        for (const seg of segments) {
          next = appendMessageDelta(next, seg.kind, seg.text);
        }
        messages[idx] = next;
        return {
          ...tab,
          messages,
          updatedAt: now,
        };
      });
      if (!changed) return prev;
      const nextState = { ...prev, tabs };
      stateRef.current = nextState;
      return nextState;
    });
  };

  const queueDelta = (
    tabId: string,
    kind: "text" | "thinking",
    chunk: string
  ) => {
    if (!chunk) return;
    const map = pendingDeltasRef.current;
    const segments = map.get(tabId);
    if (segments) {
      const last = segments[segments.length - 1];
      if (last && last.kind === kind) {
        last.text += chunk;
      } else {
        segments.push({ kind, text: chunk });
      }
    } else {
      map.set(tabId, [{ kind, text: chunk }]);
    }
    if (flushRafRef.current === null) {
      flushRafRef.current = window.requestAnimationFrame(() => {
        flushPendingDeltas();
      });
    }
  };

  const mergeWithRunTracking = (
    prev: PersistedState | null,
    incoming: PersistedState,
    opts?: { preferLocalActive?: boolean; preferredActiveId?: string | null }
  ): PersistedState =>
    mergeAuthoritativeState(prev, incoming, {
      ...opts,
      isStreamingLocally: (tabId) => activeRunIdByTab.current.has(tabId),
      wasRecentlyFinishedLocally: (tabId) => {
        const ts = recentlyFinishedAtByTabRef.current.get(tabId);
        return ts !== undefined && Date.now() - ts < 4000;
      },
      onRunFinished: (tabId) => {
        pendingDeltasRef.current.delete(tabId);
        activeRunIdByTab.current.delete(tabId);
        assistantMsgIdByTab.current.delete(tabId);
      },
    });

  const applyAuthoritativeState = (incoming: PersistedState) => {
    setSyncError(null);
    flushPendingDeltas();
    setState((prev) => {
      const nextState = mergeWithRunTracking(prev, incoming);
      stateRef.current = nextState;
      return nextState;
    });
  };

  const cancelSync = () => {
    catchUpPending.current = false;
    syncRequest.current?.abort();
    syncRequest.current = null;
  };

  const syncFromDesktop = () => {
    if (!token || syncRequest.current) return;
    setSyncError(null);
    const request = new AbortController();
    syncRequest.current = request;
    const timeout = window.setTimeout(() => {
      if (syncRequest.current !== request) return;
      cancelSync();
      setLoading(false);
      setSyncError("Loading chats timed out. Check your connection and retry.");
    }, 30_000);
    void mobileApi.getState(token, request.signal)
      .then((loaded) => {
        if (request.signal.aborted) return;
        applyAuthoritativeState(loaded ?? {
          version: 1, projects: [], tabs: [], activeTabId: null,
        });
        setLoading(false);
      })
      .catch((err) => {
        if (request.signal.aborted) return;
        if (err instanceof UnauthorizedError) handleUnauthorized();
        else setSyncError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      })
      .finally(() => {
        window.clearTimeout(timeout);
        if (syncRequest.current !== request) return;
        syncRequest.current = null;
        if (catchUpPending.current) {
          catchUpPending.current = false;
          syncFromDesktop();
        }
      });
  };

  const scheduleCatchUp = (delayMs = 600) => {
    if (catchUpTimerRef.current !== null) {
      window.clearTimeout(catchUpTimerRef.current);
    }
    catchUpTimerRef.current = window.setTimeout(() => {
      catchUpTimerRef.current = null;
      // A request started before the run ended can return an older snapshot.
      if (syncRequest.current) catchUpPending.current = true;
      else syncFromDesktop();
    }, delayMs);
  };

  const prepareForNewRun = (tabId: string) => {
    pendingDeltasRef.current.delete(tabId);
    activeRunIdByTab.current.delete(tabId);
    assistantMsgIdByTab.current.delete(tabId);
    recentlyFinishedAtByTabRef.current.delete(tabId);
  };

  const markTabCancelled = (tabId: string) => {
    pendingDeltasRef.current.delete(tabId);
    activeRunIdByTab.current.delete(tabId);
    assistantMsgIdByTab.current.delete(tabId);
    recentlyFinishedAtByTabRef.current.set(tabId, Date.now());
    setState((prev) => {
      if (!prev) return prev;
      const now = Date.now();
      const nextState: PersistedState = {
        ...prev,
        tabs: prev.tabs.map((tab) => {
          if (tab.id !== tabId) return tab;
          const messages = tab.messages.map((m) => {
            const hasRunningTool = m.toolCalls?.some(
              (tc) => tc.status === "running"
            );
            if (!m.isStreaming && !hasRunningTool) return m;
            return {
              ...m,
              ...(m.isStreaming
                ? { isStreaming: false, completedAt: m.completedAt ?? now }
                : {}),
              ...(hasRunningTool
                ? {
                    toolCalls: m.toolCalls?.map((tc) =>
                      tc.status === "running"
                        ? {
                            ...tc,
                            status: "done" as const,
                            output: tc.output ?? "(cancelled)",
                          }
                        : tc
                    ),
                  }
                : {}),
            };
          });
          return {
            ...tab,
            messages,
            status: "idle" as const,
            updatedAt: now,
          };
        }),
      };
      stateRef.current = nextState;
      return nextState;
    });
  };

  // Helper to apply incoming CLI events to the tab state
  const applyCliEvent = (tabId: string, event: NormalizedEvent) => {
    if (event.type === "message_delta") {
      queueDelta(tabId, "text", event.text);
      return;
    }
    if (event.type === "thinking_delta") {
      queueDelta(tabId, "thinking", event.text);
      return;
    }

    flushPendingDeltas();

    setState((prev) => {
      if (!prev) return prev;
      const now = Date.now();
      const tabs = prev.tabs.map((tab) => {
        if (tab.id !== tabId) return tab;
        const messages = [...tab.messages];
        let usage = { ...tab.usage };
        let status = tab.status;
        let cliSessionId = tab.cliSessionId;

        switch (event.type) {
          case "init":
            cliSessionId = event.sessionId;
            status = tab.status === "compacting" ? "compacting" : "running";
            break;
          case "message_done": {
            const { msg, idx } = ensureAssistantMsg(tabId, messages);
            const hasTextBlock = Boolean(
              msg.blocks?.some((b) => b.type === "text" && b.text.length > 0)
            );
            const next: ChatMessage =
              hasTextBlock || !event.text
                ? { ...msg, content: msg.content || event.text }
                : appendMessageDelta(msg, "text", event.text);
            next.isStreaming = false;
            next.completedAt = msg.completedAt ?? now;
            messages[idx] = next;
            break;
          }
          case "tool_use": {
            const { msg, idx } = ensureAssistantMsg(tabId, messages);
            messages[idx] = appendMessageBlockRef(
              {
                ...msg,
                toolCalls: [
                  ...(msg.toolCalls ?? []),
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
              if (messages[i].toolCalls?.some((tc) => tc.id === event.id)) {
                targetIdx = i;
                break;
              }
            }
            if (targetIdx !== -1) {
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
            const { msg, idx } = ensureAssistantMsg(tabId, messages);
            const existing = msg.permissionRequests ?? [];
            if (!existing.some((p) => p.requestId === event.requestId)) {
              messages[idx] = appendMessageBlockRef(
                {
                  ...msg,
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
          case "usage": {
            usage = {
              ...usage,
              ...(event.stats.inputTokens !== undefined
                ? { inputTokens: event.stats.inputTokens }
                : {}),
              ...(event.stats.outputTokens !== undefined
                ? { outputTokens: event.stats.outputTokens }
                : {}),
              ...(event.stats.contextUsed !== undefined
                ? { contextUsed: event.stats.contextUsed }
                : {}),
              ...(event.stats.contextLimit !== undefined
                ? { contextLimit: event.stats.contextLimit }
                : {}),
              ...(event.stats.costUsd !== undefined
                ? { costUsd: event.stats.costUsd }
                : {}),
            };
            break;
          }
          case "error": {
            for (let i = 0; i < messages.length; i++) {
              const m = messages[i];
              if (m.role === "assistant" && m.isStreaming) {
                messages[i] = {
                  ...m,
                  isStreaming: false,
                  completedAt: m.completedAt ?? now,
                };
              }
            }
            messages.push({
              id: makeId(),
              role: "assistant",
              content: event.message,
              createdAt: now,
              isError: true,
            });
            status = "error";
            activeRunIdByTab.current.delete(tabId);
            assistantMsgIdByTab.current.delete(tabId);
            break;
          }
          case "done": {
            const trackedId = assistantMsgIdByTab.current.get(tabId);
            for (let i = 0; i < messages.length; i++) {
              const m = messages[i];
              const isTrackedOrStreaming =
                m.id === trackedId ||
                (m.role === "assistant" && m.isStreaming);
              const hasRunningTool = m.toolCalls?.some(
                (tc) => tc.status === "running"
              );
              if (isTrackedOrStreaming || hasRunningTool) {
                messages[i] = {
                  ...m,
                  ...(isTrackedOrStreaming && m.isStreaming
                    ? { isStreaming: false, completedAt: m.completedAt ?? now }
                    : {}),
                  ...(hasRunningTool
                    ? {
                        toolCalls: m.toolCalls?.map((tc) =>
                          tc.status === "running"
                            ? { ...tc, status: "done" as const }
                            : tc
                        ),
                      }
                    : {}),
                };
              }
            }
            if (status !== "error") status = "idle";
            activeRunIdByTab.current.delete(tabId);
            assistantMsgIdByTab.current.delete(tabId);
            break;
          }
        }

        return {
          ...tab,
          messages,
          usage,
          status,
          cliSessionId,
          updatedAt: now,
        };
      });
      const nextState = { ...prev, tabs };
      stateRef.current = nextState;
      if (event.type === "done") {
        // Desktop is authoritative: catch up to its persisted state after the run finishes
        scheduleCatchUp(350);
      } else if (event.type === "error") {
        scheduleCatchUp(600);
      }
      return nextState;
    });
  };

  // Load initial state, theme & subscribe to live SSE stream
  useEffect(() => {
    if (!token) {
      setConnected(false);
      setLoading(false);
      setState(null);
      stateRef.current = null;
      activeRunIdByTab.current.clear();
      assistantMsgIdByTab.current.clear();
      recentlyFinishedAtByTabRef.current.clear();
      pendingDeltasRef.current.clear();
      return;
    }

    let cancelled = false;
    setLoading(true);
    setAuthError(null);
    syncFromDesktop();
    let themeUpdated = false;
    void mobileApi.getTheme(token).then(({ palette }) => {
      if (!cancelled && !themeUpdated && palette) applyPaletteToDocument(palette);
    }).catch(() => {});

    let interrupted = false;
    const sub = subscribeMobileEvents(token, {
      onStatusChange: (isConnected) => {
        setConnected(isConnected);
        if (!isConnected) {
          interrupted = true;
        } else if (interrupted) {
          // The server does not replay events missed during a disconnect.
          interrupted = false;
          cancelSync();
          syncFromDesktop();
        } else if (!stateRef.current && !syncRequest.current) {
          syncFromDesktop();
        }
      },
      onCliEvent: ({ tabId, runId, event }) => {
        // Delegated messages are assembled by the desktop, including the decision card.
        if (tabId.endsWith(":discussor") || stateRef.current?.tabs.some(t => t.id === tabId && t.delegated)) return;
        const knownRun = activeRunIdByTab.current.get(tabId);
        if (knownRun && knownRun !== runId) {
          if (
            event.type === "init" ||
            parseRunSeq(runId) > parseRunSeq(knownRun)
          ) {
            // A new run started (e.g., steered on desktop or previous done was missed)
            flushPendingDeltas();
            activeRunIdByTab.current.set(tabId, runId);
            assistantMsgIdByTab.current.delete(tabId);
            recentlyFinishedAtByTabRef.current.delete(tabId);
          } else {
            return;
          }
        }
        if (event.type === "done" || event.type === "error") {
          activeRunIdByTab.current.delete(tabId);
          recentlyFinishedAtByTabRef.current.set(tabId, Date.now());
        } else {
          activeRunIdByTab.current.set(tabId, runId);
          recentlyFinishedAtByTabRef.current.delete(tabId);
        }
        applyCliEvent(tabId, event);
      },
      onStateUpdated: (nextState) => {
        cancelSync();
        setLoading(false);
        if (catchUpTimerRef.current !== null) {
          window.clearTimeout(catchUpTimerRef.current);
          catchUpTimerRef.current = null;
        }
        applyAuthoritativeState(nextState);
      },
      onPermissionResolved: ({ tabId, requestId, decision, status, toolName }) => {
        flushPendingDeltas();
        setState((prev) => {
          if (!prev) return prev;
          const nextState: PersistedState = {
            ...prev,
            tabs: prev.tabs.map((tab) => {
              if (tab.id !== tabId) return tab;
              let nextAllowedTools = tab.allowedTools;
              const messages = tab.messages.map((m) => {
                if (!m.permissionRequests?.length) return m;
                return {
                  ...m,
                  permissionRequests: m.permissionRequests.map((p) => {
                    if (p.requestId !== requestId) return p;
                    if (decision === "always_allow") {
                      const name = toolName || p.toolName;
                      const parts = nextAllowedTools
                        .split(/[,\n]/)
                        .map((s) => s.trim())
                        .filter(Boolean);
                      if (name && !parts.includes(name)) {
                        parts.push(name);
                        nextAllowedTools = parts.join(", ");
                      }
                    }
                    return { ...p, status };
                  }),
                };
              });
              return { ...tab, allowedTools: nextAllowedTools, messages };
            }),
          };
          stateRef.current = nextState;
          return nextState;
        });
      },
      onRunCancelled: ({ tabId }) => {
        flushPendingDeltas();
        markTabCancelled(tabId);
      },
      onUnauthorized: handleUnauthorized,
      onThemeUpdated: (palette) => {
        themeUpdated = true;
        applyPaletteToDocument(palette);
      },
    });
    reconnectRef.current = sub.reconnect;

    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        syncFromDesktop();
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      cancelled = true;
      cancelSync();
      reconnectRef.current = null;
      document.removeEventListener("visibilitychange", onVisibilityChange);
      if (flushRafRef.current !== null) {
        window.cancelAnimationFrame(flushRafRef.current);
        flushRafRef.current = null;
      }
      pendingDeltasRef.current.clear();
      if (catchUpTimerRef.current !== null) {
        window.clearTimeout(catchUpTimerRef.current);
        catchUpTimerRef.current = null;
      }
      sub.unsubscribe();
    };
  }, [token]);

  const forceReconnect = () => {
    setBannerError(null);
    if (!stateRef.current) setLoading(true);
    cancelSync();
    reconnectRef.current?.();
    syncFromDesktop();
  };

  const persistState = async (
    next: PersistedState,
    opts: { closeTabId?: string; changedTabId?: string; preferLocalActive?: boolean; creating?: boolean }
  ): Promise<boolean> => {
    flushPendingDeltas();
    cancelSync();
    const previous = stateRef.current;
    if (!opts.creating) {
      setState(next);
      stateRef.current = next;
    }
    try {
      const res = await mobileApi.saveState(token, next, {
        connected,
        closeTabId: opts.closeTabId,
        changedTabId: opts.changedTabId,
      });
      if (res?.state) {
        const canonical = res.state;
        setState((prev) => {
          const merged = mergeWithRunTracking(prev, canonical, {
            preferLocalActive: opts?.preferLocalActive,
            preferredActiveId: next.activeTabId,
          });
          stateRef.current = merged;
          return merged;
        });
      } else if (opts.creating) {
        // The stream may have delivered another snapshot while the save was pending.
        // Keep its changes and select the confirmed tab even if its event arrives later.
        setState(prev => {
          if (!prev) return prev;
          const tab = next.tabs.find(t => t.id === opts.changedTabId);
          if (!tab) return prev;
          const project = next.projects.find(p => p.id === tab.projectId);
          return {
            ...prev,
            projects: project && !prev.projects.some(p => p.id === project.id)
              ? [project, ...prev.projects] : prev.projects,
            tabs: prev.tabs.some(t => t.id === tab.id) ? prev.tabs : [...prev.tabs, tab],
            activeTabId: tab.id,
          };
        });
      }
      return true;
    } catch (err) {
      if (stateRef.current === next) {
        stateRef.current = previous;
        setState(previous);
      }
      syncFromDesktop();
      if (err instanceof UnauthorizedError) {
        handleUnauthorized();
      } else {
        setBannerError(err instanceof Error ? err.message : String(err));
      }
      return false;
    }
  };

  return {
    connected,
    syncError,
    setSyncError,
    loading,
    state,
    setState,
    stateRef,
    activeRunIdByTab,
    syncFromDesktop,
    forceReconnect,
    prepareForNewRun,
    markTabCancelled,
    persistState,
  };
}
