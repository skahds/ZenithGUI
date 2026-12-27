import type {
  ApprovalMode,
  DiscoveredProject,
  GitActionResult,
  GitStatusSummary,
  HarnessAvailability,
  HarnessKind,
  ModelOption,
  NormalizedEvent,
  PastConversation,
  PersistedState,
  TranscriptMessage,
} from "../types";
import type { ThemePalette } from "../themes";

const TOKEN_KEY = "zenith.mobile.token.v1";

export function isMobileMode(): boolean {
  if (typeof window === "undefined") return false;
  if ("__TAURI_INTERNALS__" in window) return false;
  const params = new URLSearchParams(window.location.search);
  if (params.has("mobile") || params.has("token")) return true;
  if (localStorage.getItem(TOKEN_KEY)) return true;
  return window.innerWidth <= 900;
}

export function captureTokenFromUrl(): string {
  const params = new URLSearchParams(window.location.search);
  const urlToken = params.get("token")?.trim();
  if (urlToken) {
    try {
      localStorage.setItem(TOKEN_KEY, urlToken);
    } catch {
      // ignore storage errors
    }
    params.delete("token");
    const nextSearch = params.toString();
    const nextUrl = `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ""}${window.location.hash}`;
    try {
      window.history.replaceState({}, "", nextUrl);
    } catch {
      // ignore
    }
    return urlToken;
  }
  try {
    return localStorage.getItem(TOKEN_KEY) ?? "";
  } catch {
    return "";
  }
}

export function saveMobileToken(token: string): void {
  try {
    localStorage.setItem(TOKEN_KEY, token.trim());
  } catch {
    // ignore
  }
}

export function clearMobileToken(): void {
  try {
    localStorage.removeItem(TOKEN_KEY);
  } catch {
    // ignore
  }
}

export function getMobileFileUrl(filePath: string, token: string): string {
  const params = new URLSearchParams({ path: filePath, token });
  return `/api/file?${params.toString()}`;
}

export class UnauthorizedError extends Error {
  constructor() {
    super("Invalid or expired pairing token.");
    this.name = "UnauthorizedError";
  }
}

async function apiFetch<T>(
  path: string,
  token: string,
  init?: RequestInit
): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
      ...(init?.headers ?? {}),
    },
  });
  if (res.status === 401) {
    throw new UnauthorizedError();
  }
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!res.ok) {
    const msg =
      data && typeof data === "object" && "error" in data
        ? String((data as { error: unknown }).error)
        : `Request failed (${res.status})`;
    throw new Error(msg);
  }
  return data as T;
}

