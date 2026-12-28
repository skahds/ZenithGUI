export type HarnessKind = "mock" | "agy" | "claude" | "dsh" | "codex";

export type ApprovalMode = "ask" | "plan" | "auto_edit" | "auto" | "bypass";

export const APPROVAL_MODE_META: Record<
  ApprovalMode,
  { label: string; shortLabel: string; description: string }
> = {
  ask: {
    label: "Ask (Default)",
    shortLabel: "Ask",
    description: "Prompt before edits or shell commands",
  },
  plan: {
    label: "Plan Only",
    shortLabel: "Plan",
    description: "Read-only planning without modifying files",
  },
  auto_edit: {
    label: "Auto-Edit",
    shortLabel: "Auto-Edit",
    description: "Automatically accept file edits",
  },
  auto: {
    label: "Auto",
    shortLabel: "Auto",
    description: "Automatically run edits and commands the agent deems safe",
  },
  bypass: {
    label: "Bypass Prompts",
    shortLabel: "Bypass",
    description: "Allow actions without interactive confirmation (use carefully)",
  },
};

export interface RemoteControlStatus {
  harness: HarnessKind;
  running: boolean;
  pid: number | null;
  lastLine: string | null;
  error: string | null;
}

export interface LastModelSelection {
  harness: HarnessKind;
  model: string;
}

export interface ClosedTabRecord {
  tab: TabSession;
  closedAt: number;
  projectName?: string;
}

export interface PastConversation {
  id: string;
  harness: HarnessKind;
  title: string;
  preview: string;
  projectPath: string | null;
  updatedAt: number;
  sizeBytes?: number | null;
  ageLabel?: string | null;
}

export interface TranscriptMessage {
  role: "user" | "assistant";
  content: string;
  createdAt: number;
}

export interface PersistedState {
  version: number;
  projects: Project[];
  tabs: TabSession[];
  activeTabId: string | null;
  closedTabs?: ClosedTabRecord[];
  lastSelection?: LastModelSelection | null;
  lastApprovalMode?: ApprovalMode | null;
}

export interface LocalUpdateInfo {
  repoAvailable: boolean;
  currentVersion: string;
  repoVersion: string | null;
  hasNewerVersion: boolean;
  hasNewerSources: boolean;
  hasNewerInstaller: boolean;
  scriptPath: string | null;
  summary: string;
}

export type AgentIconId =
  | "spark"
  | "terminal"
  | "orbit"
  | "shield"
  | "bolt"
  | "cpu"
  | "leaf"
  | "layers";

export type AgentFrameStyle = "none" | "ring" | "glow" | "corner";

export interface AgentDecoration {
  icon: AgentIconId;
  color: string;
  frame: AgentFrameStyle;
}

export interface Project {
  id: string;
  name: string;
  path: string;
  icon?: AgentIconId;
  color?: string;
  defaultHarness?: HarnessKind;
  defaultModel?: string;
  lastUsedAt: number;
}

export interface DiscoveredProject {
  name: string;
  path: string;
  lastUsedAt: number;
  source: string;
}

export interface UsageStats {
  inputTokens: number;
  outputTokens: number;
  contextUsed: number;
  contextLimit: number;
  costUsd: number;
}

export type NormalizedEvent =
  | { type: "init"; sessionId: string; harness: HarnessKind; model: string; cwd: string }
  | { type: "message_delta"; text: string }
  | { type: "thinking_delta"; text: string }
  | { type: "message_done"; text: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | { type: "tool_result"; id: string; name: string; output: string; isError?: boolean }
  | {
      type: "permission_request";
      requestId: string;
      toolName: string;
      input: Record<string, unknown>;
      reason?: string;
    }
  | { type: "usage"; stats: Partial<UsageStats> }
  | { type: "error"; message: string }
  | { type: "done" };

export interface PermissionRequestItem {
  requestId: string;
  toolName: string;
  input: Record<string, unknown>;
  reason?: string;
  status: "pending" | "allowed" | "always_allowed" | "denied";
}

export interface ToolCallItem {
  id: string;
  name: string;
  input: Record<string, unknown>;
  output?: string;
  status: "running" | "done" | "error";
  isError?: boolean;
}

export type MessageBlock =
  | { type: "thinking"; text: string }
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string }
  | { type: "permission_request"; requestId: string };

export interface ChatMessage {
  agentRole?: "discussor" | "executor";
  agentModel?: string;
  delegation?: DelegationDecision;
  id: string;
  role: "user" | "assistant" | "system";
  content: string;
  thinking?: string;
  createdAt: number;
  completedAt?: number;
  toolCalls?: ToolCallItem[];
  permissionRequests?: PermissionRequestItem[];
  blocks?: MessageBlock[];
  isStreaming?: boolean;
  isError?: boolean;
}

