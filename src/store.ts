import {
  APPROVAL_MODE_META,
  DEFAULT_USAGE,
  HARNESS_CONTEXT_LIMITS,
  HARNESS_META,
  type ApprovalMode,
  type ClosedTabRecord,
  type HarnessKind,
  type PersistedState,
  type Project,
  type TabSession,
} from "./types";
import { invoke } from "@tauri-apps/api/core";
import { isTauriRuntime } from "./platform";
import {
  getDefaultHarness,
  getDefaultModel,
  saveLastApprovalMode,
  saveLastSelection,
} from "./utils/tabHelpers";

export {
  createNewTab,
  getDefaultApprovalMode,
  getDefaultHarness,
  getDefaultModel,
  loadLastApprovalMode,
  loadLastSelection,
  makeId,
  saveLastApprovalMode,
  saveLastSelection,
} from "./utils/tabHelpers";

const PROJECTS_KEY = "lgh.projects.v1";
const TABS_KEY = "lgh.tabs.v1";
const ACTIVE_TAB_KEY = "lgh.activeTab.v1";

export const INITIAL_PROJECTS: Project[] = [];

function normalizeTab(t: TabSession): TabSession {
  const harness: HarnessKind =
    isTauriRuntime() && t.harness === "mock" ? getDefaultHarness() : t.harness;
  const model =
    harness !== t.harness ? getDefaultModel(harness) : t.model;
  const defaultLimit = HARNESS_CONTEXT_LIMITS[harness] ?? DEFAULT_USAGE.contextLimit;
  const savedLimit = t.usage?.contextLimit;
  const contextLimit =
    !savedLimit || savedLimit === 128000 || savedLimit === 200000
      ? defaultLimit
      : savedLimit;
  return {
    ...t,
    harness,
    model,
    approvalMode: t.approvalMode ?? "ask",
    delegationStage: undefined,
    cliSessionId: t.projectId && harness === t.harness ? t.cliSessionId : undefined,
    allowedTools: t.allowedTools ?? "",
    usage: { ...DEFAULT_USAGE, ...(t.usage ?? {}), contextLimit },
    decoration: {
      icon: t.decoration?.icon ?? "spark",
      color: t.decoration?.color ?? "#2dd4bf",
      frame: t.decoration?.frame ?? "ring",
    },
    status: t.status === "running" || t.status === "compacting" ? "idle" : t.status,
    messages: Array.isArray(t.messages)
      ? t.messages.map((m) => ({ ...m, isStreaming: false }))
      : [],
    draftAttachments: Array.isArray(t.draftAttachments)
      ? t.draftAttachments.map(({ previewDataUrl: _drop, ...rest }) => rest)
      : undefined,
  };
}

export function loadProjects(): Project[] {
  try {
    const raw = localStorage.getItem(PROJECTS_KEY);
    if (!raw) return INITIAL_PROJECTS;
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed;
  } catch {
    // ignore corrupt storage
  }
  return INITIAL_PROJECTS;
}

export function saveProjects(projects: Project[]): void {
  try {
    localStorage.setItem(PROJECTS_KEY, JSON.stringify(projects));
  } catch {
    // ignore quota errors
  }
}

export function loadTabs(): TabSession[] {
  try {
    const raw = localStorage.getItem(TABS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.map((t: TabSession) => normalizeTab(t));
    }
  } catch {
    // ignore corrupt storage
  }
  return [];
}

export function saveTabs(tabs: TabSession[]): void {
  // In Tauri desktop runtime, state.json is persisted asynchronously via savePersistedState.
  // Skipping synchronous localStorage JSON.stringify(tabs) eliminates main-thread jank on every token.
  if (isTauriRuntime()) return;
  try {
    const stripped = tabs.map((t) =>
      t.draftAttachments?.some((a) => a.previewDataUrl)
        ? {
            ...t,
            draftAttachments: t.draftAttachments.map(
              ({ previewDataUrl: _drop, ...rest }) => rest
            ),
          }
        : t
    );
    localStorage.setItem(TABS_KEY, JSON.stringify(stripped));
  } catch {
    // ignore quota errors
  }
}

export function loadActiveTabId(): string | null {
  try {
    return localStorage.getItem(ACTIVE_TAB_KEY);
  } catch {
    return null;
  }
}

export function saveActiveTabId(id: string | null): void {
  try {
    if (id) localStorage.setItem(ACTIVE_TAB_KEY, id);
    else localStorage.removeItem(ACTIVE_TAB_KEY);
  } catch {
    // ignore
  }
}

const CLOSED_TABS_KEY = "lgh.closedTabs.v1";
const MAX_CLOSED_TABS = 20;
const MAX_CLOSED_TOOL_OUTPUT_CHARS = 8000;

