import { invoke } from "@tauri-apps/api/core";
import { fetchKenariModels } from "./modelUtils";
import { listen } from "@tauri-apps/api/event";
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

interface CliRequest {
  tabId: string;
  project: Project;
  harness: HarnessKind;
  model: string;
  sessionId?: string;
  signal: AbortSignal;
  onEvent: (event: NormalizedEvent) => void;
}

export function runCliStream(opts: CliRequest & {
  effort?: string;
  prompt: string;
  images?: string[];
  approvalMode?: ApprovalMode;
  allowedTools?: string;
}): Promise<void> {
  return streamRequest(opts, "start_cli_run", {
    prompt: opts.prompt,
    images: opts.images ?? [],
    approvalMode: opts.approvalMode ?? "ask",
    allowedTools: opts.allowedTools?.trim() || null,
    effort: opts.effort?.trim() || null,
  });
}

export function runCliCompact(opts: CliRequest): Promise<void> {
  return streamRequest(opts, "start_cli_compact", {});
}

// A cold ACP launch may finish after Stop. Serialize starts per role until
// the cancelled launch has been cleaned up, without blocking unrelated tabs.
const pendingStarts = new Map<string, Promise<void>>();

async function streamRequest(
  { tabId, project, harness, model, sessionId, signal, onEvent }: CliRequest,
  command: "start_cli_run" | "start_cli_compact",
  extra: Record<string, unknown>
): Promise<void> {
  if (!isTauriRuntime()) throw new Error(`CLI '${harness}' requires the Tauri desktop runtime.`);
  const aborted = () => new DOMException("Aborted", "AbortError");
  if (signal.aborted) throw aborted();
  let activeRunId: string | undefined;
  const pending: CliEventPayload[] = [];
  let resolveDone!: () => void;
  const done = new Promise<void>(resolve => { resolveDone = resolve; });
  const deliver = (payload: CliEventPayload) => {
    if (signal.aborted || payload.runId !== activeRunId) return;
    onEvent(payload.event);
    if (payload.event.type === "done") resolveDone();
  };
  const unlisten = await listen<CliEventPayload>("cli-event", ({ payload }) => {
    if (payload?.tabId !== tabId || signal.aborted) return;
    if (activeRunId) deliver(payload);
    else pending.push(payload);
  });
  const onAbort = () => {
    if (activeRunId) void cancelCliRun(tabId);
    resolveDone();
  };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    const previous = pendingStarts.get(tabId);
    const start = (async () => {
      await previous?.catch(() => {});
      if (signal.aborted) throw aborted();
      const result = await invoke<StartRunResult>(command, {
        tabId, harness, model, projectPath: project.path, sessionId: sessionId ?? null, ...extra,
      });
      activeRunId = result.runId;
      if (signal.aborted) {
        await cancelCliRun(tabId);
        throw aborted();
      }
    })();
    pendingStarts.set(tabId, start);
    try {
      await start;
    } finally {
      if (pendingStarts.get(tabId) === start) pendingStarts.delete(tabId);
    }
    for (const event of pending) deliver(event);
    pending.length = 0;
    await done;
    if (signal.aborted) throw aborted();
  } finally {
    signal.removeEventListener("abort", onAbort);
    unlisten();
  }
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