export const mobileApi = {
  ping: (token: string) => apiFetch<{ ok: boolean }>("/api/ping", token),

  getTheme: (token: string) =>
    apiFetch<{ palette: ThemePalette | null }>("/api/theme", token),

  getState: (token: string) =>
    apiFetch<PersistedState | null>("/api/state", token),

  saveState: (token: string, state: PersistedState, opts?: { closeTabId?: string }) => {
    const qs = opts?.closeTabId
      ? `?closeTabId=${encodeURIComponent(opts.closeTabId)}`
      : "";
    return apiFetch<{ ok: boolean; state?: PersistedState | null }>(
      `/api/state${qs}`,
      token,
      {
        method: "POST",
        body: JSON.stringify(state),
      }
    );
  },

  getHarnesses: (token: string) =>
    apiFetch<HarnessAvailability[]>("/api/harnesses", token),

  getModels: (token: string, harness: HarnessKind) =>
    apiFetch<ModelOption[]>(
      `/api/models?harness=${encodeURIComponent(harness)}`,
      token
    ),

  discoverProjects: (token: string) =>
    apiFetch<DiscoveredProject[]>("/api/projects/discover", token),

  ensureProject: (token: string, path: string) =>
    apiFetch<{ path: string }>("/api/projects/ensure", token, {
      method: "POST",
      body: JSON.stringify({ path }),
    }),

  startRun: (
    token: string,
    payload: {
      tabId: string;
      harness: HarnessKind;
      model: string;
      projectPath: string;
      prompt: string;
      sessionId?: string | null;
      approvalMode?: ApprovalMode;
      allowedTools?: string | null;
    }
  ) =>
    apiFetch<{ runId: string }>("/api/runs/start", token, {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  startCompact: (
    token: string,
    payload: {
      tabId: string;
      harness: HarnessKind;
      model: string;
      projectPath: string;
      sessionId?: string | null;
    }
  ) =>
    apiFetch<{ runId: string }>("/api/runs/compact", token, {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  cancelRun: (token: string, tabId: string) =>
    apiFetch<{ cancelled: boolean }>("/api/runs/cancel", token, {
      method: "POST",
      body: JSON.stringify({ tabId }),
    }),

  respondPermission: (
    token: string,
    payload: {
      tabId: string;
      harness: HarnessKind;
      requestId: string;
      decision: "allow" | "always_allow" | "deny";
      input: Record<string, unknown>;
      toolName?: string;
    }
  ) =>
    apiFetch<{ ok: boolean }>("/api/runs/permission", token, {
      method: "POST",
      body: JSON.stringify(payload),
    }),

  listHistory: (
    token: string,
    opts?: { projectPath?: string | null; harness?: string; limit?: number }
  ) => {
    const params = new URLSearchParams();
    if (opts?.projectPath) params.set("projectPath", opts.projectPath);
    if (opts?.harness) params.set("harness", opts.harness);
    if (opts?.limit) params.set("limit", String(opts.limit));
    return apiFetch<PastConversation[]>(
      `/api/history?${params.toString()}`,
      token
    );
  },

  loadTranscript: (
    token: string,
    sessionId: string,
    projectPath?: string | null
  ) => {
    const params = new URLSearchParams({ sessionId });
    if (projectPath) params.set("projectPath", projectPath);
    return apiFetch<TranscriptMessage[]>(
      `/api/history/transcript?${params.toString()}`,
      token
    );
  },

  gitStatus: (token: string, projectPath: string) =>
    apiFetch<GitStatusSummary>(
      `/api/git/status?projectPath=${encodeURIComponent(projectPath)}`,
      token
    ),

  gitGenerateMessage: (
    token: string,
    projectPath: string,
    preferredHarness?: HarnessKind
  ) =>
    apiFetch<{ message: string }>("/api/git/commit-message", token, {
      method: "POST",
      body: JSON.stringify({
        projectPath,
        preferredHarness: preferredHarness ?? null,
      }),
    }),

  gitCommitAll: (token: string, projectPath: string, message: string) =>
    apiFetch<GitActionResult>("/api/git/commit", token, {
      method: "POST",
      body: JSON.stringify({ projectPath, message }),
    }),

  gitPush: (token: string, projectPath: string) =>
    apiFetch<GitActionResult>("/api/git/push", token, {
      method: "POST",
      body: JSON.stringify({ projectPath }),
    }),

  uploadAttachment: (token: string, filename: string, dataBase64: string) =>
    apiFetch<{ path: string }>("/api/attachments", token, {
      method: "POST",
      body: JSON.stringify({ filename, dataBase64 }),
    }),
};

export interface MobileCliEventPayload {
  tabId: string;
  runId: string;
  event: NormalizedEvent;
}

export interface MobilePermissionResolvedPayload {
  tabId: string;
  requestId: string;
  decision: "allow" | "always_allow" | "deny";
  status: "allowed" | "always_allowed" | "denied";
  toolName?: string | null;
}

export function subscribeMobileEvents(
  token: string,
  handlers: {
    onCliEvent: (payload: MobileCliEventPayload) => void;
    onStateUpdated: (state: PersistedState) => void;
    onThemeUpdated: (palette: ThemePalette | null) => void;
    onPermissionResolved?: (payload: MobilePermissionResolvedPayload) => void;
    onStatusChange?: (connected: boolean) => void;
  }
): () => void {
  const es = new EventSource(`/api/events?token=${encodeURIComponent(token)}`);

  es.onopen = () => handlers.onStatusChange?.(true);
  es.onerror = () => handlers.onStatusChange?.(false);

  es.addEventListener("cli-event", (ev) => {
    try {
      const payload = JSON.parse((ev as MessageEvent).data) as MobileCliEventPayload;
      handlers.onCliEvent(payload);
    } catch {
      // ignore malformed frames
    }
  });

  es.addEventListener("state-updated", (ev) => {
    try {
      const state = JSON.parse((ev as MessageEvent).data) as PersistedState;
      handlers.onStateUpdated(state);
    } catch {
      // ignore malformed frames
    }
  });

  es.addEventListener("permission-resolved", (ev) => {
    try {
      const payload = JSON.parse(
        (ev as MessageEvent).data
      ) as MobilePermissionResolvedPayload;
      handlers.onPermissionResolved?.(payload);
    } catch {
      // ignore malformed frames
    }
  });

  es.addEventListener("theme-updated", (ev) => {
    try {
      const data = JSON.parse((ev as MessageEvent).data) as {
        palette: ThemePalette | null;
      };
      handlers.onThemeUpdated(data.palette ?? null);
    } catch {
      // ignore malformed frames
    }
  });

  return () => es.close();
}