function sanitizeClosedTab(record: ClosedTabRecord): ClosedTabRecord {
  const hasPreview = Boolean(record.tab.draftAttachments?.some((a) => a.previewDataUrl));
  const hasLongOutput = record.tab.messages.some((m) =>
    Boolean(
      m.toolCalls?.some(
        (tc) => typeof tc.output === "string" && tc.output.length > MAX_CLOSED_TOOL_OUTPUT_CHARS
      )
    )
  );
  if (!hasPreview && !hasLongOutput) return record;

  return {
    ...record,
    tab: {
      ...record.tab,
      ...(hasPreview
        ? {
            draftAttachments: record.tab.draftAttachments?.map(
              ({ previewDataUrl: _drop, ...rest }) => rest
            ),
          }
        : {}),
      ...(hasLongOutput
        ? {
            messages: record.tab.messages.map((m) => {
              const needsTrunc = m.toolCalls?.some(
                (tc) =>
                  typeof tc.output === "string" &&
                  tc.output.length > MAX_CLOSED_TOOL_OUTPUT_CHARS
              );
              if (!needsTrunc) return m;
              return {
                ...m,
                toolCalls: m.toolCalls?.map((tc) =>
                  typeof tc.output === "string" &&
                  tc.output.length > MAX_CLOSED_TOOL_OUTPUT_CHARS
                    ? {
                        ...tc,
                        output: `${tc.output.slice(0, MAX_CLOSED_TOOL_OUTPUT_CHARS)}\n… [truncated]`,
                      }
                    : tc
                ),
              };
            }),
          }
        : {}),
    },
  };
}

export function loadClosedTabs(): ClosedTabRecord[] {
  try {
    const raw = localStorage.getItem(CLOSED_TABS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed
        .filter((r): r is ClosedTabRecord => Boolean(r && r.tab && typeof r.closedAt === "number"))
        .map((r) => ({ ...r, tab: normalizeTab(r.tab) }))
        .slice(0, MAX_CLOSED_TABS);
    }
  } catch {
    // ignore corrupt storage
  }
  return [];
}

export function saveClosedTabs(closedTabs: ClosedTabRecord[]): void {
  if (isTauriRuntime()) return;
  try {
    localStorage.setItem(
      CLOSED_TABS_KEY,
      JSON.stringify(closedTabs.slice(0, MAX_CLOSED_TABS).map(sanitizeClosedTab))
    );
  } catch {
    // ignore quota errors
  }
}

export async function loadPersistedState(): Promise<PersistedState | null> {
  if (!isTauriRuntime()) return null;
  try {
    const raw = await invoke<string | null>("load_app_state");
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedState>;
    const projects = Array.isArray(parsed.projects)
      ? parsed.projects
      : INITIAL_PROJECTS;
    const tabs = Array.isArray(parsed.tabs)
      ? parsed.tabs.map((t) => normalizeTab(t))
      : [];
    const lastSelection =
      parsed.lastSelection &&
      typeof parsed.lastSelection.harness === "string" &&
      parsed.lastSelection.harness in HARNESS_META &&
      typeof parsed.lastSelection.model === "string" &&
      !(isTauriRuntime() && parsed.lastSelection.harness === "mock")
        ? parsed.lastSelection
        : null;
    if (lastSelection) {
      saveLastSelection(lastSelection);
    }
    const lastApprovalMode =
      typeof parsed.lastApprovalMode === "string" &&
      parsed.lastApprovalMode in APPROVAL_MODE_META
        ? (parsed.lastApprovalMode as ApprovalMode)
        : null;
    if (lastApprovalMode) {
      saveLastApprovalMode(lastApprovalMode);
    }
    const closedTabs = Array.isArray(parsed.closedTabs)
      ? parsed.closedTabs
          .filter((r): r is ClosedTabRecord => Boolean(r && r.tab && typeof r.closedAt === "number"))
          .map((r) => ({ ...r, tab: normalizeTab(r.tab) }))
          .slice(0, MAX_CLOSED_TABS)
      : [];
    return {
      version: parsed.version ?? 1,
      projects,
      tabs,
      activeTabId: typeof parsed.activeTabId === "string" ? parsed.activeTabId : null,
      closedTabs,
      lastSelection,
      lastApprovalMode,
    };
  } catch {
    return null;
  }
}

export async function savePersistedState(state: PersistedState): Promise<void> {
  if (!isTauriRuntime()) return;
  try {
    const sanitized: PersistedState = {
      ...state,
      tabs: state.tabs.map((t) =>
        t.draftAttachments?.some((a) => a.previewDataUrl)
          ? {
              ...t,
              draftAttachments: t.draftAttachments.map(
                ({ previewDataUrl: _drop, ...rest }) => rest
              ),
            }
          : t
      ),
      closedTabs: (state.closedTabs ?? [])
        .slice(0, MAX_CLOSED_TABS)
        .map(sanitizeClosedTab),
    };
    await invoke("save_app_state", { json: JSON.stringify(sanitized) });
  } catch {
    // ignore disk save errors
  }
}
