import { useEffect, useMemo, useRef, useState } from "react";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  DEFAULT_USAGE,
  HARNESS_CONTEXT_LIMITS,
  HARNESS_META,
  type AgentDecoration,
  type ApprovalMode,
  type ChatMessage,
  type ClosedTabRecord,
  type DraftAttachment,
  type FilePreviewTarget,
  type HarnessAvailability,
  type HarnessKind,
  type LastModelSelection,
  type LocalUpdateInfo,
  type MessageBlock,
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
  fetchGitDiffSummary,
  fetchHarnessAccountUsage,
  fetchHarnessModels,
  fetchRemoteControlStatus,
  generateSessionTitle,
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
  extractFileTouchFromToolUse,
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

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "ico", "avif"]);

function isImageFilePath(filePath: string): boolean {
  const clean = filePath.split(/[?#]/)[0];
  const dot = clean.lastIndexOf(".");
  if (dot < 0) return false;
  return IMAGE_EXTS.has(clean.slice(dot + 1).toLowerCase());
}

function clampNumber(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

function loadSavedWidth(key: string, fallback: number, min: number, max: number): number {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return fallback;
    const n = Number(raw);
    if (Number.isFinite(n)) return clampNumber(n, min, max);
  } catch {
    // ignore
  }
  return fallback;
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
  sessionReset: string | null;
  weekRemaining: number | null;
  weekReset: string | null;
  summaryLines: string[];
}

function extractClaudeReset(line: string | undefined): string | null {
  if (!line) return null;
  const idx = line.search(/resets?\s+/i);
  if (idx === -1) return null;
  let text = line.slice(idx).replace(/^resets?\s+/i, "");
  text = text.replace(/\s*\([^)]*\)/g, "");
  text = text.replace(/[)\s·,]+$/, "").trim();
  return text || null;
}

function formatCountdownFromDate(date: Date, nowMs: number): string {
  const diffMs = date.getTime() - nowMs;
  if (diffMs <= 0) return "now";
  const totalMins = Math.ceil(diffMs / 60_000);
  if (totalMins < 60) return `${totalMins}m`;
  if (totalMins < 24 * 60) {
    const hours = Math.floor(totalMins / 60);
    const mins = totalMins % 60;
    return mins > 0 ? `${hours}h${mins}m` : `${hours}h`;
  }
  const days = Math.floor(totalMins / (24 * 60));
  const hours = Math.floor((totalMins % (24 * 60)) / 60);
  return hours > 0 ? `${days}d${hours}h` : `${days}d`;
}

function formatResetCountdown(resetAt: string | null, nowMs: number): string | null {
  if (!resetAt) return null;
  const date = new Date(resetAt);
  if (Number.isNaN(date.getTime())) return null;
  return formatCountdownFromDate(date, nowMs);
}

const MONTH_INDEX: Record<string, number> = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
};

