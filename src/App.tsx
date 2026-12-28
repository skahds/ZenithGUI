import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import "./styles.css";
import { modelEffort } from "./modelUtils";
import {
  DEFAULT_USAGE,
  HARNESS_CONTEXT_LIMITS,
  HARNESS_META,
  type AgentDecoration,
  type ApprovalMode,
  type ClosedTabRecord,
  type DraftAttachment,
  type DelegationMode,
  type DelegationDecision,
  type QueuedPrompt,
  type FilePreviewTarget,
  type HarnessAvailability,
  type HarnessKind,
  type LastModelSelection,
  type LocalUpdateInfo,
  type ModelOption,
  type NormalizedEvent,
  type PastConversation,
  type Project,
  type RemoteControlStatus,
  type TabSession,
} from "./types";
import {
  createNewTab,
  loadActiveTabId,
  loadClosedTabs,
  loadLastApprovalMode,
  loadLastSelection,
  loadPersistedState,
  loadProjects,
  loadTabs,
  makeId,
  saveActiveTabId,
  saveClosedTabs,
  saveLastApprovalMode,
  saveLastSelection,
  saveProjects,
  saveTabs,
} from "./store";
import { isTauriRuntime } from "./platform";
import { mockAdapter } from "./mockAdapter";
import {
  cancelCliRun,
  checkLocalUpdate,
  closeCliTab,
  detectHarnesses,
  discoverLocalProjects,
  fetchGitDiffSummary,
  fetchHarnessModels,
  fetchRemoteControlStatus,
  loadClaudeTranscript,
  respondPermission,
  revealInExplorer,
  runCliCompact,
  runCliStream,
  runLocalUpdate,
  startRemoteControl,
  stopRemoteControl,
} from "./cliAdapter";
import { DecoratedAgentBadge, UiIcons } from "./icons";
import { ProjectSelector } from "./components/ProjectSelector";
import { ChatView } from "./components/ChatView";
import { RightSidebar } from "./components/RightSidebar";
import { FileTreeSidebar } from "./components/FileTreeSidebar";
import { FilePreviewPane } from "./components/FilePreviewPane";
import { ImagePopupModal } from "./components/ImagePopupModal";
import { ThemePopover } from "./components/ThemePopover";
import { MobileRemotePanel } from "./components/MobileRemotePanel";
import { ChatBackdrop } from "./components/ChatBackdrop";
import { SidebarUsagePanel } from "./components/SidebarUsagePanel";
import { GitActions } from "./components/GitActions";
import { FileContextMenu, TabContextMenu } from "./components/AppContextMenus";
import {
  clampNumber,
  defaultModelsMap,
  isImageFilePath,
  loadSavedWidth,
} from "./utils/domHelpers";
import {
  appendMessageBlockRef,
  appendMessageDelta,
  useStreamingDeltas,
} from "./hooks/useStreamingDeltas";
import { useQuotaPolling } from "./hooks/useQuotaPolling";
import { useRemoteSync } from "./hooks/useRemoteSync";
import {
  applyPaletteToDocument,
  ensureThemeFolder,
  loadThemeSettings,
  openThemeFolder,
  saveThemeSettings,
  scanThemeFolder,
  type ThemeCatalog,
  type ThemeSettings,
} from "./themes";
import {
  buildPeerBadgesForProject,
  buildPeerContextHeader,
  extractFileTouches,
  findPeerCollision,
  type CollisionNotice,
} from "./sessionAwareness";
import {
  buildHandoffPrompt,
  buildReviewPrompt,
  pickAlternateHarness,
} from "./handoff";
import {
  isWindowAttentionNeeded,
  notifyAgentEvent,
  requestNotificationPermissionIfNeeded,
} from "./notifications";

import {
  discussionPrompt, discussorTabId, executionPrompt, mockDiscussion, parseDecision,
  preferredDiscussor, recentDialogue, saveDiscussor,
} from "./delegation";

