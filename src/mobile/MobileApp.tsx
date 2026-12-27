import { useEffect, useMemo, useRef, useState } from "react";
import {
  APPROVAL_MODE_META,
  DEFAULT_USAGE,
  HARNESS_CONTEXT_LIMITS,
  HARNESS_META,
  type ApprovalMode,
  type ChatMessage,
  type DiscoveredProject,
  type DraftAttachment,
  type GitStatusSummary,
  type HarnessKind,
  type ModelOption,
  type NormalizedEvent,
  type PastConversation,
  type PersistedState,
  type Project,
  type TabSession,
} from "../types";
import { applyPaletteToDocument } from "../themes";
import {
  createNewTab,
  getDefaultApprovalMode,
  makeId,
  saveLastApprovalMode,
} from "../store";
import { renderFormattedText } from "../components/MarkdownRenderer";
import {
  formatEffortLabel,
  groupModels,
  pickBestVariant,
} from "../modelUtils";
import {
  captureTokenFromUrl,
  clearMobileToken,
  getMobileFileUrl,
  mobileApi,
  saveMobileToken,
  subscribeMobileEvents,
  UnauthorizedError,
} from "./remoteClient";
import "./mobile.css";

const IMAGE_EXTS = /\.(png|jpe?g|webp|gif|svg|bmp|ico|avif)$/i;

