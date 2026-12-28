import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { isTauriRuntime } from "./platform";
import type {
  ApprovalMode,
  DirEntryItem,
  DiscoveredProject,
  FilePreviewData,
  GitActionResult,
  GitStatusSummary,
  HarnessAvailability,
  HarnessKind,
  LocalUpdateInfo,
  ModelOption,
  NormalizedEvent,
  PastConversation,
  Project,
  RemoteControlStatus,
  TranscriptMessage,
} from "./types";

interface CliEventPayload {
  tabId: string;
  runId: string;
  event: NormalizedEvent;
}

interface StartRunResult {
  runId: string;
}

export async function detectHarnesses(): Promise<HarnessAvailability[]> {
  if (!isTauriRuntime()) {
    return [
      {
        harness: "mock",
        available: true,
        path: "builtin",
        note: "Simulated JSONL stream (browser preview)",
      },
      {
        harness: "agy",
        available: false,
        path: null,
        note: "Run inside Tauri desktop app to invoke agy",
      },
      {
        harness: "claude",
        available: false,
        path: null,
        note: "Run inside Tauri desktop app to invoke claude",
      },
      {
        harness: "dsh",
        available: false,
        path: null,
        note: "Run inside Tauri desktop app to invoke dsh",
      },
      {
        harness: "codex",
        available: false,
        path: null,
        note: "Run inside Tauri desktop app to invoke codex",
      },
    ];
  }
  return invoke<HarnessAvailability[]>("detect_harnesses");
}

const KENARI_FALLBACK_MODELS: ModelOption[] = [
  { id: "deepseek-v4-1-flash-1214", label: "deepseek-v4-1-flash-1214" },
  { id: "qwen4-35b-a3b-uncensored", label: "qwen4-35b-a3b-uncensored" },
];

async function fetchKenariModels(): Promise<ModelOption[]> {
  try {
    const res = await fetch("https://kenari.id/v1/models");
    if (!res.ok) return KENARI_FALLBACK_MODELS;
    const payload = (await res.json()) as {
      data?: Array<{ id?: string; name?: string }>;
    };
    const seen = new Set<string>();
    const list: ModelOption[] = [];
    for (const entry of payload.data ?? []) {
      const id = typeof entry?.id === "string" ? entry.id.trim() : "";
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const label =
        typeof entry?.name === "string" && entry.name.trim()
          ? entry.name.trim()
          : id;
      list.push({ id, label });
    }
    for (const fb of KENARI_FALLBACK_MODELS) {
      if (!seen.has(fb.id)) {
        list.push(fb);
        seen.add(fb.id);
      }
    }
    return list.length > 0 ? list : KENARI_FALLBACK_MODELS;
  } catch {
    return KENARI_FALLBACK_MODELS;
  }
}

export async function fetchHarnessModels(
  harness: HarnessKind
): Promise<ModelOption[] | null> {
  if (harness === "dsh") {
    return fetchKenariModels();
  }
  if (
    !isTauriRuntime() ||
    (harness !== "agy" && harness !== "claude" && harness !== "codex")
  )
    return null;
  try {
    const models = await invoke<ModelOption[]>("list_harness_models", { harness });
    return Array.isArray(models) && models.length > 0 ? models : null;
  } catch {
    return null;
  }
}

export async function fetchHarnessAccountUsage(
  harness: HarnessKind
): Promise<string | null> {
  if (
    !isTauriRuntime() ||
    (harness !== "agy" && harness !== "claude" && harness !== "codex")
  ) {
    return null;
  }
  try {
    return await invoke<string>("get_harness_usage", { harness });
  } catch {
    return null;
  }
}

export async function respondPermission(opts: {
  tabId: string;
  harness: HarnessKind;
  requestId: string;
  decision: "allow" | "always_allow" | "deny";
  input: Record<string, unknown>;
  toolName?: string;
}): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke("respond_permission", {
    tabId: opts.tabId,
    harness: opts.harness,
    requestId: opts.requestId,
    decision: opts.decision,
    input: opts.input,
    toolName: opts.toolName ?? null,
  });
}

export async function cancelCliRun(tabId: string): Promise<void> {
  if (!isTauriRuntime()) return;
  try {
    await invoke<boolean>("cancel_cli_run", { tabId });
  } catch {
    // ignore cancel failures when process already exited
  }
}

export async function closeCliTab(tabId: string): Promise<void> {
  if (!isTauriRuntime()) return;
  try {
    await invoke("close_cli_tab", { tabId });
  } catch {
    // ignore close failures when no warm subprocess exists
  }
}

