import { useEffect, useRef, useState } from "react";
import type { ChatMessage, NormalizedEvent, PersistedState } from "../types";
import { applyPaletteToDocument } from "../themes";
import { makeId } from "../store";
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
  const catchUpTimerRef = useRef<number | null>(null);

  const mergeWithRunTracking = (
    prev: PersistedState | null,
    incoming: PersistedState,
    opts?: { preferLocalActive?: boolean; preferredActiveId?: string | null }
  ): PersistedState =>
    mergeAuthoritativeState(prev, incoming, {
      ...opts,
      isStreamingLocally: (tabId) => activeRunIdByTab.current.has(tabId),
      onRunFinished: (tabId) => {
        activeRunIdByTab.current.delete(tabId);
        assistantMsgIdByTab.current.delete(tabId);
      },
    });

  const applyAuthoritativeState = (incoming: PersistedState) => {
    setState((prev) => mergeWithRunTracking(prev, incoming));
  };

  const syncFromDesktop = () => {
    if (!token) return;
    void mobileApi
      .getState(token)
      .then((loaded) => {
        if (loaded) applyAuthoritativeState(loaded);
      })
      .catch(() => {});
  };

  const scheduleCatchUp = (delayMs = 600) => {
    if (catchUpTimerRef.current !== null) {
      window.clearTimeout(catchUpTimerRef.current);
    }
    catchUpTimerRef.current = window.setTimeout(() => {
      catchUpTimerRef.current = null;
      syncFromDesktop();
    }, delayMs);
  };

  // Helper to apply incoming CLI events to the tab state
  const applyCliEvent = (tabId: string, event: NormalizedEvent) => {
    setState((prev) => {
      if (!prev) return prev;
      const tabs = prev.tabs.map((tab) => {
        if (tab.id !== tabId) return tab;
        const messages = [...tab.messages];
        let usage = { ...tab.usage };
        let status = tab.status;
        let cliSessionId = tab.cliSessionId;

        const ensureAssistantMsg = (): ChatMessage => {
          const trackedId = assistantMsgIdByTab.current.get(tabId);
          if (trackedId) {
            const idx = messages.findIndex((m) => m.id === trackedId);
            if (idx !== -1) {
              const cloned = { ...messages[idx] };
              messages[idx] = cloned;
              return cloned;
            }
          }
          const last = messages[messages.length - 1];
          if (last && last.role === "assistant" && last.isStreaming) {
            const cloned = { ...last };
            messages[messages.length - 1] = cloned;
            assistantMsgIdByTab.current.set(tabId, cloned.id);
            return cloned;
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
          return fresh;
        };

        switch (event.type) {
          case "init":
            cliSessionId = event.sessionId;
            status = tab.status === "compacting" ? "compacting" : "running";
            break;
          case "message_delta": {
            const m = ensureAssistantMsg();
            m.content += event.text;
            break;
          }
          case "thinking_delta": {
            const m = ensureAssistantMsg();
            m.thinking = (m.thinking ?? "") + event.text;
            break;
          }
          case "message_done": {
            const m = ensureAssistantMsg();
            if (event.text) m.content = event.text;
            m.isStreaming = false;
            break;
          }
          case "tool_use": {
            const m = ensureAssistantMsg();
            const list = [...(m.toolCalls ?? [])];
            list.push({
              id: event.id,
              name: event.name,
              input: event.input,
              status: "running",
            });
            m.toolCalls = list;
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
            const perms = [...(m.permissionRequests ?? [])];
            if (!perms.some((p) => p.requestId === event.requestId)) {
              perms.push({
                requestId: event.requestId,
                toolName: event.toolName,
                input: event.input,
                reason: event.reason,
                status: "pending",
              });
            }
            m.permissionRequests = perms;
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
            messages.push({
              id: makeId(),
              role: "assistant",
              content: event.message,
              createdAt: Date.now(),
              isError: true,
            });
            status = "error";
            activeRunIdByTab.current.delete(tabId);
            assistantMsgIdByTab.current.delete(tabId);
            break;
          }
          case "done": {
            const trackedId = assistantMsgIdByTab.current.get(tabId);
            if (trackedId) {
              const idx = messages.findIndex((m) => m.id === trackedId);
              if (idx !== -1 && messages[idx].isStreaming) {
                messages[idx] = { ...messages[idx], isStreaming: false };
              }
            }
            const last = messages[messages.length - 1];
            if (last && last.role === "assistant" && last.isStreaming) {
              messages[messages.length - 1] = { ...last, isStreaming: false };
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
          updatedAt: Date.now(),
        };
      });
      const nextState = { ...prev, tabs };
      stateRef.current = nextState;
      if (event.type === "done" || event.type === "error") {
        // Desktop is authoritative: catch up to its persisted state after the run finishes
        scheduleCatchUp(600);
      }
      return nextState;
    });
  };

  // Load initial state, theme & subscribe to live SSE stream
  useEffect(() => {
    if (!token) {
      setLoading(false);
      return;
    }

    let cancelled = false;
    setLoading(true);
    setAuthError(null);

    Promise.all([
      mobileApi.getState(token),
      mobileApi.getTheme(token).catch(() => ({ palette: null })),
    ])
      .then(([loadedState, themeRes]) => {
        if (cancelled) return;
        if (themeRes.palette) {
          applyPaletteToDocument(themeRes.palette);
        }
        setState(
          loadedState ?? {
            version: 1,
            projects: [],
            tabs: [],
            activeTabId: null,
          }
        );
        setLoading(false);
      })
      .catch((err) => {
        if (cancelled) return;
        if (err instanceof UnauthorizedError) {
          clearMobileToken();
          setToken("");
          setAuthError("Invalid or expired pairing token.");
        } else {
          setBannerError(err instanceof Error ? err.message : String(err));
        }
        setLoading(false);
      });

    const unsub = subscribeMobileEvents(token, {
      onStatusChange: (isConnected) => {
        setConnected(isConnected);
        if (isConnected) {
          syncFromDesktop();
        }
      },
      onCliEvent: ({ tabId, runId, event }) => {
        const knownRun = activeRunIdByTab.current.get(tabId);
        if (knownRun && knownRun !== runId) {
          if (event.type === "init") {
            // A new run started (e.g., steered on desktop or previous done was missed)
            activeRunIdByTab.current.set(tabId, runId);
            assistantMsgIdByTab.current.delete(tabId);
          } else {
            return;
          }
        }
        activeRunIdByTab.current.set(tabId, runId);
        applyCliEvent(tabId, event);
      },
      onStateUpdated: (nextState) => {
        // Always catch up to desktop's authoritative state (keep local tab selection if still valid)
        applyAuthoritativeState(nextState);
      },
      onPermissionResolved: ({ tabId, requestId, decision, status, toolName }) => {
        setState((prev) => {
          if (!prev) return prev;
          return {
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
        });
      },
      onThemeUpdated: (palette) => {
        applyPaletteToDocument(palette);
      },
    });

    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        syncFromDesktop();
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onVisibilityChange);
      if (catchUpTimerRef.current !== null) {
        window.clearTimeout(catchUpTimerRef.current);
        catchUpTimerRef.current = null;
      }
      unsub();
    };
  }, [token]);

  const persistState = async (
    next: PersistedState,
    opts?: { closeTabId?: string; preferLocalActive?: boolean }
  ) => {
    setState(next);
    try {
      const res = await mobileApi.saveState(token, next, {
        closeTabId: opts?.closeTabId,
      });
      if (res?.state) {
        const canonical = res.state;
        setState((prev) =>
          mergeWithRunTracking(prev, canonical, {
            preferLocalActive: opts?.preferLocalActive,
            preferredActiveId: next.activeTabId,
          })
        );
      }
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : String(err));
    }
  };

  return {
    connected,
    loading,
    state,
    setState,
    stateRef,
    activeRunIdByTab,
    syncFromDesktop,
    persistState,
  };
}