function extractImagePaths(text: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string) => {
    const cleaned = raw.trim().replace(/^["']|["']$/g, "");
    if (!cleaned || seen.has(cleaned)) return;
    if (!IMAGE_EXTS.test(cleaned.split(/[?#]/)[0])) return;
    seen.add(cleaned);
    found.push(cleaned);
  };

  // [Attached image: C:\path\to\file.png]
  const attachedRe = /\[Attached image:\s*([^\]]+)\]/gi;
  let m: RegExpExecArray | null;
  while ((m = attachedRe.exec(text)) !== null) {
    add(m[1]);
  }

  // Markdown images ![alt](path)
  const mdRe = /!\[[^\]]*\]\(([^)]+)\)/g;
  while ((m = mdRe.exec(text)) !== null) {
    const target = m[1].replace(/^file:\/\/\/?/i, "");
    add(target);
  }

  return found;
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function basename(path: string): string {
  const parts = path.replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

export default function MobileApp() {
  const [token, setToken] = useState<string>(() => captureTokenFromUrl());
  const [tokenInput, setTokenInput] = useState("");
  const [authError, setAuthError] = useState<string | null>(null);
  const [connected, setConnected] = useState(false);
  const [loading, setLoading] = useState(true);
  const [bannerError, setBannerError] = useState<string | null>(null);

  const [state, setState] = useState<PersistedState | null>(null);
  const stateRef = useRef<PersistedState | null>(null);
  stateRef.current = state;

  const [composerText, setComposerText] = useState("");
  const [draftAttachments, setDraftAttachments] = useState<DraftAttachment[]>([]);
  const [lightboxUrl, setLightboxUrl] = useState<string | null>(null);

  const [sheet, setSheet] = useState<"none" | "new" | "history" | "git" | "agents">("none");

  // New chat modal state
  const [discoveredProjects, setDiscoveredProjects] = useState<DiscoveredProject[]>([]);
  const [selectedProjectPath, setSelectedProjectPath] = useState("");
  const [projectSearch, setProjectSearch] = useState("");
  const [showCustomPath, setShowCustomPath] = useState(false);
  const [newHarness, setNewHarness] = useState<HarnessKind>("agy");
  const [newModel, setNewModel] = useState("");
  const [newEffort, setNewEffort] = useState("");
  const [newApprovalMode, setNewApprovalMode] = useState<ApprovalMode>(() =>
    getDefaultApprovalMode()
  );
  const [modelOptions, setModelOptions] = useState<ModelOption[]>([]);

  // History modal state
  const [historyList, setHistoryList] = useState<PastConversation[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);

  // Git modal state
  const [gitStatus, setGitStatus] = useState<GitStatusSummary | null>(null);
  const [commitMsg, setCommitMsg] = useState("");
  const [gitBusy, setGitBusy] = useState(false);
  const [gitNotice, setGitNotice] = useState<string | null>(null);

  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const activeRunIdByTab = useRef<Map<string, string>>(new Map());
  const assistantMsgIdByTab = useRef<Map<string, string>>(new Map());
  const catchUpTimerRef = useRef<number | null>(null);

  const collectResolvedPerms = (
    tab: TabSession
  ): Map<string, "allowed" | "always_allowed" | "denied"> => {
    const resolved = new Map<string, "allowed" | "always_allowed" | "denied">();
    for (const msg of tab.messages) {
      for (const perm of msg.permissionRequests ?? []) {
        if (perm.status !== "pending") {
          resolved.set(perm.requestId, perm.status);
        }
      }
    }
    return resolved;
  };

  const applyResolvedPermsToTab = (
    tab: TabSession,
    resolved: Map<string, "allowed" | "always_allowed" | "denied">
  ): TabSession => {
    if (resolved.size === 0) return tab;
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
    return changed ? { ...tab, messages } : tab;
  };

  const mergeAuthoritativeState = (
    prev: PersistedState | null,
    incoming: PersistedState,
    opts?: { preferLocalActive?: boolean; preferredActiveId?: string | null }
  ): PersistedState => {
    if (!prev) return incoming;
    const prevById = new Map(prev.tabs.map((t) => [t.id, t]));
    const mergeAllowedTools = (base: string, extra: string): string => {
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
    };
    const mergedTabs = incoming.tabs.map((incTab) => {
      const localTab = prevById.get(incTab.id);
      if (!localTab) return incTab;

      const isStreamingLocally = activeRunIdByTab.current.has(incTab.id);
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
        activeRunIdByTab.current.delete(incTab.id);
        assistantMsgIdByTab.current.delete(incTab.id);
      }

      if (isStreamingLocally || isTabActive) {
        const localLast = localTab.messages[localTab.messages.length - 1];
        const incLast = incTab.messages[incTab.messages.length - 1];
        const localAhead =
          localTab.messages.length > incTab.messages.length ||
          (localTab.messages.length === incTab.messages.length &&
            ((localLast?.content?.length ?? 0) > (incLast?.content?.length ?? 0) ||
              (localLast?.thinking?.length ?? 0) > (incLast?.thinking?.length ?? 0) ||
              (localLast?.toolCalls?.length ?? 0) > (incLast?.toolCalls?.length ?? 0) ||
              (localLast?.permissionRequests?.length ?? 0) >
                (incLast?.permissionRequests?.length ?? 0)));
        if (localAhead && (isStreamingLocally || localLast?.role === "assistant")) {
          const incResolved = collectResolvedPerms(incTab);
          const patched = applyResolvedPermsToTab(localTab, incResolved);
          // Merge fuller fields from incoming snapshot so neither side loses COT/reply
          const mergedMessages = patched.messages.map((lm, i) => {
            const im = incTab.messages[i];
            if (!im || lm.id !== im.id && !(i === patched.messages.length - 1 && lm.role === "assistant" && im.role === "assistant")) {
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
      const patched = applyResolvedPermsToTab(incTab, localResolved);
      const keepLocalTools =
        localResolved.size > 0 &&
        localTab.allowedTools !== patched.allowedTools;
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
  };

  const applyAuthoritativeState = (incoming: PersistedState) => {
    setState((prev) => mergeAuthoritativeState(prev, incoming));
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

  const activeTab: TabSession | null = useMemo(() => {
    if (!state || state.tabs.length === 0) return null;
    return (
      state.tabs.find((t) => t.id === state.activeTabId) ?? state.tabs[0] ?? null
    );
  }, [state]);

  const activeProject: Project | null = useMemo(() => {
    if (!state || !activeTab?.projectId) return null;
    return state.projects.find((p) => p.id === activeTab.projectId) ?? null;
  }, [state, activeTab]);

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

  // Auto-scroll to latest message (and as streaming COT/reply grows)
  const lastMsg = activeTab?.messages[activeTab.messages.length - 1];
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [
    activeTab?.id,
    activeTab?.messages.length,
    lastMsg?.content?.length,
    lastMsg?.thinking?.length,
  ]);

  // Register minimal service worker for installable PWA (requires HTTPS)
  useEffect(() => {
    if (
      typeof window !== "undefined" &&
      window.isSecureContext &&
      "serviceWorker" in navigator
    ) {
      void navigator.serviceWorker.register("/sw.js").catch(() => {});
    }
  }, []);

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
          mergeAuthoritativeState(prev, canonical, {
            preferLocalActive: opts?.preferLocalActive,
            preferredActiveId: next.activeTabId,
          })
        );
      }
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : String(err));
    }
  };

  const handlePairSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const raw = tokenInput.trim();
    if (!raw) return;
    // Allow pasting full URL with ?token=... or just raw token
    let extracted = raw;
    try {
      if (raw.includes("token=")) {
        const u = new URL(raw);
        extracted = u.searchParams.get("token")?.trim() ?? raw;
      }
    } catch {
      // treat as raw token
    }
    saveMobileToken(extracted);
    setToken(extracted);
    setTokenInput("");
  };

  const handleSelectTab = async (tabId: string) => {
    if (!state) return;
    // Tab selection on mobile is local so it doesn't hijack desktop's active tab
    setState((prev) => (prev ? { ...prev, activeTabId: tabId } : prev));
  };

  const handleSend = async () => {
    if (!state || !activeTab || !activeProject) {
      setBannerError("Select or create a chat bound to a project first.");
      return;
    }
    const text = composerText.trim();
    if (!text && draftAttachments.length === 0) return;

    const attachmentSuffix = draftAttachments
      .map((a) => `\n[Attached image: ${a.path}]`)
      .join("");
    const fullPrompt = `${text}${attachmentSuffix}`.trim();

    const userMsg: ChatMessage = {
      id: makeId(),
      role: "user",
      content: fullPrompt,
      createdAt: Date.now(),
    };

    const nextTabs = state.tabs.map((t) =>
      t.id === activeTab.id
        ? {
            ...t,
            messages: [...t.messages, userMsg],
            status: "running" as const,
            updatedAt: Date.now(),
          }
        : t
    );
    const nextState: PersistedState = { ...state, tabs: nextTabs };
    setComposerText("");
    setDraftAttachments([]);
    await persistState(nextState);

    try {
      const res = await mobileApi.startRun(token, {
        tabId: activeTab.id,
        harness: activeTab.harness,
        model: activeTab.model,
        projectPath: activeProject.path,
        prompt: fullPrompt,
        sessionId: activeTab.cliSessionId ?? null,
        approvalMode: activeTab.approvalMode,
        allowedTools: activeTab.allowedTools || null,
        effort: activeTab.effort ?? null,
      });
      activeRunIdByTab.current.set(activeTab.id, res.runId);
    } catch (err) {
      activeRunIdByTab.current.delete(activeTab.id);
      const errMsg = err instanceof Error ? err.message : String(err);
      setBannerError(errMsg);
      const recoveredState: PersistedState = {
        ...nextState,
        tabs: nextState.tabs.map((t) =>
          t.id === activeTab.id
            ? {
                ...t,
                status: "error" as const,
                updatedAt: Date.now(),
              }
            : t
        ),
      };
      await persistState(recoveredState);
    }
  };

  const handleCancel = async () => {
    if (!activeTab) return;
    try {
      await mobileApi.cancelRun(token, activeTab.id);
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCompact = async () => {
    if (!state || !activeTab || !activeProject) return;
    const nextTabs = state.tabs.map((t) =>
      t.id === activeTab.id ? { ...t, status: "compacting" as const } : t
    );
    await persistState({ ...state, tabs: nextTabs });
    try {
      const res = await mobileApi.startCompact(token, {
        tabId: activeTab.id,
        harness: activeTab.harness,
        model: activeTab.model,
        projectPath: activeProject.path,
        sessionId: activeTab.cliSessionId ?? null,
      });
      activeRunIdByTab.current.set(activeTab.id, res.runId);
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : String(err));
    }
  };

  const handlePermission = async (
    requestId: string,
    decision: "allow" | "always_allow" | "deny",
    input: Record<string, unknown>,
    toolName?: string
  ) => {
    if (!state || !activeTab) return;
    const mappedStatus: "denied" | "always_allowed" | "allowed" =
      decision === "deny"
        ? "denied"
        : decision === "always_allow"
          ? "always_allowed"
          : "allowed";
    const prevTab = activeTab;
    const prevAllowedTools = prevTab.allowedTools;
    let resolvedToolName = toolName;
    const nextTabs = state.tabs.map((t) => {
      if (t.id !== activeTab.id) return t;
      let nextAllowedTools = t.allowedTools;
      const messages = t.messages.map((m) => ({
        ...m,
        permissionRequests: m.permissionRequests?.map((p) => {
          if (p.requestId !== requestId) return p;
          if (decision === "always_allow") {
            const name = toolName || p.toolName;
            resolvedToolName = name;
            const parts = nextAllowedTools
              .split(/[,\n]/)
              .map((s) => s.trim())
              .filter(Boolean);
            if (name && !parts.includes(name)) {
              parts.push(name);
              nextAllowedTools = parts.join(", ");
            }
          }
          return { ...p, status: mappedStatus };
        }),
      }));
      return {
        ...t,
        allowedTools: nextAllowedTools,
        messages,
      };
    });
    const nextState: PersistedState = { ...state, tabs: nextTabs };
    setState(nextState);
    try {
      await mobileApi.respondPermission(token, {
        tabId: activeTab.id,
        harness: activeTab.harness,
        requestId,
        decision,
        input,
        toolName: resolvedToolName,
      });
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : String(err));
      setState((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          tabs: prev.tabs.map((t) => {
            if (t.id !== prevTab.id) return t;
            return {
              ...t,
              allowedTools: prevAllowedTools,
              messages: t.messages.map((m) => ({
                ...m,
                permissionRequests: m.permissionRequests?.map((p) =>
                  p.requestId === requestId ? { ...p, status: "pending" } : p
                ),
              })),
            };
          }),
        };
      });
      syncFromDesktop();
    }
  };

  const handleFilePick = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    try {
      const reader = new FileReader();
      reader.onload = async () => {
        const result = String(reader.result ?? "");
        const base64 = result.includes(",") ? result.split(",")[1] : result;
        const uploaded = await mobileApi.uploadAttachment(token, file.name, base64);
        setDraftAttachments((prev) => [
          ...prev,
          {
            id: makeId(),
            name: file.name,
            path: uploaded.path,
            mimeType: file.type || "image/png",
            size: file.size,
          },
        ]);
      };
      reader.readAsDataURL(file);
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : String(err));
    }
  };

  const openNewChatSheet = async () => {
    setProjectSearch("");
    setShowCustomPath(false);
    setSheet("new");
    try {
      const [discovered, models] = await Promise.all([
        mobileApi.discoverProjects(token),
        mobileApi.getModels(token, newHarness).catch(() => []),
      ]);
      setDiscoveredProjects(discovered);
      if (!selectedProjectPath) {
        setSelectedProjectPath(
          activeProject?.path ??
            state?.projects[0]?.path ??
            discovered[0]?.path ??
            ""
        );
      }
      setModelOptions(models);
      if (models.length > 0 && !newModel) {
        const grouped = groupModels(models);
        const first = grouped[0];
        if (first) {
          const picked = pickBestVariant(first.variants, "medium");
          setNewModel(picked.id);
          if (picked.efforts && picked.efforts.length > 1) {
            const med = picked.efforts.find((l) => l.toLowerCase() === "medium");
            setNewEffort(med ?? picked.efforts[Math.floor(picked.efforts.length / 2)]);
          } else {
            setNewEffort("");
          }
        }
      }
    } catch {
      // ignore
    }
  };

  const handleNewHarnessChange = async (h: HarnessKind) => {
    setNewHarness(h);
    try {
      const models = await mobileApi.getModels(token, h);
      setModelOptions(models);
      const grouped = groupModels(models);
      const first = grouped[0];
      if (first) {
        const picked = pickBestVariant(first.variants, "medium");
        setNewModel(picked.id);
        if (picked.efforts && picked.efforts.length > 1) {
          const med = picked.efforts.find((l) => l.toLowerCase() === "medium");
          setNewEffort(med ?? picked.efforts[Math.floor(picked.efforts.length / 2)]);
        } else {
          setNewEffort("");
        }
      } else {
        setNewModel(HARNESS_META[h].models[0] ?? "");
        setNewEffort("");
      }
    } catch {
      setModelOptions([]);
      setNewModel(HARNESS_META[h].models[0] ?? "");
      setNewEffort("");
    }
  };

  const handleCreateChat = async () => {
    if (!state || !selectedProjectPath.trim()) return;
    const normPath = selectedProjectPath.trim();
    let project = state.projects.find(
      (p) => p.path.toLowerCase() === normPath.toLowerCase()
    );
    let projects = state.projects;
    if (!project) {
      project = {
        id: makeId(),
        name: basename(normPath),
        path: normPath,
        lastUsedAt: Date.now(),
      };
      projects = [project, ...projects];
    }
    saveLastApprovalMode(newApprovalMode);
    const tab = createNewTab({
      project,
      harness: newHarness,
      model: newModel || HARNESS_META[newHarness].models[0] || "",
      effort: activeNewExplicitEfforts ? newEffort || undefined : undefined,
      approvalMode: newApprovalMode,
      index: state.tabs.length,
    });
    const next: PersistedState = {
      ...state,
      projects,
      tabs: [...state.tabs, tab],
      activeTabId: tab.id,
    };
    setSheet("none");
    await persistState(next, { preferLocalActive: true });
  };

  const openHistorySheet = async () => {
    setSheet("history");
    setHistoryLoading(true);
    try {
      const list = await mobileApi.listHistory(token, {
        projectPath: activeProject?.path ?? null,
        harness: "all",
        limit: 30,
      });
      setHistoryList(list);
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : String(err));
    } finally {
      setHistoryLoading(false);
    }
  };

  const handleLoadPastChat = async (item: PastConversation) => {
    if (!state) return;
    try {
      const transcript =
        item.harness === "claude"
          ? await mobileApi.loadTranscript(token, item.id, item.projectPath)
          : [];
      const projPath = item.projectPath ?? activeProject?.path ?? "";
      let project = state.projects.find(
        (p) => p.path.toLowerCase() === projPath.toLowerCase()
      );
      let projects = state.projects;
      if (!project && projPath) {
        project = {
          id: makeId(),
          name: basename(projPath),
          path: projPath,
          lastUsedAt: Date.now(),
        };
        projects = [project, ...projects];
      }
      const tab = createNewTab({
        project,
        harness: item.harness,
        model: HARNESS_META[item.harness].models[0] ?? "",
        title: item.title || "Past chat",
        index: state.tabs.length,
      });
      tab.cliSessionId = item.id;
      tab.messages = transcript.map((m) => ({
        id: makeId(),
        role: m.role,
        content: m.content,
        createdAt: m.createdAt,
      }));
      tab.usage = {
        ...DEFAULT_USAGE,
        contextLimit: HARNESS_CONTEXT_LIMITS[item.harness],
      };
      setSheet("none");
      await persistState(
        {
          ...state,
          projects,
          tabs: [...state.tabs, tab],
          activeTabId: tab.id,
        },
        { preferLocalActive: true }
      );
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : String(err));
    }
  };

  const openGitSheet = async () => {
    setSheet("git");
    setGitNotice(null);
    if (!activeProject) {
      setGitStatus(null);
      return;
    }
    try {
      const st = await mobileApi.gitStatus(token, activeProject.path);
      setGitStatus(st);
    } catch (err) {
      setGitNotice(err instanceof Error ? err.message : String(err));
    }
  };

  const handleGenerateCommitMsg = async () => {
    if (!activeProject) return;
    setGitBusy(true);
    setGitNotice(null);
    try {
      const res = await mobileApi.gitGenerateMessage(
        token,
        activeProject.path,
        activeTab?.harness
      );
      setCommitMsg(res.message);
    } catch (err) {
      setGitNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setGitBusy(false);
    }
  };

  const handleCommit = async () => {
    if (!activeProject || !commitMsg.trim()) return;
    setGitBusy(true);
    setGitNotice(null);
    try {
      const res = await mobileApi.gitCommitAll(
        token,
        activeProject.path,
        commitMsg.trim()
      );
      setGitNotice(res.summary);
      if (res.ok) {
        setCommitMsg("");
        const st = await mobileApi.gitStatus(token, activeProject.path);
        setGitStatus(st);
      }
    } catch (err) {
      setGitNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setGitBusy(false);
    }
  };

  const handlePush = async () => {
    if (!activeProject) return;
    setGitBusy(true);
    setGitNotice(null);
    try {
      const res = await mobileApi.gitPush(token, activeProject.path);
      setGitNotice(res.summary);
      const st = await mobileApi.gitStatus(token, activeProject.path);
      setGitStatus(st);
    } catch (err) {
      setGitNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setGitBusy(false);
    }
  };

  // Pairing screen
  if (!token) {
    return (
      <div className="m-root">
        <form className="m-pair-card" onSubmit={handlePairSubmit}>
          <div style={{ fontSize: 18, fontWeight: 700 }}>ZenithGUI Mobile</div>
          <div style={{ fontSize: 13, color: "var(--text-secondary)", lineHeight: 1.45 }}>
            Paste your pairing token (or the full URL shown in ZenithGUI Desktop&apos;s
            Remote panel).
          </div>
          {authError && (
            <div style={{ fontSize: 12, color: "var(--danger)" }}>{authError}</div>
          )}
          <input
            className="m-input"
            placeholder="Pairing token or URL"
            value={tokenInput}
            onChange={(e) => setTokenInput(e.target.value)}
            autoFocus
          />
          <button className="m-btn primary" type="submit">
            Connect
          </button>
        </form>
      </div>
    );
  }

  const handleCloseTab = async (tabId: string) => {
    if (!state) return;
    const remaining = state.tabs.filter((t) => t.id !== tabId);
    const nextActiveId =
      state.activeTabId === tabId
        ? remaining[0]?.id ?? null
        : state.activeTabId;
    await persistState(
      { ...state, tabs: remaining, activeTabId: nextActiveId },
      { closeTabId: tabId, preferLocalActive: true }
    );
  };

  const handleStopTab = async (tabId: string) => {
    try {
      await mobileApi.cancelRun(token, tabId);
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : String(err));
    }
  };

  const runningCount = useMemo(
    () =>
      (state?.tabs ?? []).filter(
        (t) => t.status === "running" || t.status === "compacting"
      ).length,
    [state?.tabs]
  );

  const pendingPermCount = (tab: TabSession): number =>
    tab.messages.reduce(
      (sum, m) =>
        sum + (m.permissionRequests?.filter((p) => p.status === "pending").length ?? 0),
      0
    );

  const allProjectChoices = useMemo(() => {
    const saved = (state?.projects ?? []).map((p) => ({
      name: p.name,
      path: p.path,
      saved: true,
    }));
    const savedLower = new Set(saved.map((p) => p.path.toLowerCase()));
    const disc = discoveredProjects
      .filter((dp) => !savedLower.has(dp.path.toLowerCase()))
      .map((dp) => ({
        name: dp.name,
        path: dp.path,
        saved: false,
      }));
    const combined = [...saved, ...disc];
    const q = projectSearch.trim().toLowerCase();
    if (!q) return combined;
    return combined.filter(
      (p) =>
        p.name.toLowerCase().includes(q) || p.path.toLowerCase().includes(q)
    );
  }, [state?.projects, discoveredProjects, projectSearch]);

  const effectiveNewModels = useMemo<ModelOption[]>(() => {
    if (modelOptions.length > 0) return modelOptions;
    return HARNESS_META[newHarness].models.map((id) => ({
      id,
      label: id,
    }));
  }, [modelOptions, newHarness]);

  const groupedNewModels = useMemo(
    () => groupModels(effectiveNewModels),
    [effectiveNewModels]
  );

  const activeNewGroupInfo = useMemo(() => {
    for (const g of groupedNewModels) {
      const idx = g.variants.findIndex((v) => v.id === newModel);
      if (idx !== -1) {
        return {
          group: g,
          variantIndex: idx,
          variant: g.variants[idx],
        };
      }
    }
    const first = groupedNewModels[0];
    if (!first) return null;
    return {
      group: first,
      variantIndex: 0,
      variant: first.variants[0],
    };
  }, [groupedNewModels, newModel]);

  const activeNewEffortVariants =
    activeNewGroupInfo && activeNewGroupInfo.group.variants.length > 1
      ? activeNewGroupInfo.group.variants
      : null;

  const activeNewExplicitEfforts =
    !activeNewEffortVariants &&
    activeNewGroupInfo?.variant.efforts &&
    activeNewGroupInfo.variant.efforts.length > 1
      ? activeNewGroupInfo.variant.efforts
      : null;

  const newExplicitEffortIndex = useMemo(() => {
    if (!activeNewExplicitEfforts) return 0;
    if (newEffort) {
      const idx = activeNewExplicitEfforts.findIndex(
        (lvl) => lvl.toLowerCase() === newEffort.toLowerCase()
      );
      if (idx !== -1) return idx;
    }
    const medIdx = activeNewExplicitEfforts.findIndex(
      (lvl) => lvl.toLowerCase() === "medium"
    );
    return medIdx !== -1
      ? medIdx
      : Math.floor(activeNewExplicitEfforts.length / 2);
  }, [activeNewExplicitEfforts, newEffort]);

  const contextUsed = activeTab?.usage.contextUsed ?? 0;
  const contextLimit =
    activeTab?.usage.contextLimit ??
    (activeTab ? HARNESS_CONTEXT_LIMITS[activeTab.harness] : 500000);
  const contextPct =
    contextLimit > 0 ? Math.min(100, Math.round((contextUsed / contextLimit) * 100)) : 0;
  const isBusy =
    activeTab?.status === "running" || activeTab?.status === "compacting";

  return (
    <div className="m-root">
      <header className="m-header">
        <button
          type="button"
          className="m-brand m-brand-btn"
          onClick={() => setSheet("agents")}
          title="View all agents"
        >
          <span className={`m-conn-dot ${connected ? "online" : ""}`} />
          <span className="m-brand-text">
            {activeProject ? activeProject.name : "ZenithGUI"}
          </span>
          <span className={`m-agent-count ${runningCount > 0 ? "live" : ""}`}>
            {runningCount > 0 ? `${runningCount} live` : `${state?.tabs.length ?? 0}`}
          </span>
        </button>
        <div className="m-header-actions">
          <button className="m-icon-btn" onClick={() => setSheet("agents")} title="Agents">
            Agents
          </button>
          <button className="m-icon-btn" onClick={openHistorySheet} title="Past chats">
            History
          </button>
          <button className="m-icon-btn" onClick={openGitSheet} title="Git commit & push">
            Git
          </button>
          <button className="m-icon-btn accent" onClick={openNewChatSheet} title="New chat">
            +
          </button>
        </div>
      </header>

      {bannerError && (
        <div className="m-error-banner">
          <span>{bannerError}</span>
          <button
            className="m-icon-btn"
            style={{ height: 24, padding: "0 8px" }}
            onClick={() => setBannerError(null)}
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Tab pills */}
      <nav className="m-tabs">
        {state?.tabs.map((tab) => (
          <button
            key={tab.id}
            className={`m-tab ${tab.id === activeTab?.id ? "active" : ""}`}
            onClick={() => handleSelectTab(tab.id)}
          >
            <span className={`m-tab-status ${tab.status}`} />
            <span>{tab.title || "Untitled"}</span>
          </button>
        ))}
      </nav>

      {/* Context & Compact bar */}
      {activeTab && (
        <div className="m-context-bar">
          <div className="m-context-left">
            <div className="m-context-meta">
              <span>
                {activeTab.harness} · {activeTab.model || "default"}
              </span>
              <span>
                {formatTokens(contextUsed)} / {formatTokens(contextLimit)} ({contextPct}%)
              </span>
            </div>
            <div className="m-meter">
              <div
                className={`m-meter-fill ${
                  contextPct >= 85 ? "danger" : contextPct >= 65 ? "warn" : ""
                }`}
                style={{ width: `${contextPct}%` }}
              />
            </div>
          </div>
          <button
            className="m-icon-btn"
            style={{ height: 28 }}
            disabled={isBusy || !activeProject}
            onClick={handleCompact}
          >
            {activeTab.status === "compacting" ? "Compacting…" : "Compact"}
          </button>
        </div>
      )}

      {/* Messages */}
      <main className="m-messages">
        {loading ? (
          <div className="m-empty">Loading chats…</div>
        ) : !activeTab ? (
          <div className="m-empty">
            No active chats yet. Tap <strong>+ New</strong> to start a session.
          </div>
        ) : activeTab.messages.length === 0 ? (
          <div className="m-empty">
            Start a message in <strong>{activeProject?.name ?? "this chat"}</strong>.
          </div>
        ) : (
          activeTab.messages.map((msg) => {
            const imgs = extractImagePaths(msg.content);
            const hasOrderedBlocks =
              msg.role === "assistant" &&
              Array.isArray(msg.blocks) &&
              msg.blocks.length > 0;
            const renderPermCard = (perm: NonNullable<ChatMessage["permissionRequests"]>[number]) => (
              <div key={perm.requestId} className="m-perm-card">
                <div>
                  <strong>Permission needed:</strong> {perm.toolName}
                </div>
                {perm.reason && (
                  <div style={{ color: "var(--text-secondary)" }}>{perm.reason}</div>
                )}
                {perm.status === "pending" ? (
                  <div className="m-perm-actions">
                    <button
                      className="m-btn primary"
                      onClick={() =>
                        handlePermission(
                          perm.requestId,
                          "allow",
                          perm.input,
                          perm.toolName
                        )
                      }
                    >
                      Allow
                    </button>
                    <button
                      className="m-btn"
                      onClick={() =>
                        handlePermission(
                          perm.requestId,
                          "always_allow",
                          perm.input,
                          perm.toolName
                        )
                      }
                    >
                      Always
                    </button>
                    <button
                      className="m-btn danger"
                      onClick={() =>
                        handlePermission(
                          perm.requestId,
                          "deny",
                          perm.input,
                          perm.toolName
                        )
                      }
                    >
                      Deny
                    </button>
                  </div>
                ) : (
                  <div style={{ color: "var(--text-muted)" }}>
                    Decision: {perm.status}
                  </div>
                )}
              </div>
            );

            const renderOrderedBlocks = () => {
              const blocks = msg.blocks ?? [];
              const toolMap = new Map((msg.toolCalls ?? []).map((tc) => [tc.id, tc]));
              const permMap = new Map(
                (msg.permissionRequests ?? []).map((pr) => [pr.requestId, pr])
              );
              const nodes: React.ReactNode[] = [];
              let i = 0;

              while (i < blocks.length) {
                const b = blocks[i];
                if (b.type === "thinking") {
                  nodes.push(
                    <details className="m-thinking" key={`think-${i}`}>
                      <summary>Thinking</summary>
                      <pre>{b.text}</pre>
                    </details>
                  );
                  i += 1;
                } else if (b.type === "text") {
                  if (b.text) {
                    nodes.push(
                      <div className="m-md" key={`text-${i}`}>
                        {renderFormattedText(b.text)}
                      </div>
                    );
                  }
                  i += 1;
                } else if (b.type === "tool_use") {
                  const items: NonNullable<ChatMessage["toolCalls"]> = [];
                  const startIdx = i;
                  while (i < blocks.length && blocks[i].type === "tool_use") {
                    const tb = blocks[i];
                    if (tb.type === "tool_use") {
                      const item = toolMap.get(tb.id);
                      if (item) items.push(item);
                    }
                    i += 1;
                  }
                  if (items.length > 0) {
                    nodes.push(
                      <div className="m-tools" key={`tools-${startIdx}`}>
                        {items.map((tc) => (
                          <span
                            key={tc.id}
                            className={`m-tool-pill ${tc.isError ? "error" : ""}`}
                          >
                            {tc.name}
                          </span>
                        ))}
                      </div>
                    );
                  }
                } else if (b.type === "permission_request") {
                  const startIdx = i;
                  const items: NonNullable<ChatMessage["permissionRequests"]> = [];
                  while (i < blocks.length && blocks[i].type === "permission_request") {
                    const pb = blocks[i];
                    if (pb.type === "permission_request") {
                      const item = permMap.get(pb.requestId);
                      if (item) items.push(item);
                    }
                    i += 1;
                  }
                  if (items.length > 0) {
                    nodes.push(
                      <div key={`perms-${startIdx}`} style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                        {items.map(renderPermCard)}
                      </div>
                    );
                  }
                } else {
                  i += 1;
                }
              }

              return nodes;
            };

            return (
              <div
                key={msg.id}
                className={`m-msg ${msg.role} ${msg.isError ? "error" : ""}`}
              >
                <div className="m-msg-role">
                  <span>{msg.role === "user" ? "You" : msg.role === "assistant" ? activeTab.harness : "System"}</span>
                  {msg.isStreaming && <span style={{ color: "var(--warn)" }}>streaming…</span>}
                </div>

                {hasOrderedBlocks ? (
                  <>
                    {renderOrderedBlocks()}
                    {imgs.length > 0 && (
                      <div className="m-img-grid">
                        {imgs.map((p) => {
                          const url = getMobileFileUrl(p, token);
                          return (
                            <img
                              key={p}
                              src={url}
                              alt={basename(p)}
                              className="m-img-thumb"
                              loading="lazy"
                              onClick={() => setLightboxUrl(url)}
                            />
                          );
                        })}
                      </div>
                    )}
                  </>
                ) : (
                  <>
                    {msg.thinking && (
                      <details className="m-thinking">
                        <summary>Thinking</summary>
                        <pre>{msg.thinking}</pre>
                      </details>
                    )}

                    {msg.content && (
                      msg.role === "user" ? (
                        <div className="m-msg-text">{msg.content}</div>
                      ) : (
                        <div className="m-md">{renderFormattedText(msg.content)}</div>
                      )
                    )}

                    {imgs.length > 0 && (
                      <div className="m-img-grid">
                        {imgs.map((p) => {
                          const url = getMobileFileUrl(p, token);
                          return (
                            <img
                              key={p}
                              src={url}
                              alt={basename(p)}
                              className="m-img-thumb"
                              loading="lazy"
                              onClick={() => setLightboxUrl(url)}
                            />
                          );
                        })}
                      </div>
                    )}

                    {msg.toolCalls && msg.toolCalls.length > 0 && (
                      <div className="m-tools">
                        {msg.toolCalls.map((tc) => (
                          <span
                            key={tc.id}
                            className={`m-tool-pill ${tc.isError ? "error" : ""}`}
                          >
                            {tc.name}
                          </span>
                        ))}
                      </div>
                    )}

                    {msg.permissionRequests?.map(renderPermCard)}
                  </>
                )}
              </div>
            );
          })
        )}
        <div ref={messagesEndRef} />
      </main>

      {/* Composer */}
      <footer className="m-composer">
        {draftAttachments.length > 0 && (
          <div className="m-draft-imgs">
            {draftAttachments.map((a) => (
              <span key={a.id} className="m-draft-img-chip">
                <span>{a.name}</span>
                <button
                  style={{
                    background: "none",
                    border: "none",
                    color: "var(--text-muted)",
                    padding: 0,
                    cursor: "pointer",
                  }}
                  onClick={() =>
                    setDraftAttachments((prev) => prev.filter((x) => x.id !== a.id))
                  }
                >
                  ×
                </button>
              </span>
            ))}
          </div>
        )}
        <div className="m-composer-row">
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            style={{ display: "none" }}
            onChange={handleFilePick}
          />
          <button
            className="m-icon-btn"
            style={{ height: 40, padding: "0 11px" }}
            onClick={() => fileInputRef.current?.click()}
            title="Attach image"
          >
            Img
          </button>
          <textarea
            className="m-textarea"
            rows={1}
            placeholder={activeProject ? "Message agent…" : "Create a chat first…"}
            value={composerText}
            onChange={(e) => setComposerText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void handleSend();
              }
            }}
          />
          {isBusy ? (
            <button
              className="m-btn danger"
              style={{ height: 40 }}
              onClick={handleCancel}
            >
              Stop
            </button>
          ) : (
            <button
              className="m-btn primary"
              style={{ height: 40 }}
              disabled={!activeTab || !activeProject}
              onClick={handleSend}
            >
              Send
            </button>
          )}
        </div>
      </footer>

      {/* Agents Sheet */}
      {sheet === "agents" && (
        <div className="m-sheet-backdrop" onClick={() => setSheet("none")}>
          <div className="m-sheet" onClick={(e) => e.stopPropagation()}>
            <div className="m-sheet-header">
              <span>
                Agents ({runningCount} running / {state?.tabs.length ?? 0} total)
              </span>
              <button className="m-icon-btn" onClick={() => setSheet("none")}>
                Close
              </button>
            </div>
            <div className="m-sheet-body">
              {(state?.tabs ?? []).length === 0 ? (
                <div style={{ color: "var(--text-muted)", fontSize: 13 }}>
                  No open agents yet. Tap <strong>+</strong> to start one.
                </div>
              ) : (
                (state?.tabs ?? []).map((tab) => {
                  const proj = state?.projects.find((p) => p.id === tab.projectId);
                  const pending = pendingPermCount(tab);
                  const isTabBusy =
                    tab.status === "running" || tab.status === "compacting";
                  const limit =
                    tab.usage.contextLimit || HARNESS_CONTEXT_LIMITS[tab.harness];
                  const pct =
                    limit > 0
                      ? Math.min(100, Math.round((tab.usage.contextUsed / limit) * 100))
                      : 0;
                  return (
                    <div
                      key={tab.id}
                      className={`m-agent-card ${tab.id === activeTab?.id ? "active" : ""}`}
                      onClick={() => {
                        void handleSelectTab(tab.id);
                        setSheet("none");
                      }}
                    >
                      <div className="m-agent-card-top">
                        <div className="m-agent-card-title">
                          <span className={`m-tab-status ${tab.status}`} />
                          <span>{tab.title || "Untitled"}</span>
                        </div>
                        <span
                          className={`m-status-badge ${
                            pending > 0 ? "warn" : tab.status
                          }`}
                        >
                          {pending > 0
                            ? `${pending} approval`
                            : tab.status === "compacting"
                              ? "compacting"
                              : tab.status}
                        </span>
                      </div>
                      <div className="m-agent-card-meta">
                        <span>
                          {proj?.name ?? "No project"} · {tab.harness} ·{" "}
                          {tab.model || "default"}
                        </span>
                        <span>{pct}% ctx</span>
                      </div>
                      <div
                        className="m-agent-card-actions"
                        onClick={(e) => e.stopPropagation()}
                      >
                        {isTabBusy && (
                          <button
                            className="m-icon-btn"
                            style={{ height: 26, color: "var(--danger)", borderColor: "var(--danger)" }}
                            onClick={() => void handleStopTab(tab.id)}
                          >
                            Stop
                          </button>
                        )}
                        <button
                          className="m-icon-btn"
                          style={{ height: 26 }}
                          onClick={() => void handleCloseTab(tab.id)}
                        >
                          Close
                        </button>
                      </div>
                    </div>
                  );
                })
              )}
              <button
                className="m-btn primary"
                onClick={() => void openNewChatSheet()}
              >
                + New Chat
              </button>
            </div>
          </div>
        </div>
      )}

      {/* New Chat Sheet */}
      {sheet === "new" && (
        <div className="m-sheet-backdrop" onClick={() => setSheet("none")}>
          <div className="m-sheet" onClick={(e) => e.stopPropagation()}>
            <div className="m-sheet-header">
              <span>New Chat</span>
              <button className="m-icon-btn" onClick={() => setSheet("none")}>
                Close
              </button>
            </div>
            <div className="m-sheet-body">
              <div className="m-field">
                <span>Project Folder</span>
                <input
                  className="m-input"
                  value={projectSearch}
                  onChange={(e) => setProjectSearch(e.target.value)}
                  placeholder="Filter projects…"
                />
              </div>

              <div className="m-project-list">
                {allProjectChoices.length === 0 ? (
                  <div className="m-project-empty">No matching projects.</div>
                ) : (
                  allProjectChoices.map((proj) => {
                    const selected =
                      selectedProjectPath.toLowerCase() === proj.path.toLowerCase();
                    return (
                      <button
                        key={proj.path}
                        type="button"
                        className={`m-project-item ${selected ? "selected" : ""}`}
                        onClick={() => setSelectedProjectPath(proj.path)}
                      >
                        <div className="m-project-item-row">
                          <span className="m-project-item-name">{proj.name}</span>
                          {proj.saved && <span className="m-saved-pill">Saved</span>}
                        </div>
                        <span className="m-project-item-path">{proj.path}</span>
                      </button>
                    );
                  })
                )}
              </div>

              {showCustomPath ? (
                <label className="m-field">
                  Custom folder path
                  <input
                    className="m-input"
                    value={selectedProjectPath}
                    onChange={(e) => setSelectedProjectPath(e.target.value)}
                    placeholder="D:\code\my-project"
                  />
                </label>
              ) : (
                <button
                  type="button"
                  className="m-link-btn"
                  onClick={() => setShowCustomPath(true)}
                >
                  + Enter custom folder path
                </button>
              )}

              <div className="m-field">
                <span>CLI Harness</span>
                <div className="m-segmented">
                  {(["agy", "claude", "dsh"] as HarnessKind[]).map((h) => (
                    <button
                      key={h}
                      type="button"
                      className={`m-seg-btn ${newHarness === h ? "active" : ""}`}
                      onClick={() => void handleNewHarnessChange(h)}
                    >
                      {h === "agy"
                        ? "Antigravity"
                        : h === "claude"
                          ? "Claude Code"
                          : "DeepSeek"}
                    </button>
                  ))}
                </div>
              </div>

              <div className="m-field">
                <span>Model</span>
                <select
                  className="m-select"
                  value={activeNewGroupInfo?.group.key ?? ""}
                  onChange={(e) => {
                    const nextGroup = groupedNewModels.find(
                      (g) => g.key === e.target.value
                    );
                    if (!nextGroup) return;
                    const preferredEffort =
                      activeNewGroupInfo?.variant.effort ?? "medium";
                    const picked = pickBestVariant(
                      nextGroup.variants,
                      preferredEffort
                    );
                    setNewModel(picked.id);
                    if (picked.efforts && picked.efforts.length > 1) {
                      const matched = newEffort
                        ? picked.efforts.find(
                            (l) => l.toLowerCase() === newEffort.toLowerCase()
                          )
                        : undefined;
                      const med = picked.efforts.find(
                        (l) => l.toLowerCase() === "medium"
                      );
                      setNewEffort(
                        matched ??
                          med ??
                          picked.efforts[Math.floor(picked.efforts.length / 2)]
                      );
                    } else {
                      setNewEffort("");
                    }
                  }}
                >
                  {groupedNewModels.map((grp) => (
                    <option key={grp.key} value={grp.key}>
                      {grp.baseLabel}
                    </option>
                  ))}
                </select>
              </div>

              {activeNewEffortVariants && (
                <div className="m-field">
                  <div className="m-effort-header">
                    <span>Effort</span>
                    <span className="m-effort-label">
                      {activeNewEffortVariants[
                        activeNewGroupInfo?.variantIndex ?? 0
                      ]?.effortLabel ?? ""}
                    </span>
                  </div>
                  <div className="m-effort-row">
                    <input
                      type="range"
                      className="m-effort-slider"
                      min={0}
                      max={activeNewEffortVariants.length - 1}
                      step={1}
                      value={activeNewGroupInfo?.variantIndex ?? 0}
                      aria-label="Effort level"
                      onChange={(e) => {
                        const nextVariant =
                          activeNewEffortVariants[Number(e.target.value)];
                        if (nextVariant) {
                          setNewModel(nextVariant.id);
                        }
                      }}
                    />
                  </div>
                </div>
              )}

              {activeNewExplicitEfforts && (
                <div className="m-field">
                  <div className="m-effort-header">
                    <span>Effort</span>
                    <span className="m-effort-label">
                      {formatEffortLabel(
                        activeNewExplicitEfforts[newExplicitEffortIndex] ?? ""
                      )}
                    </span>
                  </div>
                  <div className="m-effort-row">
                    <input
                      type="range"
                      className="m-effort-slider"
                      min={0}
                      max={activeNewExplicitEfforts.length - 1}
                      step={1}
                      value={newExplicitEffortIndex}
                      aria-label="Effort level"
                      onChange={(e) => {
                        const nextEffort =
                          activeNewExplicitEfforts[Number(e.target.value)];
                        if (nextEffort) {
                          setNewEffort(nextEffort);
                        }
                      }}
                    />
                  </div>
                </div>
              )}

              <div className="m-field">
                <span>Permissions</span>
                <div className="m-project-list">
                  {(Object.keys(APPROVAL_MODE_META) as ApprovalMode[]).map((mode) => {
                    const meta = APPROVAL_MODE_META[mode];
                    const selected = newApprovalMode === mode;
                    return (
                      <button
                        key={mode}
                        type="button"
                        className={`m-project-item ${selected ? "selected" : ""}`}
                        onClick={() => setNewApprovalMode(mode)}
                      >
                        <div className="m-project-item-row">
                          <span className="m-project-item-name">{meta.label}</span>
                          {selected && <span className="m-saved-pill">Selected</span>}
                        </div>
                        <span className="m-project-item-path">{meta.description}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <button
                className="m-btn primary"
                disabled={!selectedProjectPath.trim()}
                onClick={handleCreateChat}
              >
                Create Chat
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Past Chats Sheet */}
      {sheet === "history" && (
        <div className="m-sheet-backdrop" onClick={() => setSheet("none")}>
          <div className="m-sheet" onClick={(e) => e.stopPropagation()}>
            <div className="m-sheet-header">
              <span>Past Chats</span>
              <button className="m-icon-btn" onClick={() => setSheet("none")}>
                Close
              </button>
            </div>
            <div className="m-sheet-body">
              {historyLoading ? (
                <div style={{ color: "var(--text-muted)", fontSize: 13 }}>
                  Loading conversations…
                </div>
              ) : historyList.length === 0 ? (
                <div style={{ color: "var(--text-muted)", fontSize: 13 }}>
                  No past conversations found.
                </div>
              ) : (
                historyList.map((item) => (
                  <button
                    key={`${item.harness}-${item.id}`}
                    className="m-list-item"
                    onClick={() => handleLoadPastChat(item)}
                  >
                    <div className="m-list-item-title">
                      {item.title || item.id.slice(0, 8)}
                    </div>
                    <div className="m-list-item-sub">
                      {item.harness} · {item.ageLabel ?? ""} · {item.preview}
                    </div>
                  </button>
                ))
              )}
            </div>
          </div>
        </div>
      )}

      {/* Git Sheet */}
      {sheet === "git" && (
        <div className="m-sheet-backdrop" onClick={() => setSheet("none")}>
          <div className="m-sheet" onClick={(e) => e.stopPropagation()}>
            <div className="m-sheet-header">
              <span>Git Commit &amp; Push</span>
              <button className="m-icon-btn" onClick={() => setSheet("none")}>
                Close
              </button>
            </div>
            <div className="m-sheet-body">
              {!activeProject ? (
                <div style={{ fontSize: 13, color: "var(--text-muted)" }}>
                  Select a chat with a project folder first.
                </div>
              ) : !gitStatus ? (
                <div style={{ fontSize: 13, color: "var(--text-muted)" }}>
                  Checking git status…
                </div>
              ) : !gitStatus.isRepo ? (
                <div style={{ fontSize: 13, color: "var(--text-muted)" }}>
                  {activeProject.name} is not a git repository.
                </div>
              ) : (
                <>
                  <div style={{ fontSize: 13, display: "flex", gap: 10, flexWrap: "wrap" }}>
                    <span>
                      Branch: <strong>{gitStatus.branch}</strong>
                    </span>
                    <span>Dirty: {gitStatus.dirtyCount}</span>
                    <span>Ahead: {gitStatus.aheadCount}</span>
                    {gitStatus.behindCount > 0 && (
                      <span>Behind: {gitStatus.behindCount}</span>
                    )}
                  </div>

                  {gitStatus.changedFiles.length > 0 && (
                    <div
                      style={{
                        maxHeight: 140,
                        overflowY: "auto",
                        padding: 8,
                        borderRadius: 8,
                        border: "1px solid var(--border)",
                        background: "var(--bg-input)",
                        fontSize: 11,
                        fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
                        whiteSpace: "pre-wrap",
                      }}
                    >
                      {gitStatus.changedFiles.join("\n")}
                    </div>
                  )}

                  <label className="m-field">
                    Commit message
                    <input
                      className="m-input"
                      value={commitMsg}
                      onChange={(e) => setCommitMsg(e.target.value)}
                      placeholder="Describe your changes…"
                    />
                  </label>

                  <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                    <button
                      className="m-btn"
                      disabled={gitBusy || gitStatus.dirtyCount === 0}
                      onClick={handleGenerateCommitMsg}
                    >
                      AI Message
                    </button>
                    <button
                      className="m-btn primary"
                      disabled={gitBusy || !commitMsg.trim() || gitStatus.dirtyCount === 0}
                      onClick={handleCommit}
                    >
                      Commit All
                    </button>
                    <button
                      className="m-btn"
                      disabled={gitBusy || !gitStatus.hasRemote}
                      onClick={handlePush}
                    >
                      Push
                    </button>
                  </div>

                  {gitNotice && (
                    <div style={{ fontSize: 12, color: "var(--text-secondary)" }}>
                      {gitNotice}
                    </div>
                  )}
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Lightbox */}
      {lightboxUrl && (
        <div className="m-lightbox" onClick={() => setLightboxUrl(null)}>
          <img src={lightboxUrl} alt="Preview" />
        </div>
      )}
    </div>
  );
}