export async function saveClipboardAttachment(
  filename: string,
  dataBase64: string
): Promise<string | null> {
  if (!isTauriRuntime()) return null;
  return invoke<string>("save_clipboard_attachment", {
    filename,
    dataBase64,
  });
}

export async function fetchRemoteControlStatus(): Promise<
  RemoteControlStatus[]
> {
  if (!isTauriRuntime()) {
    return [
      { harness: "agy", running: false, pid: null, lastLine: null, error: null },
      { harness: "claude", running: false, pid: null, lastLine: null, error: null },
    ];
  }
  return invoke<RemoteControlStatus[]>("get_remote_control_status");
}

export async function startRemoteControl(
  harness: HarnessKind,
  projectPath?: string | null
): Promise<RemoteControlStatus> {
  if (!isTauriRuntime()) {
    throw new Error("Remote Control requires the Tauri desktop runtime.");
  }
  return invoke<RemoteControlStatus>("start_remote_control", {
    harness,
    projectPath: projectPath ?? null,
  });
}

export async function stopRemoteControl(harness: HarnessKind): Promise<boolean> {
  if (!isTauriRuntime()) return false;
  return invoke<boolean>("stop_remote_control", { harness });
}

export async function checkLocalUpdate(): Promise<LocalUpdateInfo | null> {
  if (!isTauriRuntime()) return null;
  try {
    return await invoke<LocalUpdateInfo>("check_local_update");
  } catch {
    return null;
  }
}

export async function fetchGitStatus(
  projectPath: string
): Promise<GitStatusSummary | null> {
  if (!isTauriRuntime()) return null;
  try {
    return await invoke<GitStatusSummary>("git_status_summary", { projectPath });
  } catch {
    return null;
  }
}

export async function commitAllGit(
  projectPath: string,
  message: string
): Promise<GitActionResult> {
  if (!isTauriRuntime()) {
    throw new Error("Git actions require the Tauri desktop runtime.");
  }
  return invoke<GitActionResult>("git_commit_all", { projectPath, message });
}

export async function pushGit(projectPath: string): Promise<GitActionResult> {
  if (!isTauriRuntime()) {
    throw new Error("Git actions require the Tauri desktop runtime.");
  }
  return invoke<GitActionResult>("git_push", { projectPath });
}

export async function generateCommitMessage(
  projectPath: string,
  preferredHarness?: HarnessKind,
  taskHint?: string
): Promise<string> {
  if (!isTauriRuntime()) {
    throw new Error("AI commit summary requires the Tauri desktop runtime.");
  }
  return invoke<string>("git_generate_commit_message", {
    projectPath,
    preferredHarness: preferredHarness ?? null,
    taskHint: taskHint ?? null,
  });
}

export async function fetchGitDiffSummary(
  projectPath: string,
  maxChars = 6000
): Promise<string> {
  if (!isTauriRuntime()) return "";
  try {
    return await invoke<string>("git_diff_summary", { projectPath, maxChars });
  } catch {
    return "";
  }
}

export async function generateSessionTitle(
  projectPath: string,
  preferredHarness: HarnessKind,
  userPrompt: string
): Promise<string | null> {
  if (!isTauriRuntime() || preferredHarness === "mock") return null;
  try {
    const title = await invoke<string>("generate_session_title", {
      projectPath,
      preferredHarness,
      userPrompt,
    });
    return title && title.trim() ? title.trim() : null;
  } catch {
    return null;
  }
}

export async function runLocalUpdate(): Promise<void> {
  if (!isTauriRuntime()) {
    throw new Error("Local updater requires the Tauri desktop runtime.");
  }
  await invoke("run_local_update");
}

export async function discoverLocalProjects(): Promise<DiscoveredProject[]> {
  if (!isTauriRuntime()) {
    return [];
  }
  try {
    return await invoke<DiscoveredProject[]>("discover_local_projects");
  } catch {
    return [];
  }
}

