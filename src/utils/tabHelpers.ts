import {
  APPROVAL_MODE_META,
  DEFAULT_USAGE,
  HARNESS_CONTEXT_LIMITS,
  HARNESS_META,
  type AgentDecoration,
  type AgentIconId,
  type ApprovalMode,
  type HarnessKind,
  type LastModelSelection,
  type Project,
  type TabSession,
} from "../types";

const LAST_SELECTION_KEY = "lgh.lastSelection.v1";
const LAST_APPROVAL_MODE_KEY = "lgh.lastApprovalMode.v1";

const DEFAULT_AGENT_COLORS = [
  "#2dd4bf",
  "#818cf8",
  "#38bdf8",
  "#fbbf24",
  "#fb7185",
  "#34d399",
  "#c084fc",
];

function isTauriEnv(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export function makeId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`;
}

export function loadLastSelection(): LastModelSelection | null {
  try {
    const raw = localStorage.getItem(LAST_SELECTION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<LastModelSelection>;
    if (
      typeof parsed.harness === "string" &&
      parsed.harness in HARNESS_META &&
      typeof parsed.model === "string"
    ) {
      if (isTauriEnv() && parsed.harness === "mock") return null;
      return { harness: parsed.harness as HarnessKind, model: parsed.model };
    }
  } catch {
    // ignore corrupt storage
  }
  return null;
}

export function saveLastSelection(sel: LastModelSelection | null): void {
  try {
    if (!sel || (isTauriEnv() && sel.harness === "mock")) return;
    localStorage.setItem(LAST_SELECTION_KEY, JSON.stringify(sel));
  } catch {
    // ignore quota errors
  }
}

export function getDefaultHarness(): HarnessKind {
  const saved = loadLastSelection();
  if (saved && !(isTauriEnv() && saved.harness === "mock")) {
    return saved.harness;
  }
  return isTauriEnv() ? "agy" : "mock";
}

export function getDefaultModel(harness: HarnessKind = getDefaultHarness()): string {
  const saved = loadLastSelection();
  if (saved && saved.harness === harness && saved.model.trim()) {
    return saved.model;
  }
  return HARNESS_META[harness].models[0] ?? "";
}

export function loadLastApprovalMode(): ApprovalMode | null {
  try {
    const raw = localStorage.getItem(LAST_APPROVAL_MODE_KEY);
    if (raw && raw in APPROVAL_MODE_META) {
      return raw as ApprovalMode;
    }
  } catch {
    // ignore corrupt storage
  }
  return null;
}

export function saveLastApprovalMode(mode: ApprovalMode | null): void {
  try {
    if (!mode) return;
    localStorage.setItem(LAST_APPROVAL_MODE_KEY, mode);
  } catch {
    // ignore quota errors
  }
}

export function getDefaultApprovalMode(): ApprovalMode {
  return loadLastApprovalMode() ?? "ask";
}

export function createNewTab(options?: {
  project?: Project;
  harness?: HarnessKind;
  model?: string;
  effort?: string;
  approvalMode?: ApprovalMode;
  allowedTools?: string;
  title?: string;
  decoration?: Partial<AgentDecoration>;
  index?: number;
}): TabSession {
  const idx = options?.index ?? 0;
  const palette = DEFAULT_AGENT_COLORS[idx % DEFAULT_AGENT_COLORS.length];
  const defaultIcons: AgentIconId[] = [
    "spark",
    "terminal",
    "orbit",
    "bolt",
    "cpu",
    "shield",
  ];
  const project = options?.project ?? null;
  const harness = options?.harness ?? project?.defaultHarness ?? getDefaultHarness();
  const model = options?.model ?? project?.defaultModel ?? getDefaultModel(harness);
  const now = Date.now();

  return {
    id: makeId(),
    title: options?.title ?? (project ? project.name : "New Chat"),
    projectId: project ? project.id : null,
    harness,
    model,
    ...(options?.effort ? { effort: options.effort } : {}),
    approvalMode: options?.approvalMode ?? getDefaultApprovalMode(),
    allowedTools: options?.allowedTools ?? "",
    decoration: {
      icon: options?.decoration?.icon ?? project?.icon ?? defaultIcons[idx % defaultIcons.length],
      color: options?.decoration?.color ?? project?.color ?? palette,
      frame: options?.decoration?.frame ?? "ring",
    },
    messages: [],
    status: "idle",
    usage: { ...DEFAULT_USAGE, contextLimit: HARNESS_CONTEXT_LIMITS[harness] },
    createdAt: now,
    updatedAt: now,
  };
}
