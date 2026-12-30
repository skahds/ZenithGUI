import { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
  type PastConversation,
  type PersistedState,
  type Project,
  type TabSession,
} from "../types";
import {
  createNewTab,
  getDefaultApprovalMode,
  makeId,
  saveLastApprovalMode,
} from "../utils/tabHelpers";
import {
  effortIndex,
  kenariModel,
  modelEffort,
  formatEffortLabel,
  groupModels,
  pickBestVariant,
} from "../modelUtils";
import {
  captureTokenFromUrl,
  clearMobileToken,
  mobileApi,
  saveMobileToken,
} from "./remoteClient";
import { useMobileSync } from "./useMobileSync";
import { basename } from "./utils";
import { MobileTabsBar } from "./components/MobileTabsBar";
import { MobileChatStream } from "./components/MobileChatStream";
import { MobileComposer } from "./components/MobileComposer";
import "./mobile.css";

export default function MobileApp() {
  const [token, setToken] = useState<string>(() => captureTokenFromUrl());
  const [tokenInput, setTokenInput] = useState("");
  const [authError, setAuthError] = useState<string | null>(null);
  const [bannerError, setBannerError] = useState<string | null>(null);

  const {
    connected,
    syncError,
    setSyncError,
    loading,
    state,
    setState,
    stateRef,
    confirmRunStarted,
    syncFromDesktop,
    forceReconnect,
    prepareForNewRun,
    markTabCancelled,
    persistState,
  } = useMobileSync({
    token,
    setToken,
    setAuthError,
    setBannerError,
  });

  const [composerText, setComposerText] = useState("");
  const [draftAttachments, setDraftAttachments] = useState<DraftAttachment[]>([]);
  const [sending, setSending] = useState(false);
  const sendingRef = useRef(false);
  const [uploadingAttachment, setUploadingAttachment] = useState(false);
  const modelsReqSeqRef = useRef(0);
  const effortCatalogs = useRef<Partial<Record<HarnessKind, ModelOption[]>>>({});
  const [lightboxUrl, setLightboxUrl] = useState<string | null>(null);

  const [sheet, setSheet] = useState<"none" | "new" | "history" | "git" | "agents">("none");

  // New chat modal state
  const [discoveredProjects, setDiscoveredProjects] = useState<DiscoveredProject[]>([]);
  const [selectedProjectPath, setSelectedProjectPath] = useState("");
  const [creatingChat, setCreatingChat] = useState(false);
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

  const runningCount = useMemo(
    () =>
      (state?.tabs ?? []).filter(
        (t) => t.status === "running" || t.status === "compacting"
      ).length,
    [state?.tabs]
  );

  const pendingByTab = useMemo(() => {
    const map = new Map<string, { count: number; first: number }>();
    for (const tab of state?.tabs ?? []) {
      let count = 0;
      let first = -1;
      tab.messages.forEach((message, index) => {
        if (!message.permissionRequests) return;
        for (const request of message.permissionRequests) {
          if (request.status !== "pending") continue;
          if (!count) first = index;
          count++;
        }
      });
      if (count) map.set(tab.id, { count, first });
    }
    return map;
  }, [state?.tabs]);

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
    return HARNESS_META[newHarness].models.map(id =>
      newHarness === "dsh" ? kenariModel(id) : { id, label: id }
    );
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

  const newExplicitEffortIndex = effortIndex(activeNewExplicitEfforts, newEffort);

  const contextUsed = activeTab?.usage.contextUsed ?? 0;
  const contextLimit =
    activeTab?.usage.contextLimit ??
    (activeTab ? HARNESS_CONTEXT_LIMITS[activeTab.harness] : 500000);
  const contextPct =
    contextLimit > 0 ? Math.min(100, Math.round((contextUsed / contextLimit) * 100)) : 0;
  const isBusy =
    activeTab?.status === "running" || activeTab?.status === "compacting";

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
    setAuthError(null);
    effortCatalogs.current = {};
    setToken(extracted);
    setTokenInput("");
  };

  const handleSelectTab = useCallback(
    async (tabId: string) => {
      if (!stateRef.current) return;
      // Tab selection on mobile is local so it doesn't hijack desktop's active tab
      setState((prev) => (prev ? { ...prev, activeTabId: tabId } : prev));
    },
    [setState, stateRef]
  );

  const handleSend = async () => {
    if (sendingRef.current || isBusy) return;
    if (!state || !activeTab || !activeProject) {
      setBannerError("Select or create a chat bound to a project first.");
      return;
    }
    const text = composerText.trim();
    if (!text && draftAttachments.length === 0) return;

    sendingRef.current = true;
    setSending(true);
    const prevText = composerText;
    const prevAttachments = draftAttachments;

    try {
      if (activeTab.delegated) {
        try {
          await mobileApi.sendDelegated(token, {
            tabId: activeTab.id, projectId: activeProject.id, model: activeTab.model,
            discussorModel: activeTab.discussor?.model ?? "", prompt: text,
            attachments: prevAttachments.map(({ previewDataUrl: _preview, ...rest }) => rest),
          });
          setComposerText("");
          setDraftAttachments([]);
        } catch (err) {
          setBannerError(err instanceof Error ? err.message : String(err));
          syncFromDesktop();
        }
        return;
      }
      const attachmentSuffix = prevAttachments
        .map((a) => `\n[Attached image: ${a.path}]`)
        .join("");
      const fullPrompt = `${text}${attachmentSuffix}`.trim();

      const userMsg: ChatMessage = {
        id: makeId(),
        role: "user",
        content: fullPrompt,
        createdAt: Date.now(),
      };

      const isFirstMessage = activeTab.messages.length === 0 && !activeTab.titleLocked;
      const titleSeed = text || prevAttachments[0]?.name || "Attachment";
      const autoTitle =
        titleSeed.length > 26 ? `${titleSeed.slice(0, 26)}…` : titleSeed;

      const nextTabs = state.tabs.map((t) =>
        t.id === activeTab.id
          ? {
              ...t,
              title: isFirstMessage ? autoTitle : t.title,
              messages: [...t.messages, userMsg],
              status: "running" as const,
              updatedAt: Date.now(),
            }
          : t
      );
      const nextState: PersistedState = { ...state, tabs: nextTabs };
      setComposerText("");
      setDraftAttachments([]);
      const saved = await persistState(nextState, { changedTabId: activeTab.id });
      if (!saved) {
        setComposerText(prevText);
        setDraftAttachments(prevAttachments);
        return;
      }

      prepareForNewRun(activeTab.id);

      try {
        let effort = activeTab.effort;
        if (activeTab.harness === "dsh") {
          effort = modelEffort([kenariModel(activeTab.model)], activeTab.model, effort);
        } else if (!effort && (activeTab.harness === "claude" || activeTab.harness === "codex")) {
          // Older desktop tabs may have no saved effort. Avoid probing the
          // CLI again on every message in such a tab.
          const models = effortCatalogs.current[activeTab.harness]
            ?? await mobileApi.getModels(token, activeTab.harness).catch(() => []);
          if (models.length) effortCatalogs.current[activeTab.harness] = models;
          effort = modelEffort(models, activeTab.model);
        }
        const res = await mobileApi.startRun(token, {
          tabId: activeTab.id,
          harness: activeTab.harness,
          model: activeTab.model,
          projectPath: activeProject.path,
          prompt: fullPrompt,
          images: prevAttachments.filter(a => a.mimeType.startsWith("image/")).map(a => a.path),
          sessionId: activeTab.cliSessionId ?? null,
          approvalMode: activeTab.approvalMode,
          allowedTools: activeTab.allowedTools || null,
          effort: effort ?? null,
        });
        confirmRunStarted(activeTab.id, res.runId);
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        setBannerError(errMsg);
        const current = stateRef.current ?? nextState;
        const errChatMsg: ChatMessage = {
          id: makeId(),
          role: "assistant",
          content: `Failed to start run: ${errMsg}`,
          isError: true,
          createdAt: Date.now(),
          completedAt: Date.now(),
        };
        const recoveredState: PersistedState = {
          ...current,
          tabs: current.tabs.map((t) =>
            t.id === activeTab.id
              ? {
                  ...t,
                  status: "error" as const,
                  messages: [...t.messages, errChatMsg],
                  updatedAt: Date.now(),
                }
              : t
          ),
        };
        await persistState(recoveredState, { changedTabId: activeTab.id });
      }
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  };

  const handleCancel = async () => {
    if (!activeTab) return;
    try {
      await mobileApi.cancelRun(token, activeTab.id);
      markTabCancelled(activeTab.id);
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCompact = async () => {
    if (!state || !activeTab || !activeProject || isBusy) return;
    const nextTabs = state.tabs.map((t) =>
      t.id === activeTab.id
        ? { ...t, status: "compacting" as const, updatedAt: Math.max(t.updatedAt + 1, Date.now()) }
        : t
    );
    const saved = await persistState({ ...state, tabs: nextTabs }, { changedTabId: activeTab.id });
    if (!saved) return;
    prepareForNewRun(activeTab.id);
    try {
      const res = await mobileApi.startCompact(token, {
        tabId: activeTab.id,
        harness: activeTab.harness,
        model: activeTab.model,
        projectPath: activeProject.path,
        sessionId: activeTab.cliSessionId ?? null,
      });
      confirmRunStarted(activeTab.id, res.runId);
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : String(err));
      const current = stateRef.current;
      if (current) {
        await persistState({
          ...current,
          tabs: current.tabs.map((t) =>
            t.id === activeTab.id && t.status === "compacting"
              ? { ...t, status: "idle" as const, updatedAt: Date.now() }
              : t
          ),
        }, { changedTabId: activeTab.id });
      }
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

  const handlePermissionRef = useRef(handlePermission);
  handlePermissionRef.current = handlePermission;
  const stableOnPermission = useCallback(
    (
      requestId: string,
      decision: "allow" | "always_allow" | "deny",
      input: Record<string, unknown>,
      toolName?: string
    ) => {
      void handlePermissionRef.current(requestId, decision, input, toolName);
    },
    []
  );

  const handleFilePick = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setUploadingAttachment(true);
    try {
      const reader = new FileReader();
      reader.onload = async () => {
        try {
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
        } catch (err) {
          setBannerError(err instanceof Error ? err.message : String(err));
        } finally {
          setUploadingAttachment(false);
        }
      };
      reader.onerror = () => {
        setBannerError("Failed to read selected file.");
        setUploadingAttachment(false);
      };
      reader.readAsDataURL(file);
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : String(err));
      setUploadingAttachment(false);
    }
  };

  const handleSendRef = useRef(handleSend);
  handleSendRef.current = handleSend;
  const stableOnSend = useCallback(() => {
    void handleSendRef.current();
  }, []);

  const handleCancelRef = useRef(handleCancel);
  handleCancelRef.current = handleCancel;
  const stableOnCancel = useCallback(() => {
    void handleCancelRef.current();
  }, []);

  const handleCompactRef = useRef(handleCompact);
  handleCompactRef.current = handleCompact;
  const stableOnCompact = useCallback(() => {
    void handleCompactRef.current();
  }, []);

  const handleFilePickRef = useRef(handleFilePick);
  handleFilePickRef.current = handleFilePick;
  const stableOnFilePick = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      void handleFilePickRef.current(e);
    },
    []
  );

  const handleRemoveAttachment = useCallback((id: string) => {
    setDraftAttachments((prev) => prev.filter((x) => x.id !== id));
  }, []);

  const openNewChatSheet = async () => {
    setProjectSearch("");
    setShowCustomPath(false);
    setSheet("new");
    setSelectedProjectPath(prev => prev || activeProject?.path || state?.projects[0]?.path || "");
    void mobileApi.discoverProjects(token).then(discovered => {
      setDiscoveredProjects(discovered);
      setSelectedProjectPath(prev => prev || discovered[0]?.path || "");
    }).catch(() => {});
    const reqSeq = ++modelsReqSeqRef.current;
    try {
      const models = await mobileApi.getModels(token, newHarness);
      if (reqSeq !== modelsReqSeqRef.current) return;
      setModelOptions(models);
      if (models.length > 0 && !newModel) {
        const grouped = groupModels(models);
        const first = grouped[0];
        if (first) {
          const picked = pickBestVariant(first.variants, "medium");
          setNewModel(current => current || picked.id);
          setNewEffort("");
        }
      }
    } catch {
      // ignore
    }
  };

  const handleNewHarnessChange = async (h: HarnessKind) => {
    setNewHarness(h);
    setModelOptions([]);
    setNewModel(HARNESS_META[h].models[0] ?? "");
    setNewEffort("");
    const reqSeq = ++modelsReqSeqRef.current;
    try {
      const models = await mobileApi.getModels(token, h);
      if (reqSeq !== modelsReqSeqRef.current) return;
      setModelOptions(models);
      const grouped = groupModels(models);
      const first = grouped[0];
      if (first) {
        const picked = pickBestVariant(first.variants, "medium");
        setNewModel(picked.id);
        setNewEffort("");
      } else {
        setNewModel(HARNESS_META[h].models[0] ?? "");
        setNewEffort("");
      }
    } catch {
      if (reqSeq !== modelsReqSeqRef.current) return;
      setModelOptions([]);
      setNewModel(HARNESS_META[h].models[0] ?? "");
      setNewEffort("");
    }
  };

  const handleCreateChat = async () => {
    if (creatingChat || !state || !selectedProjectPath.trim()) return;
    setCreatingChat(true);
    setBannerError(null);
    try {
      await createChat(state);
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : String(err));
    } finally {
      setCreatingChat(false);
    }
  };

  const createChat = async (state: PersistedState) => {
    const normPath = selectedProjectPath.trim();
    let project = state.projects.find(
      (p) => p.path.toLowerCase() === normPath.toLowerCase()
    );
    let projects = state.projects;
    if (!project) {
      let resolvedPath = normPath;
      try {
        const ensured = await mobileApi.ensureProject(token, normPath);
        if (ensured.path) resolvedPath = ensured.path;
      } catch (err) {
        setBannerError(err instanceof Error ? err.message : String(err));
        return;
      }
      state = stateRef.current ?? state;
      projects = state.projects;
      project = projects.find(
        (p) => p.path.toLowerCase() === resolvedPath.toLowerCase()
      );
      if (!project) {
        project = {
          id: makeId(),
          name: basename(resolvedPath),
          path: resolvedPath,
          lastUsedAt: Date.now(),
        };
        projects = [project, ...projects];
      }
    }
    saveLastApprovalMode(newApprovalMode);
    const tab = createNewTab({
      project,
      harness: newHarness,
      model: activeNewGroupInfo?.variant.id ?? "",
      effort: activeNewExplicitEfforts?.[newExplicitEffortIndex],
      approvalMode: newApprovalMode,
      index: state.tabs.length,
    });
    const next: PersistedState = {
      ...state,
      projects,
      tabs: [...state.tabs, tab],
      activeTabId: tab.id,
    };
    const saved = await persistState(next, { changedTabId: tab.id, preferLocalActive: true, creating: true });
    if (saved) setSheet("none");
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
      const projPath = item.projectPath?.trim();
      if (!projPath) throw new Error("Cannot resume a session without its project folder.");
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
        { changedTabId: tab.id, preferLocalActive: true }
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

  const handleCloseTab = async (tabId: string) => {
    if (!state) return;
    const target = state.tabs.find((t) => t.id === tabId);
    if (target && (target.status === "running" || target.status === "compacting")) {
      try {
        await mobileApi.cancelRun(token, tabId);
      } catch (err) {
        setBannerError(err instanceof Error ? err.message : String(err));
        syncFromDesktop();
        return;
      }
      markTabCancelled(tabId);
    }
    const latest = stateRef.current ?? state;
    const remaining = latest.tabs.filter((t) => t.id !== tabId);
    const nextActiveId =
      latest.activeTabId === tabId
        ? remaining[0]?.id ?? null
        : latest.activeTabId;
    await persistState(
      { ...latest, tabs: remaining, activeTabId: nextActiveId },
      { closeTabId: tabId, preferLocalActive: true }
    );
  };

  const handleStopTab = async (tabId: string) => {
    try {
      await mobileApi.cancelRun(token, tabId);
      markTabCancelled(tabId);
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : String(err));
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
          {!connected && !loading && (
            <button
              type="button"
              className="m-reconnect-pill"
              onClick={() => void forceReconnect()}
              title="Tap to reconnect"
            >
              Offline · Retry
            </button>
          )}
          <button className="m-icon-btn" onClick={() => setSheet("agents")} title="Agents">
            Agents
          </button>
          <button className="m-icon-btn" onClick={openHistorySheet} title="Past chats">
            History
          </button>
          <button className="m-icon-btn" onClick={openGitSheet} title="Git commit & push">
            Git
          </button>
          <button className="m-icon-btn accent" onClick={state ? openNewChatSheet : forceReconnect}
            disabled={loading} title={state ? "New chat" : "Retry loading chats"}>
            {loading ? "…" : state ? "+" : "Retry"}
          </button>
        </div>
      </header>

      {(bannerError || syncError) && (
        <div className="m-error-banner" role="alert">
          <span>{bannerError || syncError}</span>
          <button
            className="m-icon-btn"
            style={{ height: 24, padding: "0 8px" }}
            onClick={() => bannerError ? setBannerError(null) : setSyncError(null)}
          >
            Dismiss
          </button>
        </div>
      )}

      <MobileTabsBar
        pendingByTab={pendingByTab}
        tabs={state?.tabs ?? []}
        activeTab={activeTab}
        activeProject={activeProject}
        contextUsed={contextUsed}
        contextLimit={contextLimit}
        contextPct={contextPct}
        isBusy={isBusy}
        onSelectTab={handleSelectTab}
        onCompact={stableOnCompact}
      />

      <MobileChatStream
        key={activeTab?.id}
        firstPending={activeTab ? pendingByTab.get(activeTab.id)?.first : undefined}
        unavailable={!state}
        onRetry={forceReconnect}
        loading={loading}
        activeTab={activeTab}
        activeProject={activeProject}
        token={token}
        onPermission={stableOnPermission}
        onOpenLightbox={setLightboxUrl}
      />

      {activeTab?.delegated && (
        <div className="m-msg-meta" style={{ padding: "4px 12px" }}>
          Auto · {activeTab.discussor?.model} → {activeTab.model} · Both may receive chat history and attachments
        </div>
      )}
      <MobileComposer
        activeTab={activeTab}
        activeProject={activeProject}
        isBusy={isBusy}
        sending={sending}
        uploadingAttachment={uploadingAttachment}
        composerText={composerText}
        draftAttachments={draftAttachments}
        onComposerTextChange={setComposerText}
        onRemoveAttachment={handleRemoveAttachment}
        onFilePick={stableOnFilePick}
        onSend={stableOnSend}
        onCancel={stableOnCancel}
      />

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
                  const pending = pendingByTab.get(tab.id)?.count ?? 0;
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
              <button
                type="button"
                className="m-btn"
                onClick={() => {
                  clearMobileToken();
                  setToken("");
                  setSheet("none");
                }}
              >
                Unpair Device
              </button>
            </div>
          </div>
        </div>
      )}

      {/* New Chat Sheet */}
      {sheet === "new" && (
        <div className="m-sheet-backdrop" onClick={() => !creatingChat && setSheet("none")}>
          <div className="m-sheet" onClick={(e) => e.stopPropagation()}>
            <div className="m-sheet-header">
              <span>New Chat</span>
              <button className="m-icon-btn" disabled={creatingChat} onClick={() => setSheet("none")}>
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
                  {(["agy", "claude", "dsh", "codex"] as HarnessKind[]).map((h) => (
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
                          : h === "codex"
                            ? "Codex"
                            : "Kenari"}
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
                    setNewEffort(modelEffort(effectiveNewModels, picked.id, newEffort) ?? "");
                  }}
                >
                  {!groupedNewModels.length && <option value="">CLI default</option>}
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
                    const codex = newHarness === "codex";
                    if (codex && (mode === "ask" || mode === "auto_edit")) return null;
                    const meta = codex && mode === "auto"
                      ? { label: "Auto", description: "Workspace writes with automatic review" }
                      : codex && mode === "bypass"
                        ? { label: "Bypass", description: "No sandbox or approvals" }
                        : APPROVAL_MODE_META[mode];
                    const selected = (codex && newApprovalMode === "ask" ? "plan"
                      : codex && newApprovalMode === "auto_edit" ? "auto" : newApprovalMode) === mode;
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

              {bannerError && <div role="alert" className="m-error-banner">{bannerError}</div>}
              <button
                className="m-btn primary"
                disabled={creatingChat || !state || !selectedProjectPath.trim()}
                onClick={handleCreateChat}
              >
                {creatingChat ? "Creating…" : "Create Chat"}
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