function parseClaudeResetToDate(rawReset: string | null, nowMs: number): Date | null {
  if (!rawReset) return null;
  const trimmed = rawReset.trim();

  // Direct ISO or JS-parseable timestamp with year
  if (/\d{4}-\d{2}-\d{2}/.test(trimmed)) {
    const parsed = new Date(trimmed);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }

  // Time only: "4pm", "4:30pm", "16:30"
  const timeOnly = trimmed.match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i);
  if (timeOnly) {
    let hour = Number(timeOnly[1]);
    const min = timeOnly[2] ? Number(timeOnly[2]) : 0;
    const ampm = timeOnly[3]?.toLowerCase();
    if (ampm === "pm" && hour < 12) hour += 12;
    if (ampm === "am" && hour === 12) hour = 0;
    if (hour > 23 || min > 59) return null;
    const now = new Date(nowMs);
    const target = new Date(now);
    target.setHours(hour, min, 0, 0);
    if (target.getTime() <= nowMs - 60_000) {
      target.setDate(target.getDate() + 1);
    }
    return target;
  }

  // Month + Day (+ optional year) (+ optional time):
  // "Jan 1, 2027, 8am", "Dec 30, 2:00pm", "Jan 2 at 10am", "Dec 30"
  const mdMatch = trimmed.match(
    /^([A-Za-z]{3,9})\s+(\d{1,2})(?:[,\s]+(\d{4}))?(?:[,\s]+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?)?$/i
  );
  if (mdMatch) {
    const mon = MONTH_INDEX[mdMatch[1].slice(0, 3).toLowerCase()];
    const day = Number(mdMatch[2]);
    if (mon === undefined || day < 1 || day > 31) return null;
    const explicitYear = mdMatch[3] ? Number(mdMatch[3]) : null;
    let hour = mdMatch[4] ? Number(mdMatch[4]) : 0;
    const min = mdMatch[5] ? Number(mdMatch[5]) : 0;
    const ampm = mdMatch[6]?.toLowerCase();
    if (ampm === "pm" && hour < 12) hour += 12;
    if (ampm === "am" && hour === 12) hour = 0;
    if (hour > 23 || min > 59) return null;
    const now = new Date(nowMs);
    const target = new Date(explicitYear ?? now.getFullYear(), mon, day, hour, min, 0, 0);
    // Handle Dec -> Jan year rollover when year is omitted
    if (explicitYear === null && target.getTime() < nowMs - 24 * 60 * 60 * 1000) {
      target.setFullYear(target.getFullYear() + 1);
    }
    return target;
  }

  return null;
}