export function App() {
  const [projects, setProjects] = useState<Project[]>(() => loadProjects());
  const [tabs, setTabs] = useState<TabSession[]>(() => {
    const existing = isTauriRuntime() ? [] : loadTabs();
    if (existing.length > 0) return existing;
    return [createNewTab({ index: 0 })];
  });
  const [activeTabId, setActiveTabId] = useState<string>(() => {
    const saved = loadActiveTabId();
    return saved ?? "";
  });
  const [closedTabs, setClosedTabs] = useState<ClosedTabRecord[]>(() =>
    isTauriRuntime() ? [] : loadClosedTabs()
  );
  const [lastSelection, setLastSelection] = useState<LastModelSelection | null>(() =>
    loadLastSelection()
  );
  const [lastApprovalMode, setLastApprovalMode] = useState<ApprovalMode | null>(() =>
    loadLastApprovalMode()
  );
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [leftSidebarOpen, setLeftSidebarOpen] = useState(true);
  const [previewTarget, setPreviewTarget] = useState<FilePreviewTarget | null>(null);
  const [imagePopupTarget, setImagePopupTarget] = useState<FilePreviewTarget | null>(null);
  const [leftSidebarWidth, setLeftSidebarWidth] = useState<number>(() =>
    loadSavedWidth("zenith.leftSidebarWidth", 244, 160, 520)
  );
  const [rightSidebarWidth, setRightSidebarWidth] = useState<number>(() =>
    loadSavedWidth("zenith.rightSidebarWidth", 268, 200, 520)
  );
  const [previewWidth, setPreviewWidth] = useState<number>(() =>
    loadSavedWidth("zenith.previewWidth", 440, 260, 880)
  );
  const [resizingPanel, setResizingPanel] = useState<"left" | "right" | "preview" | null>(null);
  const [tabContextMenu, setTabContextMenu] = useState<{
    tabId: string;
    x: number;
    y: number;
  } | null>(null);
  const [fileContextMenu, setFileContextMenu] = useState<{
    path: string;
    x: number;
    y: number;
  } | null>(null);
  const [copiedSessionId, setCopiedSessionId] = useState(false);
  const copySessionTimerRef = useRef<number | null>(null);
  const [rcOpen, setRcOpen] = useState(false);
  const [themeOpen, setThemeOpen] = useState(false);
  const [themeSettings, setThemeSettings] = useState<ThemeSettings>(() => loadThemeSettings());
  const [themeCatalog, setThemeCatalog] = useState<ThemeCatalog>(() => ({
    root: loadThemeSettings().folder,
    exists: false,
    palettes: [],
    backgrounds: [],
    icons: [],
    characters: [],
  }));
  const [themeLoading, setThemeLoading] = useState(false);
  const themeRef = useRef<HTMLDivElement | null>(null);
  const centerMainRef = useRef<HTMLDivElement | null>(null);
  const [importingProjects, setImportingProjects] = useState(false);
  const [collisionNotices, setCollisionNotices] = useState<CollisionNotice[]>([]);
  const tabsRef = useRef<TabSession[]>(tabs);
  tabsRef.current = tabs;
  const activeTabIdRef = useRef<string>(activeTabId);
  activeTabIdRef.current = activeTabId;
  const handleSendRef = useRef<
    (
      tabId: string,
      prompt: string,
      attachments?: DraftAttachment[],
      opts?: { steer?: boolean; mode?: DelegationMode }
    ) => Promise<void>
  >(async () => {});
  const lastCollisionAlertRef = useRef<Map<string, number>>(new Map());
  const collisionTimersRef = useRef<Map<string, number>>(new Map());
  const rcRef = useRef<HTMLDivElement | null>(null);
  const [hydrated, setHydrated] = useState(false);
  const [updateInfo, setUpdateInfo] = useState<LocalUpdateInfo | null>(null);
  const [updating, setUpdating] = useState(false);
  const [remoteStatuses, setRemoteStatuses] = useState<RemoteControlStatus[]>([
    { harness: "agy", running: false, pid: null, lastLine: null, error: null },
    { harness: "claude", running: false, pid: null, lastLine: null, error: null },
  ]);
  const [mobileServerRunning, setMobileServerRunning] = useState(false);
  const [modelsByHarness, setModelsByHarness] = useState<
    Record<HarnessKind, ModelOption[]>
  >(() => defaultModelsMap());
  const [modelsLoading, setModelsLoading] = useState(false);
  const [availability, setAvailability] = useState<
    Record<HarnessKind, HarnessAvailability>
  >({
    mock: {
      harness: "mock",
      available: true,
      path: "builtin",
      note: HARNESS_META.mock.note,
    },
    agy: {
      harness: "agy",
      available: HARNESS_META.agy.available,
      path: null,
      note: HARNESS_META.agy.note,
    },
    claude: {
      harness: "claude",
      available: HARNESS_META.claude.available,
      path: null,
      note: HARNESS_META.claude.note,
    },
    dsh: {
      harness: "dsh",
      available: HARNESS_META.dsh.available,
      path: null,
      note: HARNESS_META.dsh.note,
    },
    codex: {
      harness: "codex",
      available: HARNESS_META.codex.available,
      path: null,
      note: HARNESS_META.codex.note,
    },
  });

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
        e.preventDefault();
        window.dispatchEvent(new CustomEvent("zenith-open-find"));
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  useEffect(() => {
    const onContextMenu = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      const fileEl = target?.closest?.("[data-file-path]") as HTMLElement | null;
      if (fileEl) {
        const filePath = fileEl.dataset.filePath?.trim();
        if (filePath) {
          e.preventDefault();
          e.stopPropagation();
          setTabContextMenu(null);
          setFileContextMenu({
            path: filePath,
            x: Math.min(e.clientX, window.innerWidth - 220),
            y: Math.min(e.clientY, window.innerHeight - 140),
          });
          return;
        }
      }
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable)
      ) {
        return;
      }
      e.preventDefault();
    };
    window.addEventListener("contextmenu", onContextMenu);
    return () => window.removeEventListener("contextmenu", onContextMenu);
  }, []);

  useEffect(() => {
    if (!tabContextMenu && !fileContextMenu) return;
    const close = () => {
      setTabContextMenu(null);
      setFileContextMenu(null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    window.addEventListener("mousedown", close);
    window.addEventListener("blur", close);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("blur", close);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [tabContextMenu, fileContextMenu]);

  useEffect(() => {
    let mounted = true;
    loadPersistedState()
      .then((state) => {
        if (!mounted || !state) return;
        if (state.lastSelection) {
          setLastSelection(state.lastSelection);
        }
        if (state.lastApprovalMode) {
          setLastApprovalMode(state.lastApprovalMode);
        }
        if (state.projects.length > 0) setProjects(state.projects);
        if (state.tabs.length > 0) {
          setTabs(state.tabs);
          if (state.activeTabId) {
            setActiveTabId(state.activeTabId);
          }
        }
        if (Array.isArray(state.closedTabs) && state.closedTabs.length > 0) {
          setClosedTabs(state.closedTabs);
        }
      })
      .finally(() => {
        if (mounted) setHydrated(true);
      });
    return () => {
      mounted = false;
    };
  }, []);

  const {
    agyUsageLoading,
    claudeUsageLoading,
    codexUsageLoading,
    refreshAgyQuota,
    refreshClaudeQuota,
    refreshCodexQuota,
    geminiQuotaRows,
    headerQuotaLevel,
    quotaTooltip,
    claudeQuota,
    claudeQuotaLevel,
    claudeQuotaTooltip,
    codexQuota,
    codexQuotaLevel,
    codexQuotaTooltip,
  } = useQuotaPolling({
    agyAvailable: Boolean(availability.agy?.available),
    claudeAvailable: Boolean(availability.claude?.available),
    codexAvailable: Boolean(availability.codex?.available),
  });

  function refreshHarnessesAndModels() {
    setModelsLoading(true);
    detectHarnesses()
      .then((list) => {
        const map = {} as Record<HarnessKind, HarnessAvailability>;
        for (const item of list) {
          map[item.harness] = item;
        }
        setAvailability((prev) => ({ ...prev, ...map }));

        const jobs: Promise<void>[] = [];
        if (map.agy?.available) {
          jobs.push(
            fetchHarnessModels("agy").then((agyModels) => {
              if (agyModels && agyModels.length > 0) {
                setModelsByHarness((prev) => ({ ...prev, agy: agyModels }));
              }
            })
          );
        }
        if (map.claude?.available) {
          jobs.push(
            fetchHarnessModels("claude").then((claudeModels) => {
              if (claudeModels && claudeModels.length > 0) {
                setModelsByHarness((prev) => ({ ...prev, claude: claudeModels }));
              }
            })
          );
        }
        if (map.codex?.available) {
          jobs.push(
            fetchHarnessModels("codex").then((codexModels) => {
              if (codexModels && codexModels.length > 0) {
                setModelsByHarness((prev) => ({ ...prev, codex: codexModels }));
              }
            })
          );
        }
        jobs.push(
          fetchHarnessModels("dsh").then((kenariModels) => {
            if (kenariModels && kenariModels.length > 0) {
              setModelsByHarness((prev) => ({ ...prev, dsh: kenariModels }));
            }
          })
        );
        return Promise.allSettled(jobs);
      })
      .catch(() => {
        // keep defaults
      })
      .finally(() => {
        setModelsLoading(false);
      });
  }

  useEffect(() => {
    refreshHarnessesAndModels();
    fetchRemoteControlStatus()
      .then((list) => {
        setRemoteStatuses(list);
      })
      .catch(() => {
        // ignore
      });
  }, []);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    let mounted = true;
    const poll = () => {
      invoke<{ running: boolean }>("get_mobile_server_status")
        .then((st) => {
          if (mounted) setMobileServerRunning(Boolean(st?.running));
        })
        .catch(() => {});
    };
    poll();
    if (!rcOpen) {
      return () => {
        mounted = false;
      };
    }
    const timer = window.setInterval(() => {
      if (!document.hidden) poll();
    }, 2000);
    return () => {
      mounted = false;
      window.clearInterval(timer);
    };
  }, [rcOpen]);

  useEffect(() => {
    if (!rcOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (rcRef.current && !rcRef.current.contains(e.target as Node)) {
        setRcOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setRcOpen(false);
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [rcOpen]);

  const abortControllers = useRef<Map<string, AbortController>>(new Map());
  const { flushPendingDeltas, queueStreamingDelta } = useStreamingDeltas(setTabs);

  const activeTab = useMemo(() => {
    const found = tabs.find((t) => t.id === activeTabId);
    return found ?? tabs[0] ?? null;
  }, [tabs, activeTabId]);

  const projectsById = useMemo(() => {
    const map: Record<string, Project> = {};
    for (const p of projects) map[p.id] = p;
    return map;
  }, [projects]);

  const projectsByIdRef = useRef(projectsById);
  projectsByIdRef.current = projectsById;
  const availabilityRef = useRef(availability);
  availabilityRef.current = availability;
  const modelsByHarnessRef = useRef(modelsByHarness);
  modelsByHarnessRef.current = modelsByHarness;
  activeTabIdRef.current = activeTab?.id ?? activeTabId;

  useEffect(() => {
    if (activeTab && activeTab.id !== activeTabId) {
      setActiveTabId(activeTab.id);
    }
  }, [activeTab, activeTabId]);

  useEffect(() => {
    saveProjects(projects);
  }, [projects]);

  useEffect(() => {
    saveTabs(tabs);
  }, [tabs]);

  useEffect(() => {
    saveClosedTabs(closedTabs);
  }, [closedTabs]);

  useEffect(() => {
    saveActiveTabId(activeTab?.id ?? null);
  }, [activeTab?.id]);

  useEffect(() => {
    saveLastSelection(lastSelection);
  }, [lastSelection]);

  useEffect(() => {
    saveLastApprovalMode(lastApprovalMode);
  }, [lastApprovalMode]);

  const { anyRemoteRunning } = useRemoteSync({
    hydrated,
    mobileServerRunning,
    projects,
    tabs,
    activeTabId: activeTab?.id ?? null,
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
  });

  const updateTab = useCallback(
    (tabId: string, updater: (t: TabSession) => TabSession) => {
      setTabs((prev) => prev.map((t) => (t.id === tabId ? updater(t) : t)));
    },
    []
  );

  function handleNewTab() {
    const tab = createNewTab({
      index: tabs.length,
      harness: lastSelection?.harness,
      model: lastSelection?.model,
      approvalMode: lastApprovalMode ?? undefined,
    });
    setTabs((prev) => [...prev, tab]);
    setActiveTabId(tab.id);
  }

  function closeTabsByIds(idsToClose: string[]) {
    if (idsToClose.length === 0) return;
    const closeSet = new Set(idsToClose);
    const closedNow: ClosedTabRecord[] = tabsRef.current
      .filter((t) => closeSet.has(t.id) && (t.messages.length > 0 || Boolean(t.cliSessionId)))
      .map((t) => ({
        tab: {
          ...t,
          status: t.status === "running" || t.status === "compacting" ? "idle" : t.status,
          messages: t.messages.map((m) => ({ ...m, isStreaming: false })),
        },
        closedAt: Date.now(),
        projectName: t.projectId ? projectsById[t.projectId]?.name : undefined,
      }));
    if (closedNow.length > 0) {
      setClosedTabs((prev) => [...closedNow, ...prev].slice(0, 20));
    }
    for (const id of idsToClose) {
      abortControllers.current.get(id)?.abort();
      abortControllers.current.delete(id);
      void cancelCliRun(id);
      void closeCliTab(id);
      void closeCliTab(discussorTabId(id));
    }
    setTabs((prev) => {
      const firstClosedIdx = prev.findIndex((t) => closeSet.has(t.id));
      const next = prev.filter((t) => !closeSet.has(t.id));
      if (next.length === 0) {
        const fresh = createNewTab({
          index: 0,
          harness: lastSelection?.harness,
          model: lastSelection?.model,
          approvalMode: lastApprovalMode ?? undefined,
        });
        setActiveTabId(fresh.id);
        return [fresh];
      }
      setActiveTabId((cur) => {
        if (!closeSet.has(cur)) return cur;
        const fallbackIdx = Math.max(
          0,
          Math.min(firstClosedIdx - 1, next.length - 1)
        );
        return next[fallbackIdx].id;
      });
      return next;
    });
  }

  function handleReopenClosedTab(record: ClosedTabRecord) {
    setClosedTabs((prev) => prev.filter((r) => r.tab.id !== record.tab.id));
    setTabs((prev) => {
      const existing = prev.find((t) => t.id === record.tab.id);
      if (existing) {
        setActiveTabId(existing.id);
        return prev;
      }
      setActiveTabId(record.tab.id);
      return [...prev, { ...record.tab, status: "idle" }];
    });
  }

  function handleRemoveClosedTab(tabId: string) {
    setClosedTabs((prev) => prev.filter((r) => r.tab.id !== tabId));
  }

  function handleClearClosedTabs() {
    setClosedTabs([]);
  }

  function handleOpenPastConversation(item: PastConversation) {
    // Focus an existing tab if this CLI session is already open.
    const existing = tabsRef.current.find(
      (t) => t.harness === item.harness && t.cliSessionId === item.id
    );
    if (existing) {
      setActiveTabId(existing.id);
      return;
    }

    const normalizedItemPath = item.projectPath?.trim().toLowerCase() ?? "";
    let targetProject: Project | null =
      (normalizedItemPath
        ? projects.find((p) => p.path.trim().toLowerCase() === normalizedItemPath)
        : null) ?? null;
    if (!normalizedItemPath) {
      window.alert("Cannot resume a session without its project folder.");
      return;
    }

    if (!targetProject && item.projectPath) {
      const folderName =
        item.projectPath.split(/[\\/]/).filter(Boolean).pop() ?? item.projectPath;
      const created: Project = {
        id: `proj-${makeId().slice(0, 8)}`,
        name: folderName,
        path: item.projectPath,
        icon: item.harness === "agy" ? "spark" : "terminal",
        lastUsedAt: Date.now(),
      };
      setProjects((prev) => [created, ...prev]);
      targetProject = created;
    }

    const harness: HarnessKind =
      item.harness === "claude" || item.harness === "agy" ? item.harness : "agy";
    const model =
      lastSelection?.harness === harness && lastSelection.model
        ? lastSelection.model
        : modelsByHarness[harness]?.[0]?.id ?? HARNESS_META[harness].models[0] ?? "";

    const newTab = createNewTab({
      project: targetProject ?? undefined,
      harness,
      model,
      approvalMode: lastApprovalMode ?? undefined,
      title: item.title || `${harness} session`,
      index: tabsRef.current.length,
    });
    const hydratedTab: TabSession = {
      ...newTab,
      titleLocked: true,
      cliSessionId: item.id,
      messages: [
        {
          id: makeId(),
          role: "system",
          content:
            harness === "claude"
              ? "Resumed Claude Code session. Loading transcript..."
              : `Resumed Antigravity conversation (\`${item.id.slice(0, 8)}\`). Send a message to continue.`,
          createdAt: Date.now(),
        },
      ],
    };

    setTabs((prev) => [...prev, hydratedTab]);
    setActiveTabId(hydratedTab.id);

    if (harness === "claude") {
      void loadClaudeTranscript(item.id, targetProject?.path ?? item.projectPath).then(
        (msgs) => {
          updateTab(hydratedTab.id, (t) => {
            if (msgs.length === 0) {
              return {
                ...t,
                messages: [
                  {
                    id: makeId(),
                    role: "system",
                    content: `Resumed Claude Code session (\`${item.id.slice(0, 8)}\`). Send a message to continue.`,
                    createdAt: Date.now(),
                  },
                ],
              };
            }
            return {
              ...t,
              messages: msgs.map((m) => ({
                id: makeId(),
                role: m.role,
                content: m.content,
                createdAt: m.createdAt || Date.now(),
              })),
            };
          });
        }
      );
    }
  }

  function handleReorderTabs(fromTabId: string, toTabId: string, insertAfter: boolean) {
    if (fromTabId === toTabId) return;
    setTabs((prev) => {
      const fromIdx = prev.findIndex((t) => t.id === fromTabId);
      const toIdx = prev.findIndex((t) => t.id === toTabId);
      if (fromIdx < 0 || toIdx < 0) return prev;
      const movingDown = fromIdx < toIdx && insertAfter;
      const movingUp = fromIdx > toIdx && !insertAfter;
      if (!movingDown && !movingUp) return prev;
      const next = prev.slice();
      const [item] = next.splice(fromIdx, 1);
      next.splice(toIdx, 0, item);
      return next;
    });
  }

  function handleCloseTab(tabId: string) {
    closeTabsByIds([tabId]);
  }

  function handleCloseOtherTabs(tabId: string) {
    closeTabsByIds(tabs.filter((t) => t.id !== tabId).map((t) => t.id));
  }

  function handleCloseTabsToLeft(tabId: string) {
    const idx = tabs.findIndex((t) => t.id === tabId);
    if (idx <= 0) return;
    closeTabsByIds(tabs.slice(0, idx).map((t) => t.id));
  }

  function handleCloseTabsToRight(tabId: string) {
    const idx = tabs.findIndex((t) => t.id === tabId);
    if (idx < 0 || idx >= tabs.length - 1) return;
    closeTabsByIds(tabs.slice(idx + 1).map((t) => t.id));
  }

  const handleOpenFileFromChat = useCallback((target: FilePreviewTarget) => {
    if (isImageFilePath(target.path)) {
      setImagePopupTarget(target);
      return;
    }
    setPreviewTarget(target);
  }, []);

  const handleClosePreview = useCallback(() => {
    setPreviewTarget(null);
  }, []);

  const handleTabContextMenu = useCallback(
    (tabId: string, x: number, y: number) => {
      setTabContextMenu({ tabId, x, y });
    },
    []
  );

  const handleCloseImagePopup = useCallback(() => {
    setImagePopupTarget(null);
  }, []);

  const handleOpenImageInPreview = useCallback((target: FilePreviewTarget) => {
    setPreviewTarget(target);
  }, []);

  const handlePathChanged = useCallback(
    (oldPath: string, newPath: string | null) => {
      setPreviewTarget((prev) => {
        if (!prev) return prev;
        const norm = (p: string) => p.replace(/\\/g, "/").toLowerCase();
        const cur = norm(prev.path);
        const oldN = norm(oldPath);
        if (cur === oldN) {
          return newPath ? { ...prev, path: newPath } : null;
        }
        if (cur.startsWith(`${oldN}/`)) {
          if (!newPath) return null;
          const suffix = prev.path.slice(oldPath.length);
          return { ...prev, path: `${newPath}${suffix}` };
        }
        return prev;
      });
    },
    []
  );

  function startResize(panel: "left" | "right" | "preview", e: React.PointerEvent) {
    if (e.button !== 0) return;
    e.preventDefault();
    const startX = e.clientX;
    const initialWidth =
      panel === "left"
        ? leftSidebarWidth
        : panel === "right"
          ? rightSidebarWidth
          : previewWidth;
    let latestWidth = initialWidth;

    setResizingPanel(panel);
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";

    let resizeRaf: number | null = null;
    const onMove = (ev: PointerEvent) => {
      const dx = ev.clientX - startX;
      if (panel === "left") {
        latestWidth = clampNumber(initialWidth + dx, 160, 520);
      } else if (panel === "preview") {
        latestWidth = clampNumber(initialWidth + dx, 260, 880);
      } else {
        latestWidth = clampNumber(initialWidth - dx, 200, 520);
      }
      if (resizeRaf !== null) return;
      resizeRaf = window.requestAnimationFrame(() => {
        resizeRaf = null;
        if (panel === "left") {
          setLeftSidebarWidth(latestWidth);
        } else if (panel === "preview") {
          setPreviewWidth(latestWidth);
        } else {
          setRightSidebarWidth(latestWidth);
        }
      });
    };

    const onUp = () => {
      if (resizeRaf !== null) {
        window.cancelAnimationFrame(resizeRaf);
        resizeRaf = null;
      }
      if (panel === "left") {
        setLeftSidebarWidth(latestWidth);
      } else if (panel === "preview") {
        setPreviewWidth(latestWidth);
      } else {
        setRightSidebarWidth(latestWidth);
      }
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      setResizingPanel(null);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      try {
        const key =
          panel === "left"
            ? "zenith.leftSidebarWidth"
            : panel === "right"
              ? "zenith.rightSidebarWidth"
              : "zenith.previewWidth";
        window.localStorage.setItem(key, String(Math.round(latestWidth)));
      } catch {
        // ignore
      }
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  }

  function handleAddProject(project: Project) {
    setProjects((prev) => [
      project,
      ...prev.filter((p) => p.path.toLowerCase() !== project.path.toLowerCase()),
    ]);
  }

  async function handleImportLocalProjects(): Promise<number> {
    if (importingProjects) return 0;
    setImportingProjects(true);
    try {
      const found = await discoverLocalProjects();
      if (found.length === 0) return 0;
      let added = 0;
      setProjects((prev) => {
        const byPath = new Map<string, Project>();
        for (const p of prev) {
          byPath.set(p.path.toLowerCase(), p);
        }
        const palette = ["#2dd4bf", "#38bdf8", "#818cf8", "#fbbf24", "#34d399", "#c084fc"];
        found.forEach((item, idx) => {
          const key = item.path.toLowerCase();
          const existing = byPath.get(key);
          if (existing) {
            if (item.lastUsedAt > existing.lastUsedAt) {
              byPath.set(key, { ...existing, lastUsedAt: item.lastUsedAt });
            }
          } else {
            added += 1;
            byPath.set(key, {
              id: `proj-${makeId().slice(0, 8)}`,
              name: item.name,
              path: item.path,
              icon: item.source.includes("gemini") ? "spark" : "terminal",
              color: palette[idx % palette.length],
              lastUsedAt: item.lastUsedAt || 0,
            });
          }
        });
        return Array.from(byPath.values()).sort((a, b) => b.lastUsedAt - a.lastUsedAt);
      });
      return added;
    } finally {
      setImportingProjects(false);
    }
  }

  useEffect(() => {
    if (!hydrated) return;
    // Gently discover local CLI projects on first hydration if list is tiny.
    if (projects.length <= 1) {
      void handleImportLocalProjects();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hydrated]);

  function handleRemoveProject(projectId: string) {
    const bound = tabsRef.current.filter(t => t.projectId === projectId);
    if (bound.length) closeTabsByIds(bound.map(t => t.id));
    setProjects((prev) => prev.filter((p) => p.id !== projectId));
  }

  function handleSelectProject(tabId: string, project: Project) {
    const updatedProj: Project = { ...project, lastUsedAt: Date.now() };
    setProjects((prev) =>
      prev.map((p) => (p.id === project.id ? updatedProj : p))
    );
    updateTab(tabId, (t) => {
      const switched = t.projectId !== project.id;
      const reset = switched && Boolean(t.messages.length || t.cliSessionId || t.discussor?.cliSessionId);
      const projHarness =
        project.defaultHarness &&
        !(isTauriRuntime() && project.defaultHarness === "mock")
          ? project.defaultHarness
          : undefined;
      const nextHarness = projHarness ?? t.harness;
      const nextModel =
        projHarness && project.defaultModel ? project.defaultModel :
          nextHarness !== t.harness ? modelsByHarness[nextHarness][0]?.id ?? "" : t.model;
      return {
        ...t,
        ...(reset ? { messages: [], titleLocked: false, queuedPrompts: [], draft: "", draftAttachments: [] } : {}),
        projectId: project.id,
        title: reset || t.messages.length === 0 ? project.name : t.title,
        discussor: switched && t.discussor
          ? { ...t.discussor, cliSessionId: undefined, usage: undefined } : t.discussor,
        harness: nextHarness,
        model: nextModel,
        cliSessionId: switched || nextHarness !== t.harness ? undefined : t.cliSessionId,
        effort: nextHarness === t.harness && nextModel === t.model ? t.effort : undefined,
        allowedTools: nextHarness === t.harness ? t.allowedTools : "",
        usage: switched
          ? { ...DEFAULT_USAGE, contextLimit: HARNESS_CONTEXT_LIMITS[nextHarness] }
          : t.usage,
        decoration: {
          ...t.decoration,
          icon: project.icon ?? t.decoration.icon,
          color: project.color ?? t.decoration.color,
        },
        updatedAt: Date.now(),
      };
    });
  }

  function handleRebindProject(tabId: string) {
    const tab = tabsRef.current.find(t => t.id === tabId);
    if (!tab) return;
    // A new tab ID also isolates warm ACP processes and delayed events.
    if (tab.messages.length || tab.cliSessionId || tab.discussor?.cliSessionId ||
        tab.draft || tab.draftAttachments?.length || tab.queuedPrompts?.length || tab.status !== "idle") {
      handleNewTab();
      return;
    }
    updateTab(tabId, (t) => ({ ...t, projectId: null }));
  }

  function handleUpdateDecoration(tabId: string, decoration: AgentDecoration) {
    updateTab(tabId, (t) => ({ ...t, decoration, updatedAt: Date.now() }));
  }

  function handleChangeHarness(tabId: string, harness: HarnessKind, model: string) {
    if (!(isTauriRuntime() && harness === "mock")) {
      const nextSel: LastModelSelection = { harness, model };
      setLastSelection(nextSel);
      saveLastSelection(nextSel);
    }
    const current = tabsRef.current.find(t => t.id === tabId);
    if (current && current.harness !== harness) void closeCliTab(tabId);
    updateTab(tabId, (t) => ({
      ...t,
      harness,
      model,
      effort: t.model === model && t.harness === harness ? t.effort : undefined,
      cliSessionId: t.harness === harness ? t.cliSessionId : undefined,
      allowedTools: t.harness === harness ? t.allowedTools : "",
      usage: { ...(t.harness === harness ? t.usage : DEFAULT_USAGE), contextLimit: HARNESS_CONTEXT_LIMITS[harness] },
      updatedAt: Date.now(),
    }));
  }

  function handleToggleDelegated(tabId: string) {
    const deepSeek = availability.dsh?.available
      ? modelsByHarness.dsh.find(m => m.id.includes("deepseek-v4-1-flash-1214"))?.id
      : undefined;
    updateTab(tabId, (t) => ({
      ...t,
      delegated: !t.delegated,
      discussor: preferredDiscussor(t, deepSeek),
      updatedAt: Date.now(),
    }));
  }

  function handleChangeDiscussor(tab: TabSession, harness: HarnessKind, model: string, effort?: string) {
    const same = tab.discussor?.harness === harness;
    if (!same) void closeCliTab(discussorTabId(tab.id));
    const config = { harness, model, effort };
    saveDiscussor(config);
    updateTab(tab.id, t => ({
      ...t,
      discussor: { ...(same ? t.discussor : {}), ...config },
      updatedAt: Date.now(),
    }));
  }

  function handleChangeEffort(tabId: string, effort: string) {
    updateTab(tabId, (t) => ({ ...t, effort, updatedAt: Date.now() }));
  }

  function handleChangeApprovalMode(tabId: string, approvalMode: ApprovalMode) {
    setLastApprovalMode(approvalMode);
    saveLastApprovalMode(approvalMode);
    updateTab(tabId, (t) => ({ ...t, approvalMode, updatedAt: Date.now() }));
  }

  function handleChangeAllowedTools(tabId: string, allowedTools: string) {
    updateTab(tabId, (t) => ({ ...t, allowedTools, updatedAt: Date.now() }));
  }

  async function handleToggleRemoteControl(harness: HarnessKind) {
    const current = remoteStatuses.find((r) => r.harness === harness);
    if (current?.running) {
      await stopRemoteControl(harness);
      const next = await fetchRemoteControlStatus();
      setRemoteStatuses(next);
      return;
    }
    try {
      const activeProj =
        activeTab && activeTab.projectId
          ? projectsById[activeTab.projectId]?.path ?? null
          : null;
      const started = await startRemoteControl(harness, activeProj);
      setRemoteStatuses((prev) => [
        ...prev.filter((r) => r.harness !== harness),
        started,
      ]);
    } catch (err) {
      setRemoteStatuses((prev) => [
        ...prev.filter((r) => r.harness !== harness),
        {
          harness,
          running: false,
          pid: null,
          lastLine: null,
          error: err instanceof Error ? err.message : String(err),
        },
      ]);
    }
  }

  const handleRespondPermission = useCallback(
    (
      tabId: string,
      messageId: string,
      requestId: string,
      decision: "allow" | "always_allow" | "deny"
    ) => {
      const tab = tabsRef.current.find((t) => t.id === tabId);
      if (!tab) return;
      const msg = tab.messages.find((m) => m.id === messageId);
      const req = msg?.permissionRequests?.find((r) => r.requestId === requestId);
      if (!req) return;

      updateTab(tabId, (t) => {
        let nextAllowedTools = t.allowedTools;
        if (decision === "always_allow") {
          const parts = t.allowedTools
            .split(/[,\n]/)
            .map((s) => s.trim())
            .filter(Boolean);
          if (!parts.includes(req.toolName)) {
            parts.push(req.toolName);
            nextAllowedTools = parts.join(", ");
          }
        }
        return {
          ...t,
          allowedTools: nextAllowedTools,
          messages: t.messages.map((m) =>
            m.id === messageId
              ? {
                  ...m,
                  permissionRequests: (m.permissionRequests ?? []).map((pr) =>
                    pr.requestId === requestId
                      ? {
                          ...pr,
                          status:
                            decision === "deny"
                              ? "denied"
                              : decision === "always_allow"
                                ? "always_allowed"
                                : "allowed",
                        }
                      : pr
                  ),
                }
              : m
          ),
        };
      });

      void respondPermission({
        tabId,
        harness: tab.harness,
        requestId,
        decision,
        input: req.input,
        toolName: req.toolName,
      }).catch(() => {
        // ignore if process already ended
      });
    },
    [updateTab]
  );

  const handleRespondPermissionForActive = useCallback(
    (
      messageId: string,
      requestId: string,
      decision: "allow" | "always_allow" | "deny"
    ) => {
      const id = activeTabIdRef.current;
      if (id) handleRespondPermission(id, messageId, requestId, decision);
    },
    [handleRespondPermission]
  );

  function handleStop(tabId: string) {
    flushPendingDeltas();
    const controller = abortControllers.current.get(tabId);
    if (controller) {
      controller.abort();
      abortControllers.current.delete(tabId);
    }
    void cancelCliRun(tabId);
    updateTab(tabId, (t) => ({
      ...t,
      delegationStage: undefined,
      status: "idle",
      messages: t.messages.map((m) =>
        m.isStreaming
          ? {
              ...m,
              isStreaming: false,
              toolCalls: m.toolCalls?.map((tc) =>
                tc.status === "running"
                  ? { ...tc, status: "done", output: tc.output ?? "(cancelled)" }
                  : tc
              ),
            }
          : m
      ),
    }));
  }

  async function handleCompact(tabId: string) {
    const tab = tabs.find((t) => t.id === tabId);
    if (!tab || !tab.projectId) return;
    const project = projectsById[tab.projectId];
    if (!project) return;
    if (tab.status === "running" || tab.status === "compacting") return;

    const controller = new AbortController();
    abortControllers.current.set(tabId, controller);
    updateTab(tabId, (t) => ({ ...t, status: "compacting" }));
    setProjects((prev) =>
      prev.map((p) => (p.id === project.id ? { ...p, lastUsedAt: Date.now() } : p))
    );

    const sysId = makeId();
    let streamedCompact = "";
    const handleCompactEvent = (event: NormalizedEvent) => {
      if (event.type === "init") {
        updateTab(tabId, (t) => ({ ...t, cliSessionId: event.sessionId }));
      } else if (event.type === "message_delta") {
        streamedCompact += event.text;
      } else if (event.type === "message_done") {
        streamedCompact = event.text;
        updateTab(tabId, (t) => ({
          ...t,
          messages: [
            ...t.messages.filter((m) => m.id !== sysId),
            {
              id: sysId,
              role: "system",
              content: event.text,
              createdAt: Date.now(),
            },
          ],
        }));
      } else if (event.type === "usage") {
        updateTab(tabId, (t) => ({
          ...t,
          usage: { ...t.usage, ...event.stats },
        }));
      } else if (event.type === "error") {
        updateTab(tabId, (t) => ({
          ...t,
          status: "error",
          messages: [
            ...t.messages,
            {
              id: sysId,
              role: "system",
              content: `Compact failed: ${event.message}`,
              createdAt: Date.now(),
            },
          ],
        }));
      } else if (event.type === "done" && streamedCompact.trim()) {
        updateTab(tabId, (t) => {
          if (t.messages.some((m) => m.id === sysId)) return t;
          return {
            ...t,
            messages: [
              ...t.messages,
              {
                id: sysId,
                role: "system",
                content: streamedCompact.trim(),
                createdAt: Date.now(),
              },
            ],
          };
        });
      }
    };

    try {
      if (tab.harness !== "mock") {
        await runCliCompact({
          tabId,
          project,
          harness: tab.harness,
          model: tab.model,
          sessionId: tab.cliSessionId,
          signal: controller.signal,
          onEvent: handleCompactEvent,
        });
      } else {
        await mockAdapter.compact({
          tabId,
          project,
          harness: tab.harness,
          model: tab.model,
          currentUsage: tab.usage,
          signal: controller.signal,
          onEvent: handleCompactEvent,
        });
      }
    } catch (err) {
      if (!(err instanceof DOMException && err.name === "AbortError")) {
        updateTab(tabId, (t) => ({
          ...t,
          status: "error",
          messages: [
            ...t.messages,
            {
              id: sysId,
              role: "system",
              content: `Compact failed: ${err instanceof Error ? err.message : String(err)}`,
              createdAt: Date.now(),
            },
          ],
        }));
      }
    } finally {
      if (abortControllers.current.get(tabId) === controller) {
        abortControllers.current.delete(tabId);
      }
      updateTab(tabId, (t) => ({
        ...t,
        status: t.status === "compacting" ? "idle" : t.status,
      }));
    }
  }

  function handleQueuePrompt(
    tabId: string,
    prompt: string,
    attachments?: DraftAttachment[],
    mode?: DelegationMode
  ) {
    const trimmed = prompt.trim();
    const cleanAttachments = attachments ?? [];
    if (!trimmed && cleanAttachments.length === 0) return;
    updateTab(tabId, (t) => ({
      ...t,
      draft: "",
      draftAttachments: [],
      queuedPrompts: [
        ...(t.queuedPrompts ?? []),
        {
          id: makeId(),
          text: trimmed,
          mode,
          attachments: cleanAttachments.length > 0 ? cleanAttachments : undefined,
          createdAt: Date.now(),
        },
      ],
      updatedAt: Date.now(),
    }));
  }

  function handleRemoveQueuedPrompt(tabId: string, queueId: string) {
    updateTab(tabId, (t) => ({
      ...t,
      queuedPrompts: (t.queuedPrompts ?? []).filter((q) => q.id !== queueId),
      updatedAt: Date.now(),
    }));
  }

  function handleSendQueuedNow(tabId: string, queueId: string) {
    const tab = tabsRef.current.find((t) => t.id === tabId);
    const item = tab?.queuedPrompts?.find((q) => q.id === queueId);
    if (!tab || !item || tab.status === "compacting") return;
    if (!tab.delegated && item.mode && item.mode !== "direct") {
      window.alert("Enable Delegated Mode to send this queued message.");
      return;
    }
    updateTab(tabId, (t) => ({
      ...t,
      queuedPrompts: (t.queuedPrompts ?? []).filter((q) => q.id !== queueId),
      updatedAt: Date.now(),
    }));
    void handleSendRef.current(tabId, item.text, item.attachments, {
      steer: tab.status === "running",
      mode: item.mode,
    });
  }

  function handleHandoffTab(sourceTabId: string) {
    const source = tabsRef.current.find((t) => t.id === sourceTabId);
    if (!source || !source.projectId) return;
    const project = projectsById[source.projectId];
    if (!project) return;
    const alt = pickAlternateHarness(source.harness, availability, modelsByHarness);
    const prompt = buildHandoffPrompt(source, project);
    const baseTitle = source.title.replace(/^Handoff:\s*/i, "");
    const title = `Handoff: ${baseTitle}`.slice(0, 38);
    const newTab = createNewTab({
      index: tabsRef.current.length,
      project,
      harness: alt.harness,
      model: alt.model,
      approvalMode: source.approvalMode,
      title,
    });
    newTab.titleLocked = true;
    newTab.draft = prompt;
    setTabs((prev) => [...prev, newTab]);
    setActiveTabId(newTab.id);
  }

  const handleAskPeerReview = useCallback(async (sourceTabId: string) => {
    const source = tabsRef.current.find((t) => t.id === sourceTabId);
    if (!source || !source.projectId) return;
    const project = projectsByIdRef.current[source.projectId];
    if (!project) return;
    const alt = pickAlternateHarness(
      source.harness,
      availabilityRef.current,
      modelsByHarnessRef.current
    );
    const diffSummary = await fetchGitDiffSummary(project.path, 6000);
    const prompt = buildReviewPrompt(source, project, diffSummary);
    const baseTitle = source.title.replace(/^Review:\s*/i, "");
    const title = `Review: ${baseTitle}`.slice(0, 38);
    const newTab = createNewTab({
      index: tabsRef.current.length,
      project,
      harness: alt.harness,
      model: alt.model,
      approvalMode: "plan",
      title,
    });
    newTab.titleLocked = true;
    newTab.draft = prompt;
    setTabs((prev) => [...prev, newTab]);
    setActiveTabId(newTab.id);
  }, []);

  const handleAskPeerReviewVoid = useCallback(
    (sourceTabId: string) => {
      void handleAskPeerReview(sourceTabId);
    },
    [handleAskPeerReview]
  );

  async function handleSend(
    tabId: string,
    prompt: string,
    attachments?: DraftAttachment[],
    opts?: { steer?: boolean; mode?: DelegationMode }
  ) {
    const tab = tabsRef.current.find((t) => t.id === tabId);
    if (!tab || !tab.projectId) return;
    if (abortControllers.current.has(tabId) && !opts?.steer) return;
    if (tab.status === "compacting") return;
    if (tab.status === "running" && !opts?.steer) return;
    const project = projectsById[tab.projectId];
    if (!project) return;
    requestNotificationPermissionIfNeeded();

    const cleanAttachments = attachments ?? [];
    const attachmentLines = cleanAttachments.map((att) => {
      const label = att.mimeType.startsWith("image/")
        ? "Attached image"
        : "Attached file";
      return `[${label}: ${att.path}]`;
    });
    const fullPrompt = [prompt.trim(), ...attachmentLines]
      .filter(Boolean)
      .join("\n\n");
    if (!fullPrompt) return;

    if (prompt.trim().toLowerCase() === "/compact" && cleanAttachments.length === 0 &&
        !opts?.steer && opts?.mode !== "discuss" && opts?.mode !== "investigate") {
      updateTab(tabId, (t) => ({ ...t, draft: "", draftAttachments: [] }));
      await handleCompact(tabId);
      return;
    }

    if (opts?.steer && tab.status === "running") {
      const existing = abortControllers.current.get(tabId);
      if (existing) {
        existing.abort();
        abortControllers.current.delete(tabId);
      }
      await cancelCliRun(tabId);
    }

    const now = Date.now();
    setProjects((prev) =>
      prev.map((p) => (p.id === project.id ? { ...p, lastUsedAt: now } : p))
    );

    const userMsgId = makeId();
    const mode = opts?.mode ?? "auto";
    const useDiscussor = tab.delegated && mode !== "direct";
    const readOnly = tab.approvalMode === "plan" || (tab.harness === "codex" && tab.approvalMode === "ask");
    const discussionId = makeId();
    const executorId = makeId();
    let assistantMsgId = useDiscussor ? discussionId : executorId;
    const images = cleanAttachments.filter(a => a.mimeType.startsWith("image/")).map(a => a.path);
    let investigate = mode === "investigate";
    const controller = new AbortController();
    abortControllers.current.set(tabId, controller);
    let turnHadError = false;

    const isFirstMessage = tab.messages.length === 0;
    const titleSeed = prompt.trim() || cleanAttachments[0]?.name || "Attachment";
    const shortTitle =
      isFirstMessage
        ? titleSeed.length > 26
          ? `${titleSeed.slice(0, 26)}…`
          : titleSeed
        : tab.title;

    updateTab(tabId, (t) => ({
      ...t,
      title: tab.titleLocked ? tab.title : shortTitle,
      delegationStage: tab.delegated ? (useDiscussor ? "discussor" : "executor") : undefined,
      draft: "",
      draftAttachments: [],
      status: "running",
      updatedAt: Date.now(),
      messages: [
        ...t.messages.map((m) =>
          opts?.steer && m.isStreaming
            ? {
                ...m,
                isStreaming: false,
                toolCalls: m.toolCalls?.map((tc) =>
                  tc.status === "running"
                    ? { ...tc, status: "done" as const, output: tc.output ?? "(steered)" }
                    : tc
                ),
              }
            : m
        ),
        {
          id: userMsgId,
          role: "user",
          content: fullPrompt,
          createdAt: Date.now(),
        },
        {
          id: useDiscussor ? discussionId : executorId,
          role: "assistant",
          agentRole: tab.delegated ? (useDiscussor ? "discussor" : "executor") : undefined,
          agentModel: useDiscussor ? tab.discussor?.model : tab.model,
          content: "",
          toolCalls: [],
          isStreaming: true,
          createdAt: Date.now(),
        },
      ],
    }));

    const onEvent = (event: NormalizedEvent) => {
      if (controller.signal.aborted) return;
      const messageId = assistantMsgId;
      switch (event.type) {
        case "init":
          updateTab(tabId, (t) => ({ ...t, cliSessionId: event.sessionId }));
          break;
        case "tool_use": {
          flushPendingDeltas();
          for (const touch of extractFileTouches(event.name, event.input, project.path)) {
            const collision = findPeerCollision(
              tabId,
              touch.relPath,
              touch.mode,
              tabsRef.current,
              project
            );
            if (collision) {
              const nowTs = Date.now();
              const cooldownKey = `${collision.id}:${touch.relPath.replace(/\\/g, "/").toLowerCase()}`;
              const prevAt = lastCollisionAlertRef.current.get(cooldownKey) ?? 0;
              if (nowTs - prevAt > 60_000) {
                lastCollisionAlertRef.current.set(cooldownKey, nowTs);
                setCollisionNotices((prev) => {
                  const existing = prev.find((n) => n.id === collision.id);
                  if (existing) {
                    const mergedPaths = existing.relPaths.some(
                      (p) =>
                        p.replace(/\\/g, "/").toLowerCase() ===
                        touch.relPath.replace(/\\/g, "/").toLowerCase()
                    )
                      ? existing.relPaths
                      : [...existing.relPaths, touch.relPath];
                    return [
                      ...prev.filter((n) => n.id !== collision.id),
                      {
                        ...existing,
                        relPaths: mergedPaths,
                        otherTabTitle: collision.otherTabTitle,
                        otherColor: collision.otherColor,
                        createdAt: nowTs,
                      },
                    ];
                  }
                  return [
                    ...prev.slice(-1),
                    { ...collision, createdAt: nowTs },
                  ];
                });
                const prevTimer = collisionTimersRef.current.get(collision.id);
                if (prevTimer !== undefined) {
                  window.clearTimeout(prevTimer);
                }
                const timerId = window.setTimeout(() => {
                  collisionTimersRef.current.delete(collision.id);
                  setCollisionNotices((prev) =>
                    prev.filter((n) => n.id !== collision.id)
                  );
                }, 9000);
                collisionTimersRef.current.set(collision.id, timerId);
              }
            }
          }
          updateTab(tabId, (t) => ({
            ...t,
            messages: t.messages.map((m) =>
              m.id === messageId
                ? appendMessageBlockRef(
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
                  )
                : m
            ),
          }));
          break;
        }
        case "tool_result":
          flushPendingDeltas();
          updateTab(tabId, (t) => ({
            ...t,
            messages: t.messages.map((m) =>
              m.id === messageId
                ? {
                    ...m,
                    toolCalls: (m.toolCalls ?? []).map((tc) =>
                      tc.id === event.id
                        ? {
                            ...tc,
                            output: event.output,
                            status: event.isError ? "error" : "done",
                            isError: event.isError,
                          }
                        : tc
                    ),
                  }
                : m
            ),
          }));
          break;
        case "thinking_delta":
          queueStreamingDelta(tabId, messageId, "thinking", event.text);
          break;
        case "permission_request": {
          if (investigate || readOnly) {
            void respondPermission({ tabId, harness: tab.harness, requestId: event.requestId,
              decision: "deny", input: event.input }).catch(() => cancelCliRun(tabId));
            break;
          }
          flushPendingDeltas();
          updateTab(tabId, (t) => ({
            ...t,
            messages: t.messages.map((m) => {
              if (m.id !== messageId) return m;
              const existing = m.permissionRequests ?? [];
              if (existing.some((p) => p.requestId === event.requestId)) {
                return m;
              }
              return appendMessageBlockRef(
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
            }),
          }));
          const isActive = activeTabIdRef.current === tabId;
          if (isWindowAttentionNeeded(isActive)) {
            const tabTitle =
              tabsRef.current.find((t) => t.id === tabId)?.title ?? tab.title;
            notifyAgentEvent({
              title: `Permission needed: ${tabTitle}`,
              body: event.reason
                ? `${event.toolName} — ${event.reason}`
                : `${event.toolName} is waiting for your approval.`,
              kind: "permission",
              onClick: () => setActiveTabId(tabId),
            });
          }
          break;
        }
        case "message_delta":
          queueStreamingDelta(tabId, messageId, "text", event.text);
          break;
        case "message_done":
          flushPendingDeltas();
          updateTab(tabId, (t) => ({
            ...t,
            messages: t.messages.map((m) => {
              if (m.id !== messageId) return m;
              const hasTextBlock = Boolean(
                m.blocks?.some((b) => b.type === "text" && b.text.length > 0)
              );
              if (hasTextBlock || !event.text) {
                return {
                  ...m,
                  content: m.content || event.text,
                  isStreaming: false,
                  completedAt: m.completedAt ?? Date.now(),
                };
              }
              return {
                ...appendMessageDelta(m, "text", event.text),
                isStreaming: false,
                completedAt: m.completedAt ?? Date.now(),
              };
            }),
          }));
          break;
        case "usage":
          updateTab(tabId, (t) => ({
            ...t,
            usage: { ...t.usage, ...event.stats },
          }));
          break;
        case "error": {
          turnHadError = true;
          flushPendingDeltas();
          updateTab(tabId, (t) => ({
            ...t,
            status: "error",
            messages: t.messages.map((m) => {
              if (m.id !== messageId) return m;
              const next = m.blocks
                ? appendMessageDelta(m, "text", event.message)
                : {
                    ...m,
                    content: m.content
                      ? `${m.content}\n\n${event.message}`
                      : event.message,
                  };
              return {
                ...next,
                isError: true,
                isStreaming: false,
                completedAt: m.completedAt ?? Date.now(),
              };
            }),
          }));
          const isActiveErr = activeTabIdRef.current === tabId;
          if (isWindowAttentionNeeded(isActiveErr)) {
            const tabTitle =
              tabsRef.current.find((t) => t.id === tabId)?.title ?? tab.title;
            notifyAgentEvent({
              title: `Agent error: ${tabTitle}`,
              body: event.message,
              kind: "error",
              onClick: () => setActiveTabId(tabId),
            });
          }
          break;
        }
        case "done": {
          flushPendingDeltas();
          let nextQueued: QueuedPrompt | null = null;
          let hadError = turnHadError;
          let finishedTitle = tab.title;
          const prevTab = tabsRef.current.find((t) => t.id === tabId);
          if (prevTab) {
            finishedTitle = prevTab.title;
            hadError = hadError || prevTab.status === "error";
            if (!hadError && prevTab.queuedPrompts && prevTab.queuedPrompts.length > 0) {
              const queued = prevTab.queuedPrompts[0];
              if (prevTab.delegated || !queued.mode || queued.mode === "direct") nextQueued = queued;
            }
          }
          updateTab(tabId, (t) => ({
            ...t,
            status: t.status === "error" ? "error" : "idle",
            delegationStage: undefined,
            messages: t.messages.map((m) =>
              m.id === messageId
                ? { ...m, isStreaming: false, completedAt: m.completedAt ?? Date.now() }
                : m
            ),
          }));
          if (tab.harness === "agy") {
            refreshAgyQuota();
          } else if (tab.harness === "claude") {
            refreshClaudeQuota();
          } else if (tab.harness === "codex") {
            refreshCodexQuota();
          }
          if (nextQueued) {
            const queued = nextQueued;
            window.setTimeout(() => {
              const latest = tabsRef.current.find(t => t.id === tabId);
              if (!latest || latest.status !== "idle" || latest.queuedPrompts?.[0]?.id !== queued.id ||
                  latest.projectId !== tab.projectId || latest.harness !== tab.harness ||
                  latest.model !== tab.model || latest.delegated !== tab.delegated ||
                  latest.discussor?.model !== tab.discussor?.model || abortControllers.current.has(tabId)) return;
              updateTab(tabId, t => ({
                ...t, queuedPrompts: t.queuedPrompts?.filter(q => q.id !== queued.id),
              }));
              void handleSendRef.current(tabId, queued.text, queued.attachments, { mode: queued.mode });
            }, 60);
          } else if (!hadError && isWindowAttentionNeeded(activeTabIdRef.current === tabId)) {
            notifyAgentEvent({
              title: `Done: ${finishedTitle}`,
              body: `${HARNESS_META[tab.harness].shortLabel} finished responding in ${project.name}.`,
              kind: "done",
              onClick: () => setActiveTabId(tabId),
            });
          }
          break;
        }
      }
    };

    const peerHeader = buildPeerContextHeader(tab, tabsRef.current, project);
    let cliPrompt = fullPrompt;
    try {
      if (useDiscussor) {
        const discussor = tab.discussor;
        if (!discussor) throw new Error("Select a Discussor before sending.");
        let response = "";
        let failure = "";
        const roleId = discussorTabId(tabId);
        if (discussor.harness === "mock") {
          response = mockDiscussion(fullPrompt, mode);
        } else {
          await runCliStream({
            tabId: roleId,
            project,
            harness: discussor.harness,
            model: discussor.model,
            effort: modelEffort(modelsByHarnessRef.current[discussor.harness], discussor.model, discussor.effort),
            images,
            prompt: discussionPrompt(tab, fullPrompt, mode),
            sessionId: discussor.cliSessionId,
            approvalMode: "plan",
            signal: controller.signal,
            onEvent(event) {
              if (controller.signal.aborted) return;
              switch (event.type) {
                case "init":
                  updateTab(tabId, t => ({ ...t, discussor: { ...t.discussor!, cliSessionId: event.sessionId } }));
                  break;
                case "usage":
                  updateTab(tabId, t => ({
                    ...t,
                    discussor: {
                      ...t.discussor!,
                      usage: { ...DEFAULT_USAGE, contextLimit: HARNESS_CONTEXT_LIMITS[discussor.harness],
                        ...t.discussor?.usage, ...event.stats },
                    },
                  }));
                  break;
                case "message_delta": response += event.text; break;
                case "message_done": response = event.text || response; break;
                case "permission_request":
                  void respondPermission({ tabId: roleId, harness: discussor.harness,
                    requestId: event.requestId, decision: "deny", input: event.input })
                    .catch(() => cancelCliRun(roleId));
                  failure = "The Discussor requested additional permissions. No executor started.";
                  break;
                case "error": failure = event.message || "Discussor failed."; break;
              }
            },
          });
        }
        if (controller.signal.aborted) return;
        if (failure) throw new Error(failure);
        const decision: DelegationDecision = parseDecision(response, fullPrompt, mode);
        const handoff = decision.action === "execute" || decision.action === "investigate";
        updateTab(tabId, t => ({
          ...t,
          messages: t.messages.map(m => m.id === discussionId
            ? { ...m, content: decision.reply, delegation: decision, isStreaming: false, completedAt: Date.now() }
            : m),
        }));
        if (!handoff) {
          onEvent({ type: "done" });
          return;
        }
        investigate = decision.action === "investigate";
        cliPrompt = executionPrompt(decision, readOnly);
        assistantMsgId = executorId;
        updateTab(tabId, t => ({
          ...t,
          delegationStage: "executor",
          messages: [...t.messages, {
            id: executorId, role: "assistant", agentRole: "executor", agentModel: tab.model,
            content: "", toolCalls: [], isStreaming: true, createdAt: Date.now(),
          }],
        }));
      }
      if (controller.signal.aborted) return;
      // DSH pins permissions at session creation and starts a fresh session
      // on a mode change. Carry a bounded transcript across those transitions.
      if (tab.harness === "dsh" && tab.messages.length && (tab.delegated || readOnly)) {
        cliPrompt = "Recent chat (background only): " + JSON.stringify(recentDialogue(tab))
          + "\n\nCurrent request:\n" + cliPrompt;
      }
      if (peerHeader) cliPrompt = peerHeader + "\n\n" + cliPrompt;
      if (
        tab.harness === "agy" ||
        tab.harness === "claude" ||
        tab.harness === "dsh" ||
        tab.harness === "codex"
      ) {
        await runCliStream({
          tabId,
          project,
          harness: tab.harness,
          model: tab.model,
          effort: modelEffort(modelsByHarnessRef.current[tab.harness], tab.model, tab.effort),
          prompt: cliPrompt,
          images,
          sessionId: tab.cliSessionId,
          approvalMode: investigate || readOnly ? "plan" : tab.approvalMode,
          allowedTools: investigate || readOnly ? "" : tab.allowedTools,
          signal: controller.signal,
          onEvent,
        });
      } else {
        await mockAdapter.run({
          tabId,
          project,
          harness: tab.harness,
          model: tab.model,
          prompt: cliPrompt,
          currentUsage: tab.usage,
          signal: controller.signal,
          onEvent,
        });
      }
    } catch (err) {
      if (!(err instanceof DOMException && err.name === "AbortError")) {
        onEvent({
          type: "error",
          message: err instanceof Error ? err.message : String(err),
        });
        onEvent({ type: "done" });
      }
    } finally {
      if (abortControllers.current.get(tabId) === controller) {
        abortControllers.current.delete(tabId);
      }
    }
  }
  handleSendRef.current = handleSend;

  useEffect(() => {
    if (!isTauriRuntime()) return;
    const subscription = listen<{
      tabId: string; projectId: string; model: string; discussorModel: string;
      prompt: string; attachments: DraftAttachment[];
    }>("mobile-delegated-message", ({ payload }) => {
      const tab = tabsRef.current.find(t => t.id === payload.tabId);
      if (!tab?.delegated || tab.projectId !== payload.projectId ||
          tab.model !== payload.model || tab.discussor?.model !== payload.discussorModel ||
          typeof payload.prompt !== "string" || !Array.isArray(payload.attachments)) return;
      void handleSendRef.current(tab.id, payload.prompt, payload.attachments, { mode: "auto" });
    });
    return () => { void subscription.then(unlisten => unlisten()); };
  }, []);

  useEffect(() => {
    let mounted = true;
    const refreshUpdate = () => {
      if (document.hidden) return;
      checkLocalUpdate()
        .then((info) => {
          if (mounted) setUpdateInfo(info);
        })
        .catch(() => {});
    };
    const initial = window.setTimeout(refreshUpdate, 4000);
    const timer = window.setInterval(refreshUpdate, 300_000);
    return () => {
      mounted = false;
      window.clearTimeout(initial);
      window.clearInterval(timer);
    };
  }, []);

  async function handleRunUpdate() {
    if (updating) return;
    setUpdating(true);
    try {
      await runLocalUpdate();
    } catch (err) {
      setUpdating(false);
      window.alert(
        err instanceof Error ? err.message : `Update failed: ${String(err)}`
      );
    }
  }

  const updateAvailable = Boolean(
    updateInfo &&
      (updateInfo.hasNewerVersion ||
        updateInfo.hasNewerSources ||
        updateInfo.hasNewerInstaller)
  );

  const activeThemePalette = useMemo(
    () =>
      themeSettings.paletteId
        ? themeCatalog.palettes.find((p) => p.id === themeSettings.paletteId) ?? null
        : null,
    [themeCatalog.palettes, themeSettings.paletteId]
  );

  const activeCharacter = useMemo(
    () =>
      themeSettings.characterId
        ? themeCatalog.characters.find((c) => c.id === themeSettings.characterId) ?? null
        : null,
    [themeCatalog.characters, themeSettings.characterId]
  );

  const harnessIconSrcs = useMemo(() => {
    const map: Partial<Record<string, string>> = {};
    if (!isTauriRuntime()) return map;
    for (const icon of themeCatalog.icons) {
      const id = icon.id.toLowerCase();
      const src = convertFileSrc(icon.path);
      if (id === "agy" || id === "gemini") map.agy = src;
      else if (id === "claude") map.claude = src;
      else if (id === "dsh" || id === "deepseek") map.dsh = src;
      else if (id === "codex" || id === "gpt") map.codex = src;
    }
    return map;
  }, [themeCatalog.icons]);

  async function reloadThemes(folderOverride?: string) {
    const targetFolder = (folderOverride ?? themeSettings.folder).trim();
    if (!targetFolder) return;
    setThemeLoading(true);
    try {
      const catalog = await scanThemeFolder(targetFolder);
      setThemeCatalog(catalog);
    } catch {
      // keep existing catalog on transient read error
    } finally {
      setThemeLoading(false);
    }
  }

  useEffect(() => {
    saveThemeSettings(themeSettings);
  }, [themeSettings]);

  useEffect(() => {
    applyPaletteToDocument(activeThemePalette);
    if (isTauriRuntime()) {
      void invoke("sync_mobile_theme", { palette: activeThemePalette }).catch(() => {});
    }
  }, [activeThemePalette]);

  useEffect(() => {
    void reloadThemes(themeSettings.folder);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!themeOpen) return;
    const onDocClick = (e: MouseEvent) => {
      if (themeRef.current && !themeRef.current.contains(e.target as Node)) {
        setThemeOpen(false);
      }
    };
    window.addEventListener("mousedown", onDocClick);
    return () => window.removeEventListener("mousedown", onDocClick);
  }, [themeOpen]);

  const activeProject =
    activeTab && activeTab.projectId ? projectsById[activeTab.projectId] ?? null : null;

  useEffect(() => {
    setCopiedSessionId(false);
    if (copySessionTimerRef.current !== null) {
      window.clearTimeout(copySessionTimerRef.current);
      copySessionTimerRef.current = null;
    }
  }, [activeTab?.cliSessionId]);

  useEffect(() => {
    return () => {
      if (copySessionTimerRef.current !== null) {
        window.clearTimeout(copySessionTimerRef.current);
      }
    };
  }, []);

  function handleCopySessionId(id: string) {
    void navigator.clipboard
      ?.writeText(id)
      .then(() => {
        setCopiedSessionId(true);
        if (copySessionTimerRef.current !== null) {
          window.clearTimeout(copySessionTimerRef.current);
        }
        copySessionTimerRef.current = window.setTimeout(() => {
          setCopiedSessionId(false);
          copySessionTimerRef.current = null;
        }, 1500);
      })
      .catch(() => {});
  }

  const peerBadgesKey = activeProject
    ? [
        activeProject.id,
        activeTab?.id ?? "",
        ...tabs
          .filter((t) => t.projectId === activeProject.id && t.id !== activeTab?.id)
          .map(
            (t) =>
              `${t.id}|${t.title}|${t.decoration.color}|${t.status === "running" ? 1 : 0}|${t.messages
                .slice(-8)
                .map((m) => `${m.id}:${m.toolCalls?.length ?? 0}`)
                .join(",")}`
          ),
      ].join(";;")
    : "";
  const peerBadgesCacheRef = useRef<{
    key: string;
    value: ReturnType<typeof buildPeerBadgesForProject>;
  }>({ key: "", value: {} });
  const peerBadges = useMemo(() => {
    if (peerBadgesCacheRef.current.key === peerBadgesKey) {
      return peerBadgesCacheRef.current.value;
    }
    const next = buildPeerBadgesForProject(activeProject, tabs, activeTab?.id ?? null);
    peerBadgesCacheRef.current = { key: peerBadgesKey, value: next };
    return next;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [peerBadgesKey]);

  useEffect(() => {
    if (!previewTarget) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setPreviewTarget(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [previewTarget]);

  return (
    <div className="app-shell">
      <header className="app-header">
        <button
          type="button"
          className={`icon-btn ${leftSidebarOpen ? "active" : ""}`}
          title="Toggle file explorer"
          onClick={() => setLeftSidebarOpen((v) => !v)}
        >
          <UiIcons.Folder size={15} />
        </button>
        <div className="header-brand">
          <span className="brand-mark" aria-label="ZenithGUI">
            <svg width="16" height="16" viewBox="0 0 220 220" fill="none" aria-hidden="true">
              <defs>
                <mask id="zenith-z-cut">
                  <rect width="220" height="220" fill="white" />
                  <polygon points="117.5,14 136.5,14 102.5,206 83.5,206" fill="black" />
                </mask>
              </defs>
              <polygon
                points="38,44 182,44 182,68 78,152 182,152 182,176 38,176 38,152 142,68 38,68"
                fill="currentColor"
                mask="url(#zenith-z-cut)"
              />
            </svg>
          </span>
          <span
            className="brand-title-wrap"
            title={updateInfo?.summary ?? `ZenithGUI v${__APP_VERSION__}`}
          >
            <span className="brand-title">ZenithGUI</span>
            <span className="brand-version-hover" aria-hidden="true">
              v{updateInfo?.currentVersion ?? __APP_VERSION__}
            </span>
          </span>
        </div>

        <div className="header-active-info">
          {activeTab && (
            <>
              <DecoratedAgentBadge
                decoration={activeTab.decoration}
                size={20}
                active
                customIconSrc={harnessIconSrcs[activeTab.harness] ?? null}
              />
              <span className="header-active-title">{activeTab.title}</span>
              {activeProject && (
                <button
                  type="button"
                  className="cwd-chip"
                  onClick={() => handleRebindProject(activeTab.id)}
                  title={`${activeProject.path} (choose a project in a fresh chat)`}
                >
                  <UiIcons.Folder size={12} />
                  <span className="cwd-name">{activeProject.name}</span>
                  <span className="cwd-sep">/</span>
                  <span className="cwd-path">{activeProject.path}</span>
                </button>
              )}
            </>
          )}
        </div>

        <div className="header-summary">
          {activeTab && activeProject && (
            <>
              <GitActions
                projectPath={activeProject.path}
                sessionStatus={activeTab.status}
                harness={activeTab.harness}
                taskHint={activeTab.title}
              />
              <span
                className={`status-pill status-${activeTab.status}`}
                title={
                  activeTab.status === "running"
                    ? "Streaming"
                    : activeTab.status === "compacting"
                      ? "Compacting"
                      : activeTab.status === "error"
                        ? "Error"
                        : "Ready"
                }
              >
                <span className="status-dot" />
                <span className="status-text">
                  {activeTab.status === "running"
                    ? "Streaming"
                    : activeTab.status === "compacting"
                      ? "Compacting"
                      : activeTab.status === "error"
                        ? "Error"
                        : "Ready"}
                </span>
              </span>
              {activeTab.cliSessionId && (
                <button
                  type="button"
                  className={`session-id-chip ${copiedSessionId ? "is-copied" : ""}`}
                  title={`CLI Session ID: ${activeTab.cliSessionId} (click to copy)`}
                  onClick={() => handleCopySessionId(activeTab.cliSessionId!)}
                >
                  {copiedSessionId
                    ? "Copied"
                    : `${activeTab.cliSessionId.slice(0, 8)}…`}
                </button>
              )}
              <span className="header-divider" aria-hidden="true" />
            </>
          )}
          {updateAvailable && updateInfo && (
            <button
              type="button"
              className="summary-chip update-chip"
              disabled={updating}
              title={`${updateInfo.summary} Click to build & install.`}
              onClick={() => void handleRunUpdate()}
            >
              {updating ? "Updating..." : "Update"}
            </button>
          )}
          <div className="rc-header-wrap" ref={themeRef}>
            <button
              type="button"
              className={`icon-btn ${themeOpen ? "active" : ""}`}
              title="Appearance & Themes"
              aria-expanded={themeOpen}
              onClick={() => setThemeOpen((v) => !v)}
            >
              <UiIcons.Sparkle />
            </button>
            {themeOpen && (
              <ThemePopover
                settings={themeSettings}
                catalog={themeCatalog}
                loading={themeLoading}
                onChange={setThemeSettings}
                onReload={(folder) => void reloadThemes(folder)}
                onOpenFolder={() => {
                  void ensureThemeFolder(themeSettings.folder)
                    .then((f) => openThemeFolder(f))
                    .then(() => reloadThemes(themeSettings.folder));
                }}
                onClose={() => setThemeOpen(false)}
              />
            )}
          </div>
          <div className="rc-header-wrap" ref={rcRef}>
            <button
              type="button"
              className={`icon-btn rc-header-btn ${anyRemoteRunning ? "live" : ""} ${rcOpen ? "active" : ""}`}
              title="Phone Remote Control"
              aria-expanded={rcOpen}
              onClick={() => setRcOpen((v) => !v)}
            >
              <UiIcons.Smartphone />
              {anyRemoteRunning && <span className="rc-header-dot" />}
            </button>
            {rcOpen && (
              <div className="rc-popover" role="dialog" aria-label="Remote Control">
                <div className="rc-popover-title">Remote Control</div>
                <div className="rc-list">
                  {(["agy", "claude"] as HarnessKind[]).map((h) => {
                    const st = remoteStatuses.find((r) => r.harness === h);
                    const running = st?.running ?? false;
                    const avail = availability[h]?.available ?? false;
                    return (
                      <div key={h} className="rc-item">
                        <div className="rc-item-row">
                          <div className="rc-label">
                            <span className={`rc-dot ${running ? "live" : ""}`} />
                            <span>{HARNESS_META[h].shortLabel}</span>
                          </div>
                          <button
                            type="button"
                            className={`rc-toggle ${running ? "active" : ""}`}
                            disabled={!avail && !running}
                            title={
                              running
                                ? `Stop ${h} remote control`
                                : avail
                                  ? `Start ${h} remote control`
                                  : `${h} CLI not detected`
                            }
                            onClick={() => void handleToggleRemoteControl(h)}
                          >
                            {running ? "Stop" : "Start"}
                          </button>
                        </div>
                        {st?.lastLine && (
                          <div className="rc-note" title={st.lastLine}>
                            {st.lastLine}
                          </div>
                        )}
                        {st?.error && (
                          <div className="rc-error" title={st.error}>
                            {st.error}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
                <MobileRemotePanel />
              </div>
            )}
          </div>
          <button
            type="button"
            className={`icon-btn ${sidebarOpen ? "active" : ""}`}
            title="Toggle right sidebar"
            onClick={() => setSidebarOpen((v) => !v)}
          >
            <UiIcons.Sidebar />
          </button>
        </div>
      </header>

      <div className="app-body">
        <div
          className={`left-sidebar-shell ${leftSidebarOpen ? "open" : "closed"} ${resizingPanel === "left" ? "resizing" : ""}`}
          style={
            leftSidebarOpen
              ? { width: leftSidebarWidth, minWidth: leftSidebarWidth }
              : undefined
          }
        >
          <FileTreeSidebar
            project={activeProject}
            selectedPath={previewTarget?.path ?? null}
            peerBadges={peerBadges}
            onSelectFile={setPreviewTarget}
            onPathChanged={handlePathChanged}
          />
          <SidebarUsagePanel
            geminiQuotaRows={geminiQuotaRows}
            headerQuotaLevel={headerQuotaLevel}
            quotaTooltip={quotaTooltip}
            agyUsageLoading={agyUsageLoading}
            onRefreshAgy={refreshAgyQuota}
            claudeQuota={claudeQuota}
            claudeQuotaLevel={claudeQuotaLevel}
            claudeQuotaTooltip={claudeQuotaTooltip}
            claudeUsageLoading={claudeUsageLoading}
            onRefreshClaude={refreshClaudeQuota}
            codexQuota={codexQuota}
            codexQuotaLevel={codexQuotaLevel}
            codexQuotaTooltip={codexQuotaTooltip}
            codexUsageLoading={codexUsageLoading}
            onRefreshCodex={refreshCodexQuota}
          />
        </div>
        {leftSidebarOpen && (
          <div
            className={`resize-handle ${resizingPanel === "left" ? "active" : ""}`}
            onPointerDown={(e) => startResize("left", e)}
            title="Drag to resize file explorer"
          />
        )}

        <main className="center-pane">
          <div className={`center-split ${previewTarget ? "has-preview" : ""}`}>
            {previewTarget && (
              <>
                <FilePreviewPane
                  project={activeProject}
                  target={previewTarget}
                  width={previewWidth}
                  isResizing={resizingPanel === "preview"}
                  onClose={handleClosePreview}
                />
                <div
                  className={`resize-handle ${resizingPanel === "preview" ? "active" : ""}`}
                  onPointerDown={(e) => startResize("preview", e)}
                  title="Drag to resize preview"
                />
              </>
            )}
            <div className="center-main" ref={centerMainRef}>
              <ChatBackdrop
                settings={themeSettings}
                containerRef={centerMainRef}
              />
              {activeTab && !activeProject && (
                <div key={`sel-${activeTab.id}`} className="pane-enter">
                  <ProjectSelector
                    projects={projects}
                    importing={importingProjects}
                    onSelectProject={(project) => handleSelectProject(activeTab.id, project)}
                    onAddProject={handleAddProject}
                    onRemoveProject={handleRemoveProject}
                    onImportProjects={handleImportLocalProjects}
                  />
                </div>
              )}
              {activeTab && activeProject && (
                <div key={`chat-${activeTab.id}`} className="pane-enter">
                  <ChatView
                    tab={activeTab}
                    project={activeProject}
                    availability={availability}
                    modelsByHarness={modelsByHarness}
                    modelsLoading={modelsLoading}
                    onRefreshModels={refreshHarnessesAndModels}
                    onToggleDelegated={() => handleToggleDelegated(activeTab.id)}
                    onChangeDiscussor={(h, m, effort) => handleChangeDiscussor(activeTab, h, m, effort)}
                    onSend={(prompt, attachments, mode) =>
                      handleSend(activeTab.id, prompt, attachments, { mode })
                    }
                    onSteer={(prompt, attachments, mode) =>
                      handleSend(activeTab.id, prompt, attachments, { steer: true, mode })
                    }
                    onQueue={(prompt, attachments, mode) =>
                      handleQueuePrompt(activeTab.id, prompt, attachments, mode)
                    }
                    onRemoveQueued={(queueId) =>
                      handleRemoveQueuedPrompt(activeTab.id, queueId)
                    }
                    onSendQueuedNow={(queueId) =>
                      handleSendQueuedNow(activeTab.id, queueId)
                    }
                    onStop={() => handleStop(activeTab.id)}
                    onChangeDraft={(draft) =>
                      updateTab(activeTab.id, (t) => ({ ...t, draft }))
                    }
                    onChangeDraftAttachments={(draftAttachments) =>
                      updateTab(activeTab.id, (t) => ({
                        ...t,
                        draftAttachments,
                      }))
                    }
                    onChangeHarness={(h, m) => handleChangeHarness(activeTab.id, h, m)}
                    onChangeEffort={(effort) =>
                      handleChangeEffort(activeTab.id, effort)
                    }
                    onChangeApprovalMode={(mode) =>
                      handleChangeApprovalMode(activeTab.id, mode)
                    }
                    onChangeAllowedTools={(tools) =>
                      handleChangeAllowedTools(activeTab.id, tools)
                    }
                    onRespondPermission={handleRespondPermissionForActive}
                    onOpenFile={handleOpenFileFromChat}
                    customIconSrc={harnessIconSrcs[activeTab.harness] ?? null}
                  />
                </div>
              )}
            </div>
          </div>
        </main>

        {sidebarOpen && (
          <div
            className={`resize-handle ${resizingPanel === "right" ? "active" : ""}`}
            onPointerDown={(e) => startResize("right", e)}
            title="Drag to resize right sidebar"
          />
        )}
        <div
          className={`sidebar-shell ${sidebarOpen ? "open" : "closed"} ${resizingPanel === "right" ? "resizing" : ""}`}
          style={
            sidebarOpen
              ? { width: rightSidebarWidth, minWidth: rightSidebarWidth }
              : undefined
          }
        >
          <RightSidebar
            tabs={tabs}
            activeTab={activeTab}
            activeProject={activeProject}
            projectsById={projectsById}
            closedTabs={closedTabs}
            onSelectTab={setActiveTabId}
            onNewTab={handleNewTab}
            onCloseTab={handleCloseTab}
            onReorderTabs={handleReorderTabs}
            onTabContextMenu={handleTabContextMenu}
            onReopenClosed={handleReopenClosedTab}
            onRemoveClosed={handleRemoveClosedTab}
            onClearClosed={handleClearClosedTabs}
            onOpenPastConversation={handleOpenPastConversation}
            onStopTab={handleStop}
            onUpdateDecoration={handleUpdateDecoration}
            onCompact={handleCompact}
            onHandoffTab={handleHandoffTab}
            onAskPeerReview={handleAskPeerReviewVoid}
            character={activeCharacter}
            characterScale={themeSettings.characterScale}
            harnessIconSrcs={harnessIconSrcs}
          />
        </div>
      </div>

      <TabContextMenu
        menu={tabContextMenu}
        tabs={tabs}
        onClose={() => setTabContextMenu(null)}
        onHandoffTab={handleHandoffTab}
        onAskPeerReview={handleAskPeerReviewVoid}
        onCloseTab={handleCloseTab}
        onCloseOtherTabs={handleCloseOtherTabs}
        onCloseTabsToLeft={handleCloseTabsToLeft}
        onCloseTabsToRight={handleCloseTabsToRight}
      />

      <FileContextMenu
        menu={fileContextMenu}
        activeProject={activeProject}
        onClose={() => setFileContextMenu(null)}
        onRevealInExplorer={(projPath, targetPath) => {
          void revealInExplorer(projPath, targetPath).catch(() => {});
        }}
        onOpenFileFromChat={handleOpenFileFromChat}
      />

      <ImagePopupModal
        project={activeProject}
        target={imagePopupTarget}
        onClose={handleCloseImagePopup}
        onOpenInPreview={handleOpenImageInPreview}
      />

      {collisionNotices.length > 0 && (
        <div className="collision-toast-stack" role="status" aria-live="polite">
          {collisionNotices.map((notice) => {
            const count = notice.relPaths.length;
            const fileLabel = count === 1 ? notice.relPaths[0] : `${count} files`;
            const dismiss = () => {
              const timerId = collisionTimersRef.current.get(notice.id);
              if (timerId !== undefined) {
                window.clearTimeout(timerId);
                collisionTimersRef.current.delete(notice.id);
              }
              setCollisionNotices((prev) =>
                prev.filter((n) => n.id !== notice.id)
              );
            };
            return (
              <div
                key={notice.id}
                className="collision-toast"
                title={notice.relPaths.join("\n")}
              >
                <span
                  className="collision-toast-dot"
                  style={{ backgroundColor: notice.otherColor }}
                />
                <div className="collision-toast-body">
                  <div className="collision-toast-title">
                    Write conflict: <code>{fileLabel}</code>
                  </div>
                  <div className="collision-toast-sub">
                    Also edited by <strong>{notice.otherTabTitle}</strong>
                  </div>
                </div>
                <button
                  type="button"
                  className="collision-toast-btn"
                  onClick={() => {
                    setActiveTabId(notice.otherTabId);
                    dismiss();
                  }}
                >
                  View
                </button>
                <button
                  type="button"
                  className="collision-toast-close"
                  title="Dismiss"
                  onClick={dismiss}
                >
                  <UiIcons.Close />
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export default App;
