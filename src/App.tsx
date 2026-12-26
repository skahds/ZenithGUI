import { useEffect, useMemo, useRef, useState } from "react";
import {
  DEFAULT_USAGE,
  HARNESS_CONTEXT_LIMITS,
  HARNESS_META,
  type AgentDecoration,
  type ApprovalMode,
  type DraftAttachment,
  type FilePreviewTarget,
  type HarnessAvailability,
  type HarnessKind,
  type LastModelSelection,
  type LocalUpdateInfo,
  type ModelOption,
  type NormalizedEvent,
  type Project,
  type RemoteControlStatus,
  type TabSession,
} from "./types";
import {
  createNewTab,
  loadActiveTabId,
  loadLastSelection,
  loadPersistedState,
  loadProjects,
  loadTabs,
  makeId,
  saveActiveTabId,
  saveLastSelection,
  savePersistedState,
  saveProjects,
  saveTabs,
} from "./store";
import { isTauriRuntime } from "./platform";
import { mockAdapter } from "./mockAdapter";
import {
  cancelCliRun,
  checkLocalUpdate,
  detectHarnesses,
  discoverLocalProjects,
  fetchHarnessAccountUsage,
  fetchHarnessModels,
  fetchRemoteControlStatus,
  respondPermission,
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

function formatShortTokens(n: number): string {
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

interface QuotaRow {
  family: string;
  windowLabel: string;
  shortWindow: string;
  pct: number;
  pctText: string;
  resetAt: string | null;
}

function parseAgyQuota(raw: string | null): QuotaRow[] {
  if (!raw) return [];
  const rows: QuotaRow[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split("\t");
    if (parts.length < 3) continue;
    const family = parts[0].trim();
    const windowLabel = parts[1].trim();
    const pctText = parts[2].trim();
    const pct = Number.parseFloat(pctText.replace("%", ""));
    if (Number.isNaN(pct)) continue;
    const lowerWin = windowLabel.toLowerCase();
    const shortWindow = lowerWin.includes("five") || lowerWin.includes("5")
      ? "5h"
      : lowerWin.includes("week")
        ? "wk"
        : windowLabel;
    rows.push({
      family,
      windowLabel,
      shortWindow,
      pct,
      pctText: `${Math.round(pct)}%`,
      resetAt: parts[3]?.trim() || null,
    });
  }
  return rows;
}

interface ClaudeQuotaParsed {
  sessionRemaining: number | null;
  weekRemaining: number | null;
  summaryLines: string[];
}

function parseClaudeQuota(raw: string | null): ClaudeQuotaParsed | null {
  if (!raw) return null;
  const sessionMatch = raw.match(/Current session:\s*(\d+)%\s*used[^\n]*/i);
  const weekMatch = raw.match(/Current week[^:\n]*:\s*(\d+)%\s*used[^\n]*/i);
  if (!sessionMatch && !weekMatch) return null;
  const summaryLines: string[] = [];
  if (sessionMatch) summaryLines.push(sessionMatch[0].trim());
  if (weekMatch) summaryLines.push(weekMatch[0].trim());
  return {
    sessionRemaining: sessionMatch ? Math.max(0, 100 - Number(sessionMatch[1])) : null,
    weekRemaining: weekMatch ? Math.max(0, 100 - Number(weekMatch[1])) : null,
    summaryLines,
  };
}

const CLAUDE_ALIAS_LABELS: Record<string, string> = {
  opus: "Opus",
  sonnet: "Sonnet",
  haiku: "Haiku",
};

function defaultModelsMap(): Record<HarnessKind, ModelOption[]> {
  const map = {} as Record<HarnessKind, ModelOption[]>;
  for (const h of Object.keys(HARNESS_META) as HarnessKind[]) {
    map[h] = HARNESS_META[h].models.map((id) => ({
      id,
      label: h === "claude" ? (CLAUDE_ALIAS_LABELS[id] ?? id) : id,
    }));
  }
  return map;
}

export function App() {
  const [projects, setProjects] = useState<Project[]>(() => loadProjects());
  const [tabs, setTabs] = useState<TabSession[]>(() => {
    const existing = loadTabs();
    if (existing.length > 0) return existing;
    return [createNewTab({ index: 0 })];
  });
  const [activeTabId, setActiveTabId] = useState<string>(() => {
    const saved = loadActiveTabId();
    return saved ?? "";
  });
  const [lastSelection, setLastSelection] = useState<LastModelSelection | null>(() =>
    loadLastSelection()
  );
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [leftSidebarOpen, setLeftSidebarOpen] = useState(true);
  const [previewTarget, setPreviewTarget] = useState<FilePreviewTarget | null>(null);
  const [rcOpen, setRcOpen] = useState(false);
  const [importingProjects, setImportingProjects] = useState(false);
  const rcRef = useRef<HTMLDivElement | null>(null);
  const [hydrated, setHydrated] = useState(false);
  const [updateInfo, setUpdateInfo] = useState<LocalUpdateInfo | null>(null);
  const [updating, setUpdating] = useState(false);
  const [remoteStatuses, setRemoteStatuses] = useState<RemoteControlStatus[]>([
    { harness: "agy", running: false, pid: null, lastLine: null, error: null },
    { harness: "claude", running: false, pid: null, lastLine: null, error: null },
  ]);
  const [modelsByHarness, setModelsByHarness] = useState<
    Record<HarnessKind, ModelOption[]>
  >(() => defaultModelsMap());
  const [modelsLoading, setModelsLoading] = useState(false);
  const [agyUsageRaw, setAgyUsageRaw] = useState<string | null>(null);
  const [agyUsageLoading, setAgyUsageLoading] = useState(false);
  const [claudeUsageRaw, setClaudeUsageRaw] = useState<string | null>(null);
  const [claudeUsageLoading, setClaudeUsageLoading] = useState(false);
  const agyUsageInFlight = useRef(false);
  const claudeUsageInFlight = useRef(false);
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
    codex: {
      harness: "codex",
      available: false,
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
    let mounted = true;
    loadPersistedState()
      .then((state) => {
        if (!mounted || !state) return;
        if (state.lastSelection) {
          setLastSelection(state.lastSelection);
        }
        if (state.projects.length > 0) setProjects(state.projects);
        if (state.tabs.length > 0) {
          setTabs(state.tabs);
          if (state.activeTabId) {
            setActiveTabId(state.activeTabId);
          }
        }
      })
      .finally(() => {
        if (mounted) setHydrated(true);
      });
    return () => {
      mounted = false;
    };
  }, []);

  function refreshAgyQuota() {
    if (agyUsageInFlight.current) return;
    agyUsageInFlight.current = true;
    setAgyUsageLoading(true);
    fetchHarnessAccountUsage("agy")
      .then((text) => {
        if (text) setAgyUsageRaw(text);
      })
      .finally(() => {
        agyUsageInFlight.current = false;
        setAgyUsageLoading(false);
      });
  }

  function refreshClaudeQuota() {
    if (claudeUsageInFlight.current) return;
    claudeUsageInFlight.current = true;
    setClaudeUsageLoading(true);
    fetchHarnessAccountUsage("claude")
      .then((text) => {
        if (text) setClaudeUsageRaw(text);
      })
      .finally(() => {
        claudeUsageInFlight.current = false;
        setClaudeUsageLoading(false);
      });
  }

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
    if (!availability.agy?.available) return;
    refreshAgyQuota();
    const timer = window.setInterval(refreshAgyQuota, 60_000);
    return () => window.clearInterval(timer);
  }, [availability.agy?.available]);

  useEffect(() => {
    if (!availability.claude?.available) return;
    refreshClaudeQuota();
    const timer = window.setInterval(refreshClaudeQuota, 60_000);
    return () => window.clearInterval(timer);
  }, [availability.claude?.available]);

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

  const anyRemoteRunning = remoteStatuses.some((r) => r.running);
  useEffect(() => {
    if (!anyRemoteRunning) return;
    const timer = window.setInterval(() => {
      fetchRemoteControlStatus()
        .then((list) => setRemoteStatuses(list))
        .catch(() => {});
    }, 2500);
    return () => window.clearInterval(timer);
  }, [anyRemoteRunning]);

  const abortControllers = useRef<Map<string, AbortController>>(new Map());

  const activeTab = useMemo(() => {
    const found = tabs.find((t) => t.id === activeTabId);
    return found ?? tabs[0] ?? null;
  }, [tabs, activeTabId]);

  const projectsById = useMemo(() => {
    const map: Record<string, Project> = {};
    for (const p of projects) map[p.id] = p;
    return map;
  }, [projects]);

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
    saveActiveTabId(activeTab?.id ?? null);
  }, [activeTab?.id]);

  useEffect(() => {
    saveLastSelection(lastSelection);
  }, [lastSelection]);

  useEffect(() => {
    if (!hydrated) return;
    const timer = window.setTimeout(() => {
      void savePersistedState({
        version: 1,
        projects,
        tabs,
        activeTabId: activeTab?.id ?? null,
        lastSelection,
      });
    }, 250);
    return () => window.clearTimeout(timer);
  }, [hydrated, projects, tabs, activeTab?.id, lastSelection]);

  function updateTab(tabId: string, updater: (t: TabSession) => TabSession) {
    setTabs((prev) => prev.map((t) => (t.id === tabId ? updater(t) : t)));
  }

  function handleNewTab() {
    const tab = createNewTab({
      index: tabs.length,
      harness: lastSelection?.harness,
      model: lastSelection?.model,
    });
    setTabs((prev) => [...prev, tab]);
    setActiveTabId(tab.id);
  }

  function handleCloseTab(tabId: string) {
    abortControllers.current.get(tabId)?.abort();
    abortControllers.current.delete(tabId);
    void cancelCliRun(tabId);
    setTabs((prev) => {
      const idx = prev.findIndex((t) => t.id === tabId);
      const next = prev.filter((t) => t.id !== tabId);
      if (next.length === 0) {
        const fresh = createNewTab({ index: 0 });
        setActiveTabId(fresh.id);
        return [fresh];
      }
      setActiveTabId((cur) => {
        if (cur !== tabId) return cur;
        const fallbackIdx = Math.max(0, Math.min(idx - 1, next.length - 1));
        return next[fallbackIdx].id;
      });
      return next;
    });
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
    setProjects((prev) => prev.filter((p) => p.id !== projectId));
    setTabs((prev) =>
      prev.map((t) => (t.projectId === projectId ? { ...t, projectId: null } : t))
    );
  }

  function handleSelectProject(tabId: string, project: Project) {
    const updatedProj: Project = { ...project, lastUsedAt: Date.now() };
    setProjects((prev) =>
      prev.map((p) => (p.id === project.id ? updatedProj : p))
    );
    updateTab(tabId, (t) => {
      const switched = t.projectId !== null && t.projectId !== project.id;
      const projHarness =
        project.defaultHarness &&
        !(isTauriRuntime() && project.defaultHarness === "mock")
          ? project.defaultHarness
          : undefined;
      const nextHarness = projHarness ?? t.harness;
      const nextModel =
        projHarness && project.defaultModel ? project.defaultModel : t.model;
      return {
        ...t,
        projectId: project.id,
        title: t.messages.length === 0 ? project.name : t.title,
        harness: nextHarness,
        model: nextModel,
        cliSessionId: switched ? undefined : t.cliSessionId,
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
    updateTab(tabId, (t) => ({
      ...t,
      harness,
      model,
      usage: { ...t.usage, contextLimit: HARNESS_CONTEXT_LIMITS[harness] },
      updatedAt: Date.now(),
    }));
  }

  function handleChangeApprovalMode(tabId: string, approvalMode: ApprovalMode) {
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

  function handleRespondPermission(
    tabId: string,
    messageId: string,
    requestId: string,
    decision: "allow" | "always_allow" | "deny"
  ) {
    const tab = tabs.find((t) => t.id === tabId);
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
    }).catch(() => {
      // ignore if process already ended
    });
  }

  function handleStop(tabId: string) {
    const controller = abortControllers.current.get(tabId);
    if (controller) {
      controller.abort();
      abortControllers.current.delete(tabId);
    }
    void cancelCliRun(tabId);
    updateTab(tabId, (t) => ({
      ...t,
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
      if (tab.harness === "agy" || tab.harness === "claude") {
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

  async function handleSend(
    tabId: string,
    prompt: string,
    attachments?: DraftAttachment[],
    opts?: { steer?: boolean }
  ) {
    const tab = tabs.find((t) => t.id === tabId);
    if (!tab || !tab.projectId) return;
    if (tab.status === "compacting") return;
    if (tab.status === "running" && !opts?.steer) return;
    const project = projectsById[tab.projectId];
    if (!project) return;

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

    if (prompt.trim().toLowerCase() === "/compact" && cleanAttachments.length === 0 && !opts?.steer) {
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
    const assistantMsgId = makeId();
    const controller = new AbortController();
    abortControllers.current.set(tabId, controller);

    const titleSeed = prompt.trim() || cleanAttachments[0]?.name || "Attachment";
    const shortTitle =
      tab.messages.length === 0
        ? titleSeed.length > 26
          ? `${titleSeed.slice(0, 26)}…`
          : titleSeed
        : tab.title;

    updateTab(tabId, (t) => ({
      ...t,
      title: shortTitle,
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
          id: assistantMsgId,
          role: "assistant",
          content: "",
          toolCalls: [],
          isStreaming: true,
          createdAt: Date.now(),
        },
      ],
    }));

    const onEvent = (event: NormalizedEvent) => {
      switch (event.type) {
        case "init":
          updateTab(tabId, (t) => ({ ...t, cliSessionId: event.sessionId }));
          break;
        case "tool_use":
          updateTab(tabId, (t) => ({
            ...t,
            messages: t.messages.map((m) =>
              m.id === assistantMsgId
                ? {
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
                  }
                : m
            ),
          }));
          break;
        case "tool_result":
          updateTab(tabId, (t) => ({
            ...t,
            messages: t.messages.map((m) =>
              m.id === assistantMsgId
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
          updateTab(tabId, (t) => ({
            ...t,
            messages: t.messages.map((m) =>
              m.id === assistantMsgId
                ? { ...m, thinking: (m.thinking ?? "") + event.text }
                : m
            ),
          }));
          break;
        case "permission_request":
          updateTab(tabId, (t) => ({
            ...t,
            messages: t.messages.map((m) =>
              m.id === assistantMsgId
                ? {
                    ...m,
                    permissionRequests: [
                      ...(m.permissionRequests ?? []),
                      {
                        requestId: event.requestId,
                        toolName: event.toolName,
                        input: event.input,
                        reason: event.reason,
                        status: "pending",
                      },
                    ],
                  }
                : m
            ),
          }));
          break;
        case "message_delta":
          updateTab(tabId, (t) => ({
            ...t,
            messages: t.messages.map((m) =>
              m.id === assistantMsgId
                ? { ...m, content: m.content + event.text }
                : m
            ),
          }));
          break;
        case "message_done":
          updateTab(tabId, (t) => ({
            ...t,
            messages: t.messages.map((m) =>
              m.id === assistantMsgId
                ? { ...m, content: event.text, isStreaming: false }
                : m
            ),
          }));
          break;
        case "usage":
          updateTab(tabId, (t) => ({
            ...t,
            usage: { ...t.usage, ...event.stats },
          }));
          break;
        case "error":
          updateTab(tabId, (t) => ({
            ...t,
            status: "error",
            messages: t.messages.map((m) =>
              m.id === assistantMsgId
                ? {
                    ...m,
                    content: m.content ? `${m.content}\n\n${event.message}` : event.message,
                    isError: true,
                    isStreaming: false,
                  }
                : m
            ),
          }));
          break;
        case "done":
          updateTab(tabId, (t) => ({
            ...t,
            status: t.status === "error" ? "error" : "idle",
            messages: t.messages.map((m) =>
              m.id === assistantMsgId ? { ...m, isStreaming: false } : m
            ),
          }));
          if (tab.harness === "agy") {
            refreshAgyQuota();
          } else if (tab.harness === "claude") {
            refreshClaudeQuota();
          }
          break;
      }
    };

    try {
      if (tab.harness === "agy" || tab.harness === "claude") {
        await runCliStream({
          tabId,
          project,
          harness: tab.harness,
          model: tab.model,
          prompt: fullPrompt,
          sessionId: tab.cliSessionId,
          approvalMode: tab.approvalMode,
          allowedTools: tab.allowedTools,
          signal: controller.signal,
          onEvent,
        });
      } else {
        await mockAdapter.run({
          tabId,
          project,
          harness: tab.harness,
          model: tab.model,
          prompt: fullPrompt,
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
      }
    } finally {
      if (abortControllers.current.get(tabId) === controller) {
        abortControllers.current.delete(tabId);
      }
    }
  }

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
    let mounted = true;
    const refreshUpdate = () => {
      checkLocalUpdate()
        .then((info) => {
          if (mounted) setUpdateInfo(info);
        })
        .catch(() => {});
    };
    refreshUpdate();
    const timer = window.setInterval(refreshUpdate, 60_000);
    return () => {
      mounted = false;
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

  const runningCount = tabs.filter(
    (t) => t.status === "running" || t.status === "compacting"
  ).length;
  const totalTokens = tabs.reduce(
    (sum, t) => sum + t.usage.inputTokens + t.usage.outputTokens,
    0
  );

  const agyQuotaRows = useMemo(() => parseAgyQuota(agyUsageRaw), [agyUsageRaw]);
  const geminiQuotaRows = useMemo(
    () => agyQuotaRows.filter((r) => r.family.toLowerCase().includes("gemini")),
    [agyQuotaRows]
  );
  const headerQuotaLevel = useMemo(() => {
    if (geminiQuotaRows.length === 0) return "ok";
    const minPct = Math.min(...geminiQuotaRows.map((r) => r.pct));
    return minPct < 15 ? "danger" : minPct < 30 ? "warn" : "ok";
  }, [geminiQuotaRows]);
  const quotaTooltip = useMemo(() => {
    if (agyQuotaRows.length === 0) return "Click to refresh agy quota";
    const lines = agyQuotaRows.map((r) => {
      const reset = r.resetAt
        ? ` (resets ${new Date(r.resetAt).toLocaleString()})`
        : "";
      return `${r.family} · ${r.windowLabel}: ${r.pctText}${reset}`;
    });
    return `${lines.join("\n")}\n\nAuto-refreshes every 60s and after agy runs. Click to refresh now.`;
  }, [agyQuotaRows]);

  const claudeQuota = useMemo(() => parseClaudeQuota(claudeUsageRaw), [claudeUsageRaw]);
  const claudeQuotaLevel = useMemo(() => {
    if (!claudeQuota) return "ok";
    const vals = [claudeQuota.sessionRemaining, claudeQuota.weekRemaining].filter(
      (v): v is number => v !== null
    );
    if (vals.length === 0) return "ok";
    const minPct = Math.min(...vals);
    return minPct < 15 ? "danger" : minPct < 30 ? "warn" : "ok";
  }, [claudeQuota]);
  const claudeQuotaText = useMemo(() => {
    if (!claudeQuota) return "";
    const parts: string[] = [];
    if (claudeQuota.sessionRemaining !== null) {
      parts.push(`5h ${claudeQuota.sessionRemaining}%`);
    }
    if (claudeQuota.weekRemaining !== null) {
      parts.push(`wk ${claudeQuota.weekRemaining}%`);
    }
    return parts.join(" · ");
  }, [claudeQuota]);
  const claudeQuotaTooltip = useMemo(() => {
    if (!claudeQuota) return "Click to refresh Claude quota";
    return `${claudeQuota.summaryLines.join("\n")}\n\nShown as % remaining. Auto-refreshes every 60s and after Claude runs. Click to refresh now.`;
  }, [claudeQuota]);

  const activeProject =
    activeTab && activeTab.projectId ? projectsById[activeTab.projectId] ?? null : null;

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
          <span className="brand-mark">
            <UiIcons.Sparkle />
          </span>
          <span className="brand-title">ZenithGUI</span>
          <span
            className="brand-version"
            title={updateInfo?.summary ?? `ZenithGUI v${__APP_VERSION__}`}
          >
            v{updateInfo?.currentVersion ?? __APP_VERSION__}
          </span>
        </div>

        <div className="tab-strip">
          {tabs.map((tab) => {
            const isActive = activeTab?.id === tab.id;
            return (
              <div
                key={tab.id}
                className={`tab-item ${isActive ? "active" : ""}`}
                onClick={() => setActiveTabId(tab.id)}
              >
                <DecoratedAgentBadge decoration={tab.decoration} size={18} active={isActive} />
                <span className="tab-title">{tab.title}</span>
                {tab.status === "running" && <span className="tab-pulse" />}
                <button
                  type="button"
                  className="tab-close"
                  title="Close tab"
                  onClick={(e) => {
                    e.stopPropagation();
                    handleCloseTab(tab.id);
                  }}
                >
                  <UiIcons.Close />
                </button>
              </div>
            );
          })}
          <button
            type="button"
            className="new-tab-btn"
            title="New chat tab"
            onClick={handleNewTab}
          >
            <UiIcons.Plus />
          </button>
        </div>

        <div className="header-summary">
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
          {activeTab && (
            <span className="summary-chip harness-chip">
              {HARNESS_META[activeTab.harness].label}
            </span>
          )}
          {geminiQuotaRows.length > 0 && (
            <button
              type="button"
              className={`summary-chip quota-chip quota-agy level-${headerQuotaLevel}`}
              title={quotaTooltip}
              disabled={agyUsageLoading}
              onClick={refreshAgyQuota}
            >
              G{" "}
              {geminiQuotaRows
                .slice()
                .sort((a, b) => (a.shortWindow === "5h" ? -1 : b.shortWindow === "5h" ? 1 : 0))
                .map((r) => `${r.shortWindow} ${r.pctText}`)
                .join(" · ")}
            </button>
          )}
          {claudeQuota && claudeQuotaText && (
            <button
              type="button"
              className={`summary-chip quota-chip quota-claude level-${claudeQuotaLevel}`}
              title={claudeQuotaTooltip}
              disabled={claudeUsageLoading}
              onClick={refreshClaudeQuota}
            >
              C {claudeQuotaText}
            </button>
          )}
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
              </div>
            )}
          </div>
          <span className="summary-chip" title="Active running agents">
            <span className={`mini-dot ${runningCount > 0 ? "live" : ""}`} />
            {runningCount} running
          </span>
          <span className="summary-chip" title="Total tokens across tabs">
            {formatShortTokens(totalTokens)} tok
          </span>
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
        <div className={`left-sidebar-shell ${leftSidebarOpen ? "open" : "closed"}`}>
          <FileTreeSidebar
            project={activeProject}
            selectedPath={previewTarget?.path ?? null}
            onSelectFile={setPreviewTarget}
          />
        </div>

        <main className="center-pane">
          <div className={`center-split ${previewTarget ? "has-preview" : ""}`}>
            <div className="center-main">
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
                    onSend={(prompt, attachments) =>
                      handleSend(activeTab.id, prompt, attachments)
                    }
                    onSteer={(prompt, attachments) =>
                      handleSend(activeTab.id, prompt, attachments, { steer: true })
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
                    onChangeApprovalMode={(mode) =>
                      handleChangeApprovalMode(activeTab.id, mode)
                    }
                    onChangeAllowedTools={(tools) =>
                      handleChangeAllowedTools(activeTab.id, tools)
                    }
                    onRespondPermission={(msgId, reqId, decision) =>
                      handleRespondPermission(activeTab.id, msgId, reqId, decision)
                    }
                    onRebindProject={() => handleRebindProject(activeTab.id)}
                    onOpenFile={setPreviewTarget}
                  />
                </div>
              )}
            </div>
            {previewTarget && (
              <FilePreviewPane
                project={activeProject}
                target={previewTarget}
                onClose={() => setPreviewTarget(null)}
              />
            )}
          </div>
        </main>

        <div className={`sidebar-shell ${sidebarOpen ? "open" : "closed"}`}>
          <RightSidebar
            tabs={tabs}
            activeTab={activeTab}
            projectsById={projectsById}
            onSelectTab={setActiveTabId}
            onStopTab={handleStop}
            onUpdateDecoration={handleUpdateDecoration}
            onCompact={handleCompact}
          />
        </div>
      </div>
    </div>
  );
}

export default App;