export async function runCliStream(opts: {
  tabId: string;
  project: Project;
  harness: HarnessKind;
  model: string;
  effort?: string;
  prompt: string;
  sessionId?: string;
  approvalMode?: ApprovalMode;
  allowedTools?: string;
  signal: AbortSignal;
  onEvent: (event: NormalizedEvent) => void;
}): Promise<void> {
  const {
    tabId,
    project,
    harness,
    model,
    effort,
    prompt,
    sessionId,
    approvalMode,
    allowedTools,
    signal,
    onEvent,
  } = opts;

  if (!isTauriRuntime()) {
    throw new Error(
      `Real CLI adapter '${harness}' requires the Tauri desktop runtime.`
    );
  }

  let unlisten: UnlistenFn | null = null;
  let activeRunId: string | null = null;
  let pendingEvents: CliEventPayload[] = [];
  let settled = false;

  const donePromise = new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      signal.removeEventListener("abort", onAbort);
      if (unlisten) {
        unlisten();
        unlisten = null;
      }
      pendingEvents = [];
    };

    const handlePayload = (payload: CliEventPayload) => {
      if (settled) return;
      onEvent(payload.event);
      if (payload.event.type === "done") {
        settled = true;
        cleanup();
        resolve();
      }
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      void cancelCliRun(tabId);
      cleanup();
      reject(new DOMException("Aborted", "AbortError"));
    };

    signal.addEventListener("abort", onAbort, { once: true });

    listen<CliEventPayload>("cli-event", (msg) => {
      const payload = msg.payload;
      if (!payload || payload.tabId !== tabId || settled) return;
      if (!activeRunId) {
        pendingEvents.push(payload);
        return;
      }
      if (payload.runId !== activeRunId) return;
      handlePayload(payload);
    })
      .then((fn) => {
        unlisten = fn;
        return invoke<StartRunResult>("start_cli_run", {
          tabId,
          harness,
          model,
          projectPath: project.path,
          prompt,
          sessionId: sessionId ?? null,
          approvalMode: approvalMode ?? "ask",
          allowedTools: allowedTools?.trim() ? allowedTools.trim() : null,
          effort: effort?.trim() ? effort.trim() : null,
        });
      })
      .then((res) => {
        activeRunId = res.runId;
        if (signal.aborted && !settled) {
          onAbort();
          return;
        }
        const buffered = pendingEvents.filter((p) => p.runId === activeRunId);
        pendingEvents = [];
        for (const payload of buffered) {
          handlePayload(payload);
          if (settled) break;
        }
      })
      .catch((err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err instanceof Error ? err : new Error(String(err)));
      });
  });

  await donePromise;
}

export async function runCliCompact(opts: {
  tabId: string;
  project: Project;
  harness: HarnessKind;
  model: string;
  sessionId?: string;
  signal: AbortSignal;
  onEvent: (event: NormalizedEvent) => void;
}): Promise<void> {
  const { tabId, project, harness, model, sessionId, signal, onEvent } = opts;

  if (!isTauriRuntime()) {
    throw new Error(
      `Real CLI compaction for '${harness}' requires the Tauri desktop runtime.`
    );
  }

  let unlisten: UnlistenFn | null = null;
  let activeRunId: string | null = null;
  let pendingEvents: CliEventPayload[] = [];
  let settled = false;

  const donePromise = new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      signal.removeEventListener("abort", onAbort);
      if (unlisten) {
        unlisten();
        unlisten = null;
      }
      pendingEvents = [];
    };

    const handlePayload = (payload: CliEventPayload) => {
      if (settled) return;
      onEvent(payload.event);
      if (payload.event.type === "done") {
        settled = true;
        cleanup();
        resolve();
      }
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      void cancelCliRun(tabId);
      cleanup();
      reject(new DOMException("Aborted", "AbortError"));
    };

    signal.addEventListener("abort", onAbort, { once: true });

    listen<CliEventPayload>("cli-event", (msg) => {
      const payload = msg.payload;
      if (!payload || payload.tabId !== tabId || settled) return;
      if (!activeRunId) {
        pendingEvents.push(payload);
        return;
      }
      if (payload.runId !== activeRunId) return;
      handlePayload(payload);
    })
      .then((fn) => {
        unlisten = fn;
        return invoke<StartRunResult>("start_cli_compact", {
          tabId,
          harness,
          model,
          projectPath: project.path,
          sessionId: sessionId ?? null,
        });
      })
      .then((res) => {
        activeRunId = res.runId;
        if (signal.aborted && !settled) {
          onAbort();
          return;
        }
        const buffered = pendingEvents.filter((p) => p.runId === activeRunId);
        pendingEvents = [];
        for (const payload of buffered) {
          handlePayload(payload);
          if (settled) break;
        }
      })
      .catch((err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err instanceof Error ? err : new Error(String(err)));
      });
  });

  await donePromise;
}