function formatClaudeResetCountdown(rawReset: string | null, nowMs: number): string | null {
  if (!rawReset) return null;
  const trimmed = rawReset.trim();
  // Already relative, e.g. "in 2h 15m"
  if (/^in\s+/i.test(trimmed)) {
    return trimmed.replace(/^in\s+/i, "").replace(/\s+/g, "");
  }
  const date = parseClaudeResetToDate(trimmed, nowMs);
  if (date) return formatCountdownFromDate(date, nowMs);
  return trimmed;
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
    sessionReset: extractClaudeReset(sessionMatch?.[0]),
    weekRemaining: weekMatch ? Math.max(0, 100 - Number(weekMatch[1])) : null,
    weekReset: extractClaudeReset(weekMatch?.[0]),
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
  const [closedTabs, setClosedTabs] = useState<ClosedTabRecord[]>(() =>
    loadClosedTabs()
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
  const [rcOpen, setRcOpen] = useState(false);
  const [quotaNowMs, setQuotaNowMs] = useState(() => Date.now());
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
      opts?: { steer?: boolean }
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
    dsh: {
      harness: "dsh",
      available: HARNESS_META.dsh.available,
      path: null,
      note: HARNESS_META.dsh.note,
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
    const initial = window.setTimeout(() => {
      if (!document.hidden) refreshAgyQuota();
    }, 2500);
    const timer = window.setInterval(() => {
      if (!document.hidden) refreshAgyQuota();
    }, 60_000);
    return () => {
      window.clearTimeout(initial);
      window.clearInterval(timer);
    };
  }, [availability.agy?.available]);

  useEffect(() => {
    if (!availability.claude?.available) return;
    const initial = window.setTimeout(() => {
      if (!document.hidden) refreshClaudeQuota();
    }, 3000);
    const timer = window.setInterval(() => {
      if (!document.hidden) refreshClaudeQuota();
    }, 60_000);
    return () => {
      window.clearTimeout(initial);
      window.clearInterval(timer);
    };
  }, [availability.claude?.available]);

  useEffect(() => {
    if (!agyUsageRaw && !claudeUsageRaw) return;
    setQuotaNowMs(Date.now());
    const timer = window.setInterval(() => {
      if (!document.hidden) setQuotaNowMs(Date.now());
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [agyUsageRaw, claudeUsageRaw]);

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
      if (document.hidden) return;
      fetchRemoteControlStatus()
        .then((list) => setRemoteStatuses(list))
        .catch(() => {});
    }, 2500);
    return () => window.clearInterval(timer);
  }, [anyRemoteRunning]);

  const abortControllers = useRef<Map<string, AbortController>>(new Map());
  const pendingDeltasRef = useRef<
    Map<
      string,
      {
        messageId: string;
        segments: Array<{ kind: "text" | "thinking"; text: string }>;
      }
    >
  >(new Map());
  const flushRafRef = useRef<number | null>(null);

  function appendMessageDelta(
    m: ChatMessage,
    kind: "text" | "thinking",
    chunk: string
  ): ChatMessage {
    if (!chunk) return m;
    const blocks: MessageBlock[] = m.blocks ? [...m.blocks] : [];
    const last = blocks[blocks.length - 1];
    const needsSeparator =
      kind === "text" &&
      blocks.length > 0 &&
      last?.type !== "text" &&
      Boolean(m.content) &&
      !m.content.endsWith("\n");

    if (last && last.type === kind) {
      blocks[blocks.length - 1] = { type: kind, text: last.text + chunk };
    } else {
      blocks.push({ type: kind, text: chunk });
    }

    return {
      ...m,
      blocks,
      content:
        kind === "text"
          ? m.content + (needsSeparator ? "\n\n" : "") + chunk
          : m.content,
      thinking:
        kind === "thinking" ? (m.thinking ?? "") + chunk : m.thinking,
    };
  }

  function appendMessageBlockRef(
    m: ChatMessage,
    block:
      | { type: "tool_use"; id: string }
      | { type: "permission_request"; requestId: string }
  ): ChatMessage {
    const blocks: MessageBlock[] = m.blocks ? [...m.blocks] : [];
    blocks.push(block);
    return { ...m, blocks };
  }

  function flushPendingDeltas() {
    if (flushRafRef.current !== null) {
      window.cancelAnimationFrame(flushRafRef.current);
      flushRafRef.current = null;
    }
    const pending = pendingDeltasRef.current;
    if (pending.size === 0) return;
    const snapshot = new Map(pending);
    pending.clear();
    setTabs((prev) =>
      prev.map((t) => {
        const entry = snapshot.get(t.id);
        if (!entry) return t;
        return {
          ...t,
          updatedAt: Date.now(),
          messages: t.messages.map((m) => {
            if (m.id !== entry.messageId) return m;
            let next = m;
            for (const seg of entry.segments) {
              next = appendMessageDelta(next, seg.kind, seg.text);
            }
            return next;
          }),
        };
      })
    );
  }

  function queueStreamingDelta(
    tabId: string,
    messageId: string,
    kind: "text" | "thinking",
    chunk: string
  ) {
    if (!chunk) return;
    const map = pendingDeltasRef.current;
    const existing = map.get(tabId);
    if (existing && existing.messageId === messageId) {
      const last = existing.segments[existing.segments.length - 1];
      if (last && last.kind === kind) {
        last.text += chunk;
      } else {
        existing.segments.push({ kind, text: chunk });
      }
    } else {
      map.set(tabId, {
        messageId,
        segments: [{ kind, text: chunk }],
      });
    }
    if (flushRafRef.current === null) {
      flushRafRef.current = window.requestAnimationFrame(() => {
        flushPendingDeltas();
      });
    }
  }

  useEffect(() => {
    return () => {
      if (flushRafRef.current !== null) {
        window.cancelAnimationFrame(flushRafRef.current);
        flushRafRef.current = null;
      }
    };
  }, []);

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
    activeTabId: activeTab?.id ?? null,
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
        activeTabId: activeTab?.id ?? null,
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
    activeTab?.id,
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
        activeTabId: activeTab?.id ?? null,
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
    activeTab?.id,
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
        activeTabId: activeTab?.id ?? null,
        closedTabs,
        lastSelection,
        lastApprovalMode,
      });
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [hydrated, projects, activeTab?.id, closedTabs, lastSelection, lastApprovalMode]);

  function updateTab(tabId: string, updater: (t: TabSession) => TabSession) {
    setTabs((prev) => prev.map((t) => (t.id === tabId ? updater(t) : t)));
  }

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
      setClosedTabs((prev) => [...closedNow, ...prev].slice(0, 40));
    }
    for (const id of idsToClose) {
      abortControllers.current.get(id)?.abort();
      abortControllers.current.delete(id);
      void cancelCliRun(id);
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
        : null) ?? activeProject;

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

  function handleOpenFileFromChat(target: FilePreviewTarget) {
    if (isImageFilePath(target.path)) {
      setImagePopupTarget(target);
      return;
    }
    setPreviewTarget(target);
  }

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
    flushPendingDeltas();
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

  function handleQueuePrompt(
    tabId: string,
    prompt: string,
    attachments?: DraftAttachment[]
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
    if (!tab || !item) return;
    updateTab(tabId, (t) => ({
      ...t,
      queuedPrompts: (t.queuedPrompts ?? []).filter((q) => q.id !== queueId),
      updatedAt: Date.now(),
    }));
    void handleSendRef.current(tabId, item.text, item.attachments, {
      steer: tab.status === "running",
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

  async function handleAskPeerReview(sourceTabId: string) {
    const source = tabsRef.current.find((t) => t.id === sourceTabId);
    if (!source || !source.projectId) return;
    const project = projectsById[source.projectId];
    if (!project) return;
    const alt = pickAlternateHarness(source.harness, availability, modelsByHarness);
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
  }

  async function handleSend(
    tabId: string,
    prompt: string,
    attachments?: DraftAttachment[],
    opts?: { steer?: boolean }
  ) {
    const tab = tabsRef.current.find((t) => t.id === tabId);
    if (!tab || !tab.projectId) return;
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

    if (isFirstMessage && tab.harness !== "mock" && prompt.trim().length >= 16 && !tab.titleLocked) {
      const placeholderTitle = shortTitle;
      void generateSessionTitle(project.path, tab.harness, titleSeed).then((generated) => {
        if (!generated) return;
        updateTab(tabId, (t) => {
          if (t.titleLocked || t.title !== placeholderTitle) return t;
          return { ...t, title: generated };
        });
      });
    }

    const onEvent = (event: NormalizedEvent) => {
      switch (event.type) {
        case "init":
          updateTab(tabId, (t) => ({ ...t, cliSessionId: event.sessionId }));
          break;
        case "tool_use": {
          flushPendingDeltas();
          const touch = extractFileTouchFromToolUse(
            event.name,
            event.input,
            project.path
          );
          if (touch) {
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
              m.id === assistantMsgId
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
          queueStreamingDelta(tabId, assistantMsgId, "thinking", event.text);
          break;
        case "permission_request": {
          flushPendingDeltas();
          updateTab(tabId, (t) => ({
            ...t,
            messages: t.messages.map((m) => {
              if (m.id !== assistantMsgId) return m;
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
          queueStreamingDelta(tabId, assistantMsgId, "text", event.text);
          break;
        case "message_done":
          flushPendingDeltas();
          updateTab(tabId, (t) => ({
            ...t,
            messages: t.messages.map((m) => {
              if (m.id !== assistantMsgId) return m;
              const hasTextBlock = Boolean(
                m.blocks?.some((b) => b.type === "text" && b.text.length > 0)
              );
              if (hasTextBlock || !event.text) {
                return {
                  ...m,
                  content: m.content || event.text,
                  isStreaming: false,
                };
              }
              return {
                ...appendMessageDelta(m, "text", event.text),
                isStreaming: false,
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
              if (m.id !== assistantMsgId) return m;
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
          let nextQueued: { id: string; text: string; attachments?: DraftAttachment[] } | null =
            null;
          let hadError = turnHadError;
          let finishedTitle = tab.title;
          const prevTab = tabsRef.current.find((t) => t.id === tabId);
          if (prevTab) {
            finishedTitle = prevTab.title;
            hadError = hadError || prevTab.status === "error";
            if (!hadError && prevTab.queuedPrompts && prevTab.queuedPrompts.length > 0) {
              nextQueued = prevTab.queuedPrompts[0];
            }
          }
          updateTab(tabId, (t) => ({
            ...t,
            status: t.status === "error" ? "error" : "idle",
            queuedPrompts:
              nextQueued && t.queuedPrompts
                ? t.queuedPrompts.filter((q) => q.id !== nextQueued!.id)
                : t.queuedPrompts,
            messages: t.messages.map((m) =>
              m.id === assistantMsgId ? { ...m, isStreaming: false } : m
            ),
          }));
          if (tab.harness === "agy") {
            refreshAgyQuota();
          } else if (tab.harness === "claude") {
            refreshClaudeQuota();
          }
          if (nextQueued) {
            window.setTimeout(() => {
              void handleSendRef.current(
                tabId,
                nextQueued!.text,
                nextQueued!.attachments
              );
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
    const cliPrompt = peerHeader ? `${peerHeader}\n\n${fullPrompt}` : fullPrompt;

    try {
      if (tab.harness === "agy" || tab.harness === "claude" || tab.harness === "dsh") {
        await runCliStream({
          tabId,
          project,
          harness: tab.harness,
          model: tab.model,
          effort: tab.effort,
          prompt: cliPrompt,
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
      }
    } finally {
      if (abortControllers.current.get(tabId) === controller) {
        abortControllers.current.delete(tabId);
      }
    }
  }
  handleSendRef.current = handleSend;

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
  const claudeQuotaSegments = useMemo(() => {
    if (!claudeQuota) return [];
    const segs: { label: string; reset: string | null }[] = [];
    if (claudeQuota.sessionRemaining !== null) {
      segs.push({
        label: `5h ${claudeQuota.sessionRemaining}%`,
        reset: formatClaudeResetCountdown(claudeQuota.sessionReset, quotaNowMs),
      });
    }
    if (claudeQuota.weekRemaining !== null) {
      segs.push({
        label: `wk ${claudeQuota.weekRemaining}%`,
        reset: formatClaudeResetCountdown(claudeQuota.weekReset, quotaNowMs),
      });
    }
    return segs;
  }, [claudeQuota, quotaNowMs]);
  const claudeQuotaTooltip = useMemo(() => {
    if (!claudeQuota) return "Click to refresh Claude quota";
    return `${claudeQuota.summaryLines.join("\n")}\n\nShown as % remaining. Auto-refreshes every 60s and after Claude runs. Click to refresh now.`;
  }, [claudeQuota]);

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

      const collectResolvedPerms = (tab: TabSession): Map<string, "allowed" | "always_allowed" | "denied"> => {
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

      const applyResolvedPerms = (
        tab: TabSession,
        resolved: Map<string, "allowed" | "always_allowed" | "denied">
      ): { tab: TabSession; changed: boolean } => {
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
        return changed ? { tab: { ...tab, messages }, changed: true } : { tab, changed: false };
      };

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
          const incomingById = new Map(payload.tabs!.map((t) => [t.id, t]));
          const nextTabs: TabSession[] = [];
          const seenIds = new Set<string>();
          let modified = false;

          for (const cur of prev) {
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
              (cur.messages.length === inc.messages.length && cur.updatedAt >= inc.updatedAt);

            if (desktopWins) {
              const incResolved = collectResolvedPerms(inc);
              const applied = applyResolvedPerms(cur, incResolved);
              if (applied.changed) modified = true;
              nextTabs.push(applied.tab);
            } else {
              const curResolved = collectResolvedPerms(cur);
              const applied = applyResolvedPerms(inc, curResolved);
              const mergedTab =
                !applied.tab.cliSessionId && cur.cliSessionId
                  ? { ...applied.tab, cliSessionId: cur.cliSessionId }
                  : applied.tab;
              modified = true;
              nextTabs.push(mergedTab);
            }
          }

          for (const inc of payload.tabs!) {
            if (explicitCloseId && inc.id === explicitCloseId) continue;
            if (!seenIds.has(inc.id)) {
              seenIds.add(inc.id);
              nextTabs.push(inc);
              modified = true;
            }
          }

          if (!modified) return prev;
          anyChanged = true;
          return nextTabs;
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
  }, []);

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
              if (perm.requestId === payload.requestId && perm.status !== payload.status) {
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
  }, []);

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
  }, []);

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

  const peerBadges = useMemo(
    () => buildPeerBadgesForProject(activeProject, tabs, activeTab?.id ?? null),
    [activeProject, tabs, activeTab?.id]
  );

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
                <span className="header-active-project">{activeProject.name}</span>
              )}
            </>
          )}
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
          {geminiQuotaRows.length > 0 && (
            <button
              type="button"
              className={`summary-chip quota-chip quota-agy level-${headerQuotaLevel}`}
              title={quotaTooltip}
              disabled={agyUsageLoading}
              onClick={refreshAgyQuota}
            >
              <span>G</span>
              {geminiQuotaRows
                .slice()
                .sort((a, b) => (a.shortWindow === "5h" ? -1 : b.shortWindow === "5h" ? 1 : 0))
                .map((r, idx) => {
                  const resetCountdown = formatResetCountdown(r.resetAt, quotaNowMs);
                  return (
                    <span key={`${r.family}-${r.windowLabel}`} className="quota-segment">
                      {idx > 0 && <span className="quota-sep">·</span>}
                      {r.shortWindow} {r.pctText}
                      {resetCountdown && <span className="quota-reset">({resetCountdown})</span>}
                    </span>
                  );
                })}
            </button>
          )}
          {claudeQuota && claudeQuotaSegments.length > 0 && (
            <button
              type="button"
              className={`summary-chip quota-chip quota-claude level-${claudeQuotaLevel}`}
              title={claudeQuotaTooltip}
              disabled={claudeUsageLoading}
              onClick={refreshClaudeQuota}
            >
              <span>C</span>
              {claudeQuotaSegments.map((seg, idx) => (
                <span key={seg.label} className="quota-segment">
                  {idx > 0 && <span className="quota-sep">·</span>}
                  {seg.label}
                  {seg.reset && <span className="quota-reset">({seg.reset})</span>}
                </span>
              ))}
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
                  onClose={() => setPreviewTarget(null)}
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
                    onSend={(prompt, attachments) =>
                      handleSend(activeTab.id, prompt, attachments)
                    }
                    onSteer={(prompt, attachments) =>
                      handleSend(activeTab.id, prompt, attachments, { steer: true })
                    }
                    onQueue={(prompt, attachments) =>
                      handleQueuePrompt(activeTab.id, prompt, attachments)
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
                    onRespondPermission={(msgId, reqId, decision) =>
                      handleRespondPermission(activeTab.id, msgId, reqId, decision)
                    }
                    onRebindProject={() => handleRebindProject(activeTab.id)}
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
            onTabContextMenu={(tabId, x, y) => setTabContextMenu({ tabId, x, y })}
            onReopenClosed={handleReopenClosedTab}
            onRemoveClosed={handleRemoveClosedTab}
            onClearClosed={handleClearClosedTabs}
            onOpenPastConversation={handleOpenPastConversation}
            onStopTab={handleStop}
            onUpdateDecoration={handleUpdateDecoration}
            onCompact={handleCompact}
            onHandoffTab={handleHandoffTab}
            onAskPeerReview={(id) => void handleAskPeerReview(id)}
            character={activeCharacter}
            characterScale={themeSettings.characterScale}
            harnessIconSrcs={harnessIconSrcs}
          />
        </div>
      </div>

      {tabContextMenu && (
        <div
          className="tab-context-menu"
          style={{ left: tabContextMenu.x, top: tabContextMenu.y }}
          role="menu"
          onMouseDown={(e) => e.stopPropagation()}
        >
          {(() => {
            const idx = tabs.findIndex((t) => t.id === tabContextMenu.tabId);
            const hasOthers = tabs.length > 1;
            const hasLeft = idx > 0;
            const hasRight = idx >= 0 && idx < tabs.length - 1;
            const menuTab = idx >= 0 ? tabs[idx] : null;
            const canTransfer = Boolean(menuTab?.projectId && menuTab.messages.length > 0);
            return (
              <>
                <button
                  type="button"
                  className="tab-context-item"
                  disabled={!canTransfer}
                  onClick={() => {
                    handleHandoffTab(tabContextMenu.tabId);
                    setTabContextMenu(null);
                  }}
                >
                  Hand off to New Tab
                </button>
                <button
                  type="button"
                  className="tab-context-item"
                  disabled={!canTransfer}
                  onClick={() => {
                    void handleAskPeerReview(tabContextMenu.tabId);
                    setTabContextMenu(null);
                  }}
                >
                  Ask Peer to Review
                </button>
                <div className="tab-context-sep" />
                <button
                  type="button"
                  className="tab-context-item"
                  onClick={() => {
                    handleCloseTab(tabContextMenu.tabId);
                    setTabContextMenu(null);
                  }}
                >
                  Close Session
                </button>
                <div className="tab-context-sep" />
                <button
                  type="button"
                  className="tab-context-item"
                  disabled={!hasOthers}
                  onClick={() => {
                    handleCloseOtherTabs(tabContextMenu.tabId);
                    setTabContextMenu(null);
                  }}
                >
                  Close All Other Sessions
                </button>
                <button
                  type="button"
                  className="tab-context-item"
                  disabled={!hasLeft}
                  onClick={() => {
                    handleCloseTabsToLeft(tabContextMenu.tabId);
                    setTabContextMenu(null);
                  }}
                >
                  Close Above
                </button>
                <button
                  type="button"
                  className="tab-context-item"
                  disabled={!hasRight}
                  onClick={() => {
                    handleCloseTabsToRight(tabContextMenu.tabId);
                    setTabContextMenu(null);
                  }}
                >
                  Close Below
                </button>
              </>
            );
          })()}
        </div>
      )}

      {fileContextMenu && (
        <div
          className="tab-context-menu"
          style={{ left: fileContextMenu.x, top: fileContextMenu.y }}
          role="menu"
          onMouseDown={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            className="tab-context-item"
            onClick={() => {
              void navigator.clipboard?.writeText(fileContextMenu.path).catch(() => {});
              setFileContextMenu(null);
            }}
          >
            Copy Path
          </button>
          <button
            type="button"
            className="tab-context-item"
            onClick={() => {
              const targetPath = fileContextMenu.path;
              const projPath = activeProject?.path ?? "";
              setFileContextMenu(null);
              void revealInExplorer(projPath, targetPath).catch(() => {});
            }}
          >
            Open in File Explorer
          </button>
          <div className="tab-context-sep" />
          <button
            type="button"
            className="tab-context-item"
            onClick={() => {
              handleOpenFileFromChat({ path: fileContextMenu.path });
              setFileContextMenu(null);
            }}
          >
            Open in Side Panel
          </button>
        </div>
      )}

      <ImagePopupModal
        project={activeProject}
        target={imagePopupTarget}
        onClose={() => setImagePopupTarget(null)}
        onOpenInPreview={(target) => setPreviewTarget(target)}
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