export type SessionStatus = "idle" | "running" | "compacting" | "error";

export interface DraftAttachment {
  id: string;
  name: string;
  path: string;
  mimeType: string;
  size: number;
  previewDataUrl?: string;
}

export interface QueuedPrompt {
  mode?: DelegationMode;
  id: string;
  text: string;
  attachments?: DraftAttachment[];
  createdAt: number;
}

export type DelegationMode = "auto" | "discuss" | "investigate" | "direct";

export interface DiscussorConfig extends LastModelSelection {
  effort?: string;
  cliSessionId?: string;
  usage?: UsageStats;
}

export interface DelegationDecision {
  action: "discuss" | "clarify" | "investigate" | "execute";
  originalMessage: string;
  reply: string;
  intent: string;
  context: string;
  requirements: string[];
  constraints: string[];
  assumptions: string[];
  acceptanceCriteria: string[];
}

export interface TabSession {
  delegated?: boolean;
  discussor?: DiscussorConfig;
  delegationStage?: "discussor" | "executor";
  id: string;
  title: string;
  titleLocked?: boolean;
  projectId: string | null; // null shows the Project Selector before first message
  harness: HarnessKind;
  model: string;
  effort?: string;
  approvalMode: ApprovalMode;
  allowedTools: string;
  decoration: AgentDecoration;
  messages: ChatMessage[];
  draft?: string;
  draftAttachments?: DraftAttachment[];
  queuedPrompts?: QueuedPrompt[];
  status: SessionStatus;
  usage: UsageStats;
  cliSessionId?: string;
  createdAt: number;
  updatedAt: number;
}

export interface HarnessAvailability {
  harness: HarnessKind;
  available: boolean;
  path: string | null;
  note: string;
}

export interface ModelOption {
  id: string;
  label: string;
  efforts?: string[];
}

export const HARNESS_META: Record<
  HarnessKind,
  { label: string; shortLabel: string; models: string[]; available: boolean; note: string }
> = {
  mock: {
    label: "Mock",
    shortLabel: "Mock",
    models: ["mock-echo-1", "mock-stream-fast"],
    available: true,
    note: "Simulated JSONL stream for offline UI testing",
  },
  agy: {
    label: "Antigravity (agy)",
    shortLabel: "Gemini / agy",
    models: [],
    available: true,
    note: "Local agy CLI (models fetched dynamically)",
  },
  claude: {
    label: "Claude Code",
    shortLabel: "Claude",
    models: ["sonnet", "opus", "haiku"],
    available: true,
    note: "Local claude CLI (aliases always target latest model)",
  },
  dsh: {
    label: "Kenari (dsh / OpenCode)",
    shortLabel: "Kenari",
    models: ["deepseek-v4-1-flash-1214", "qwen4-35b-a3b-uncensored"],
    available: true,
    note: "Kenari AI models via dsh / OpenCode (fallback: DeepSeek V4.1 Flash & Qwen4 Uncensored)",
  },
  codex: {
    label: "Codex",
    shortLabel: "Codex",
    models: [],
    available: true,
    note: "Local codex CLI (models fetched dynamically)",
  },
};

export const HARNESS_CONTEXT_LIMITS: Record<HarnessKind, number> = {
  mock: 128000,
  agy: 500000,
  claude: 300000,
  dsh: 1000000,
  codex: 272000,
};

export const DEFAULT_USAGE: UsageStats = {
  inputTokens: 0,
  outputTokens: 0,
  contextUsed: 0,
  contextLimit: HARNESS_CONTEXT_LIMITS.agy,
  costUsd: 0,
};

export interface DirEntryItem {
  name: string;
  path: string;
  isDir: boolean;
  size: number;
  ext: string;
}

export interface FilePreviewData {
  path: string;
  name: string;
  ext: string;
  kind: "text" | "image" | "audio" | "video" | "binary";
  mime: string;
  size: number;
  content: string | null;
  truncated: boolean;
  language: string;
  note: string | null;
}

export interface FilePreviewTarget {
  path: string;
  lineStart?: number;
  lineEnd?: number;
}

export interface GitStatusSummary {
  isRepo: boolean;
  branch: string;
  dirtyCount: number;
  aheadCount: number;
  behindCount: number;
  hasRemote: boolean;
  changedFiles: string[];
}

export interface GitActionResult {
  ok: boolean;
  summary: string;
}