export async function listProjectDir(
  projectPath: string,
  dirPath?: string
): Promise<DirEntryItem[]> {
  if (!isTauriRuntime()) {
    return [];
  }
  return invoke<DirEntryItem[]>("list_project_dir", {
    projectPath,
    dirPath: dirPath ?? null,
  });
}

export async function readFilePreview(
  projectPath: string,
  filePath: string
): Promise<FilePreviewData> {
  if (!isTauriRuntime()) {
    throw new Error("File preview requires the ZenithGUI desktop app.");
  }
  return invoke<FilePreviewData>("read_file_preview", {
    projectPath,
    filePath,
  });
}

export async function createProjectFile(
  projectPath: string,
  parentDir: string | null,
  name: string
): Promise<string> {
  if (!isTauriRuntime()) {
    throw new Error("Creating files requires the ZenithGUI desktop app.");
  }
  return invoke<string>("create_project_file", {
    projectPath,
    parentDir,
    name,
  });
}

export async function createProjectDir(
  projectPath: string,
  parentDir: string | null,
  name: string
): Promise<string> {
  if (!isTauriRuntime()) {
    throw new Error("Creating folders requires the ZenithGUI desktop app.");
  }
  return invoke<string>("create_project_dir", {
    projectPath,
    parentDir,
    name,
  });
}

export async function writeProjectFile(
  projectPath: string,
  filePath: string,
  content: string
): Promise<number> {
  if (!isTauriRuntime()) {
    throw new Error("Saving files requires the ZenithGUI desktop app.");
  }
  return invoke<number>("write_project_file", {
    projectPath,
    filePath,
    content,
  });
}

export async function renameProjectEntry(
  projectPath: string,
  entryPath: string,
  newName: string
): Promise<string> {
  if (!isTauriRuntime()) {
    throw new Error("Renaming files requires the ZenithGUI desktop app.");
  }
  return invoke<string>("rename_project_entry", {
    projectPath,
    entryPath,
    newName,
  });
}

export async function moveProjectEntry(
  projectPath: string,
  sourcePath: string,
  targetDir: string
): Promise<string> {
  if (!isTauriRuntime()) {
    throw new Error("Moving files requires the ZenithGUI desktop app.");
  }
  return invoke<string>("move_project_entry", {
    projectPath,
    sourcePath,
    targetDir,
  });
}

export async function copyProjectEntry(
  projectPath: string,
  sourcePath: string,
  targetDir: string
): Promise<string> {
  if (!isTauriRuntime()) {
    throw new Error("Copying files requires the ZenithGUI desktop app.");
  }
  return invoke<string>("copy_project_entry", {
    projectPath,
    sourcePath,
    targetDir,
  });
}

export async function deleteProjectEntry(
  projectPath: string,
  entryPath: string
): Promise<void> {
  if (!isTauriRuntime()) {
    throw new Error("Deleting files requires the ZenithGUI desktop app.");
  }
  await invoke("delete_project_entry", {
    projectPath,
    entryPath,
  });
}

export async function revealInExplorer(
  projectPath: string,
  filePath: string
): Promise<void> {
  if (!isTauriRuntime()) {
    throw new Error("Opening File Explorer requires the ZenithGUI desktop app.");
  }
  await invoke("reveal_in_explorer", {
    projectPath,
    filePath,
  });
}

export async function openExternalUrl(url: string): Promise<void> {
  const trimmed = url.trim();
  if (!/^(https?:\/\/|mailto:)/i.test(trimmed)) return;
  if (!isTauriRuntime()) {
    window.open(trimmed, "_blank", "noopener,noreferrer");
    return;
  }
  await invoke("open_external_url", { url: trimmed });
}

export async function listPastConversations(opts?: {
  projectPath?: string | null;
  harness?: "all" | "agy" | "claude";
  limit?: number;
}): Promise<PastConversation[]> {
  if (!isTauriRuntime()) return [];
  try {
    return await invoke<PastConversation[]>("list_past_conversations", {
      projectPath: opts?.projectPath ?? null,
      harness: opts?.harness ?? "all",
      limit: opts?.limit ?? 30,
    });
  } catch {
    return [];
  }
}

export async function loadClaudeTranscript(
  sessionId: string,
  projectPath?: string | null
): Promise<TranscriptMessage[]> {
  if (!isTauriRuntime()) return [];
  try {
    return await invoke<TranscriptMessage[]>("load_claude_transcript", {
      sessionId,
      projectPath: projectPath ?? null,
    });
  } catch {
    return [];
  }
}
