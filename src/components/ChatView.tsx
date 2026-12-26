import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import {
  APPROVAL_MODE_META,
  HARNESS_META,
  type ApprovalMode,
  type ChatMessage,
  type DraftAttachment,
  type FilePreviewTarget,
  type HarnessAvailability,
  type HarnessKind,
  type ModelOption,
  type PermissionRequestItem,
  type Project,
  type TabSession,
  type ToolCallItem,
} from "../types";
import { DecoratedAgentBadge, UiIcons } from "../icons";
import { makeId } from "../store";
import { isTauriRuntime } from "../platform";
import { saveClipboardAttachment } from "../cliAdapter";
import {
  VoiceRecorder,
  buildWhisperContextPrompt,
  getWhisperStatus,
  transcribeAudio,
  type WhisperStatus,
} from "../whisper";
import { GitActions } from "./GitActions";
import { ModelPicker } from "./ModelPicker";

interface ChatViewProps {
  tab: TabSession;
  project: Project;
  availability: Record<HarnessKind, HarnessAvailability>;
  modelsByHarness: Record<HarnessKind, ModelOption[]>;
  modelsLoading: boolean;
  onRefreshModels: () => void;
  onSend: (prompt: string, attachments?: DraftAttachment[]) => void;
  onSteer: (prompt: string, attachments?: DraftAttachment[]) => void;
  onQueue: (prompt: string, attachments?: DraftAttachment[]) => void;
  onRemoveQueued: (queueId: string) => void;
  onSendQueuedNow: (queueId: string) => void;
  onStop: () => void;
  onChangeDraft: (draft: string) => void;
  onChangeDraftAttachments: (attachments: DraftAttachment[]) => void;
  onChangeHarness: (harness: HarnessKind, model: string) => void;
  onChangeApprovalMode: (mode: ApprovalMode) => void;
  onChangeAllowedTools: (tools: string) => void;
  onRespondPermission: (
    messageId: string,
    requestId: string,
    decision: "allow" | "always_allow" | "deny"
  ) => void;
  onRebindProject: () => void;
  onOpenFile?: (target: FilePreviewTarget) => void;
  customIconSrc?: string | null;
}

const KNOWN_FILE_EXTS = new Set([
  "ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs", "rs", "py", "pyw",
  "json", "jsonc", "md", "mdx", "markdown", "css", "scss", "less", "html",
  "htm", "xml", "svg", "yaml", "yml", "toml", "ini", "conf", "cfg", "env",
  "sh", "bash", "zsh", "ps1", "bat", "cmd", "sql", "go", "java", "kt", "c",
  "h", "cpp", "hpp", "cc", "lua", "txt", "log", "csv", "png", "jpg", "jpeg",
  "gif", "webp", "bmp", "ico", "avif", "mp3", "wav", "ogg", "oga", "m4a",
  "aac", "flac", "opus", "mp4", "m4v", "webm", "mov",
]);

function parseFileRef(raw: string): FilePreviewTarget | null {
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  if (/^https?:\/\//i.test(trimmed)) return null;

  let pathPart = trimmed;
  let lineStart: number | undefined;
  let lineEnd: number | undefined;

  if (pathPart.startsWith("file:///")) {
    pathPart = decodeURIComponent(pathPart.slice("file:///".length));
    // On Unix paths file:///usr/... needs leading /, on Windows file:///D:/... should not have leading /
    if (!/^[A-Za-z]:/.test(pathPart) && !pathPart.startsWith("/")) {
      pathPart = `/${pathPart}`;
    }
  }

  const hashMatch = pathPart.match(/#L(\d+)(?:-L?(\d+))?$/i);
  if (hashMatch) {
    lineStart = Number(hashMatch[1]);
    if (hashMatch[2]) lineEnd = Number(hashMatch[2]);
    pathPart = pathPart.slice(0, hashMatch.index);
  } else {
    const colonMatch = pathPart.match(/:(\d+)(?:-(\d+))?$/);
    if (colonMatch && (colonMatch.index ?? 0) > 2) {
      lineStart = Number(colonMatch[1]);
      if (colonMatch[2]) lineEnd = Number(colonMatch[2]);
      pathPart = pathPart.slice(0, colonMatch.index);
    }
  }

  if (!pathPart) return null;
  const lastDot = pathPart.lastIndexOf(".");
  const ext = lastDot >= 0 ? pathPart.slice(lastDot + 1).toLowerCase() : "";
  const hasKnownExt = KNOWN_FILE_EXTS.has(ext);
  const hasSep = pathPart.includes("/") || pathPart.includes("\\");

  if (!hasKnownExt && !hasSep) return null;
  if (hasSep && !hasKnownExt && !/^[A-Za-z]:[\\/]/.test(pathPart) && !pathPart.startsWith("./")) {
    return null;
  }

  return { path: pathPart, lineStart, lineEnd };
}

function renderInline(
  text: string,
  onOpenFile?: (target: FilePreviewTarget) => void
): React.ReactNode[] {
  const parts = text.split(/(\*\*[^*]+\*\*|\[[^\]]+\]\([^)]+\)|`[^`]+`)/g);
  return parts.map((part, idx) => {
    if (part.startsWith("**") && part.endsWith("**")) {
      return <strong key={idx}>{renderInline(part.slice(2, -2), onOpenFile)}</strong>;
    }
    const linkMatch = part.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
    if (linkMatch) {
      const [, label, href] = linkMatch;
      const fileRef = parseFileRef(href);
      if (fileRef && onOpenFile) {
        return (
          <button
            key={idx}
            type="button"
            className="chat-file-link"
            data-file-path={fileRef.path}
            title={`Preview ${fileRef.path} (right-click for options)`}
            onClick={() => onOpenFile(fileRef)}
          >
            {label}
          </button>
        );
      }
      return (
        <span key={idx} className="chat-link-text" title={href}>
          {label}
        </span>
      );
    }
    if (part.startsWith("`") && part.endsWith("`")) {
      const inner = part.slice(1, -1);
      const fileRef = parseFileRef(inner);
      if (fileRef && onOpenFile) {
        return (
          <button
            key={idx}
            type="button"
            className="inline-code inline-file-ref"
            data-file-path={fileRef.path}
            title={`Preview ${fileRef.path} (right-click for options)`}
            onClick={() => onOpenFile(fileRef)}
          >
            {inner}
          </button>
        );
      }
      return (
        <code key={idx} className="inline-code">
          {inner}
        </code>
      );
    }
    return <span key={idx}>{part}</span>;
  });
}

function renderFormattedText(
  text: string,
  onOpenFile?: (target: FilePreviewTarget) => void
): React.ReactNode[] {
  const lines = text.split("\n");
  const nodes: React.ReactNode[] = [];
  let inCode = false;
  let codeLang = "";
  let codeLines: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = line.match(/^```([\w-]*)\s*$/);
    if (fence) {
      if (!inCode) {
        inCode = true;
        codeLang = fence[1] || "";
        codeLines = [];
      } else {
        nodes.push(
          <div key={`code-${i}`} className="md-code-block">
            {codeLang && <div className="md-code-lang">{codeLang}</div>}
            <pre>
              <code>{codeLines.join("\n")}</code>
            </pre>
          </div>
        );
        inCode = false;
        codeLang = "";
        codeLines = [];
      }
      continue;
    }

    if (inCode) {
      codeLines.push(line);
      continue;
    }

    const headingMatch = line.match(/^(#{1,6})\s+(.+)$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const headingText = renderInline(headingMatch[2], onOpenFile);
      nodes.push(
        <div key={i} className={`md-heading md-h${level}`}>
          {headingText}
        </div>
      );
      continue;
    }

    if (/^---+$/.test(line.trim())) {
      nodes.push(<hr key={i} className="md-hr" />);
      continue;
    }

    const isQuote = line.startsWith("> ");
    const content = isQuote ? line.slice(2) : line;
    const rendered = renderInline(content, onOpenFile);

    const listMatch = content.match(/^(\s*)[-*]\s+(.*)$/);
    if (isQuote) {
      nodes.push(
        <blockquote key={i} className="md-quote">
          {rendered}
        </blockquote>
      );
    } else if (listMatch) {
      const indentLevel = Math.min(3, Math.floor(listMatch[1].length / 2));
      nodes.push(
        <div
          key={i}
          className="md-li"
          style={indentLevel > 0 ? { paddingLeft: 4 + indentLevel * 14 } : undefined}
        >
          <span className="md-bullet">•</span>
          <span>{renderInline(listMatch[2], onOpenFile)}</span>
        </div>
      );
    } else {
      nodes.push(
        <p key={i} className={content.trim() === "" ? "md-spacer" : "md-p"}>
          {rendered}
        </p>
      );
    }
  }

  if (inCode && codeLines.length > 0) {
    nodes.push(
      <div key="code-open" className="md-code-block">
        {codeLang && <div className="md-code-lang">{codeLang}</div>}
        <pre>
          <code>{codeLines.join("\n")}</code>
        </pre>
      </div>
    );
  }

  return nodes;
}

function extractToolFilePath(input: Record<string, unknown>): string | null {
  for (const key of ["file_path", "path", "target_file", "TargetFile", "filename"]) {
    const val = input[key];
    if (typeof val === "string" && val.trim()) {
      return val.trim();
    }
  }
  return null;
}

const ToolCallCard = memo(function ToolCallCard({
  item,
  onOpenFile,
}: {
  item: ToolCallItem;
  onOpenFile?: (target: FilePreviewTarget) => void;
}) {
  const [open, setOpen] = useState(false);
  const filePath = extractToolFilePath(item.input);

  return (
    <div className={`tool-card status-${item.status}`}>
      <div className="tool-card-header-row">
        <button
          type="button"
          className="tool-card-header"
          onClick={() => setOpen((v) => !v)}
        >
          <span className={`tool-status-dot ${item.status}`} />
          <span className="tool-name">{item.name}</span>
          <span className="tool-arg-preview">
            {Object.entries(item.input)
              .map(([k, v]) => `${k}=${String(v)}`)
              .join(" · ")}
          </span>
          <span className={`tool-chevron ${open ? "open" : ""}`}>
            <UiIcons.ChevronDown />
          </span>
        </button>
        {filePath && onOpenFile && (
          <button
            type="button"
            className="tool-preview-btn"
            data-file-path={filePath}
            title={`Preview ${filePath} (right-click for options)`}
            onClick={() => onOpenFile({ path: filePath })}
          >
            Preview
          </button>
        )}
      </div>
      <div className={`collapsible ${open ? "is-open" : ""}`}>
        <div className="collapsible-inner">
          <div className="tool-card-body">
            <div className="tool-section-label">Input</div>
            <pre>{JSON.stringify(item.input, null, 2)}</pre>
            {item.output !== undefined && (
              <>
                <div className="tool-section-label">Output</div>
                <pre>{item.output}</pre>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
});

const ThinkingCard = memo(function ThinkingCard({
  text,
  isStreaming,
}: {
  text: string;
  isStreaming?: boolean;
}) {
  const [open, setOpen] = useState(false);

  return (
    <div className="thinking-card">
      <button
        type="button"
        className="thinking-card-header"
        onClick={() => setOpen((v) => !v)}
      >
        <span className={`thinking-dot ${isStreaming ? "active" : ""}`} />
        <span className="thinking-title">Thinking</span>
        <span className="thinking-preview">
          {text.replace(/\s+/g, " ").trim().slice(0, 80)}
        </span>
        <span className={`tool-chevron ${open ? "open" : ""}`}>
          <UiIcons.ChevronDown />
        </span>
      </button>
      <div className={`collapsible ${open ? "is-open" : ""}`}>
        <div className="collapsible-inner">
          <div className="thinking-card-body">{text}</div>
        </div>
      </div>
    </div>
  );
});

const PermissionCard = memo(function PermissionCard({
  item,
  onRespond,
}: {
  item: PermissionRequestItem;
  onRespond: (decision: "allow" | "always_allow" | "deny") => void;
}) {
  return (
    <div className={`perm-card status-${item.status}`}>
      <div className="perm-header">
        <UiIcons.Shield />
        <span className="perm-title">Permission requested:</span>
        <code className="inline-code">{item.toolName}</code>
        {item.status !== "pending" && (
          <span className={`perm-status status-${item.status}`}>
            {item.status === "always_allowed"
              ? "Always allowed"
              : item.status === "allowed"
                ? "Allowed"
                : "Declined"}
          </span>
        )}
      </div>
      {item.reason && <div className="perm-reason">{item.reason}</div>}
      <pre className="perm-input">{JSON.stringify(item.input, null, 2)}</pre>
      {item.status === "pending" && (
        <div className="perm-actions">
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => onRespond("allow")}
          >
            Allow
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => onRespond("always_allow")}
          >
            Always Allow
          </button>
          <button
            type="button"
            className="btn btn-danger btn-sm"
            onClick={() => onRespond("deny")}
          >
            Decline
          </button>
        </div>
      )}
    </div>
  );
});

function parseUserMessageContent(content: string): {
  text: string;
  attachments: { kind: "image" | "file"; path: string; name: string }[];
} {
  const attachments: { kind: "image" | "file"; path: string; name: string }[] = [];
  const textLines: string[] = [];

  for (const line of content.split("\n")) {
    const match = line.match(/^\[Attached (image|file):\s*(.+)\]$/);
    if (match) {
      const kind = match[1] as "image" | "file";
      const filePath = match[2].trim();
      const name = filePath.split(/[/\\]/).pop() || filePath;
      attachments.push({ kind, path: filePath, name });
    } else {
      textLines.push(line);
    }
  }

  return {
    text: textLines.join("\n").trim(),
    attachments,
  };
}

function resolveMediaSrc(projectPath: string, filePath: string): string {
  const trimmed = filePath.trim();
  const isAbs =
    /^[A-Za-z]:[\\/]/.test(trimmed) ||
    trimmed.startsWith("\\\\") ||
    trimmed.startsWith("/");
  const fullPath = isAbs
    ? trimmed
    : projectPath
      ? `${projectPath.replace(/[\\/]+$/, "")}/${trimmed.replace(/^[\\/]+/, "")}`
      : trimmed;
  return convertFileSrc(fullPath);
}

const UserImageThumb = memo(function UserImageThumb({
  projectPath,
  filePath,
  name,
}: {
  projectPath: string;
  filePath: string;
  name: string;
}) {
  const [failed, setFailed] = useState(false);
  const directSrc = useMemo(
    () => (isTauriRuntime() ? resolveMediaSrc(projectPath, filePath) : null),
    [projectPath, filePath]
  );

  useEffect(() => {
    setFailed(false);
  }, [directSrc]);

  return (
    <span className="user-attachment-thumb-wrap">
      {directSrc && !failed ? (
        <img
          src={directSrc}
          alt={name}
          className="user-attachment-thumb"
          loading="lazy"
          decoding="async"
          onError={() => setFailed(true)}
        />
      ) : (
        <svg
          width="15"
          height="15"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.9"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <rect x="3" y="3" width="18" height="18" rx="2" />
          <circle cx="8.5" cy="8.5" r="1.5" />
          <path d="M21 15l-5-5L5 21" />
        </svg>
      )}
    </span>
  );
});

const MessageBubble = memo(function MessageBubble({
  message,
  decoration,
  projectPath,
  onRespondPermission,
  onOpenFile,
  customIconSrc = null,
}: {
  message: ChatMessage;
  decoration: TabSession["decoration"];
  projectPath: string;
  onRespondPermission: (
    messageId: string,
    requestId: string,
    decision: "allow" | "always_allow" | "deny"
  ) => void;
  onOpenFile?: (target: FilePreviewTarget) => void;
  customIconSrc?: string | null;
}) {
  const parsedUser = useMemo(
    () => (message.role === "user" ? parseUserMessageContent(message.content) : null),
    [message.role, message.content]
  );
  const formattedContent = useMemo(
    () =>
      message.role !== "user" && message.content
        ? renderFormattedText(message.content, onOpenFile)
        : null,
    [message.role, message.content, onOpenFile]
  );

  if (message.role === "user" && parsedUser) {
    return (
      <div className="msg-row msg-user">
        <div className="msg-bubble user-bubble">
          {parsedUser.text && <div className="user-bubble-text">{parsedUser.text}</div>}
          {parsedUser.attachments.length > 0 && (
            <div className="user-attachments">
              {parsedUser.attachments.map((att, idx) => (
                <button
                  key={`${att.path}-${idx}`}
                  type="button"
                  className="user-attachment-icon-btn"
                  title={`Preview ${att.path}`}
                  onClick={() => onOpenFile?.({ path: att.path })}
                >
                  {att.kind === "image" ? (
                    <UserImageThumb
                      projectPath={projectPath}
                      filePath={att.path}
                      name={att.name}
                    />
                  ) : (
                    <svg
                      width="14"
                      height="14"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.9"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                      <polyline points="14 2 14 8 20 8" />
                    </svg>
                  )}
                  <span className="user-attachment-label">
                    {att.kind === "image" ? "Image" : att.name}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    );
  }

  if (message.role === "system") {
    return (
      <div className="msg-row msg-system">
        <div className="system-pill">
          <UiIcons.Compact />
          <span>{formattedContent}</span>
        </div>
      </div>
    );
  }

  return (
    <div className="msg-row msg-assistant">
      <div className="msg-avatar">
        <DecoratedAgentBadge
          decoration={decoration}
          size={26}
          customIconSrc={customIconSrc}
        />
      </div>
      <div className="msg-assistant-body">
        {message.thinking && (
          <ThinkingCard text={message.thinking} isStreaming={message.isStreaming} />
        )}
        {message.toolCalls && message.toolCalls.length > 0 && (
          <div className="tool-call-list">
            {message.toolCalls.map((tc) => (
              <ToolCallCard key={tc.id} item={tc} onOpenFile={onOpenFile} />
            ))}
          </div>
        )}
        {message.permissionRequests && message.permissionRequests.length > 0 && (
          <div className="perm-list">
            {message.permissionRequests.map((pr) => (
              <PermissionCard
                key={pr.requestId}
                item={pr}
                onRespond={(decision) =>
                  onRespondPermission(message.id, pr.requestId, decision)
                }
              />
            ))}
          </div>
        )}
        {(message.content || message.isStreaming) && (
          <div className={`assistant-text ${message.isError ? "is-error" : ""}`}>
            {formattedContent}
            {message.isStreaming && <span className="stream-cursor" />}
          </div>
        )}
      </div>
    </div>
  );
});

function readFileAsBase64(file: File): Promise<{ base64: string; dataUrl: string }> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = typeof reader.result === "string" ? reader.result : "";
      const commaIdx = dataUrl.indexOf(",");
      const base64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : "";
      resolve({ base64, dataUrl });
    };
    reader.onerror = () => reject(reader.error ?? new Error("Failed to read file"));
    reader.readAsDataURL(file);
  });
}

export function ChatView({
  tab,
  project,
  availability,
  modelsByHarness,
  modelsLoading,
  onRefreshModels,
  onSend,
  onSteer,
  onQueue,
  onRemoveQueued,
  onSendQueuedNow,
  onStop,
  onChangeDraft,
  onChangeDraftAttachments,
  onChangeHarness,
  onChangeApprovalMode,
  onChangeAllowedTools,
  onRespondPermission,
  onRebindProject,
  onOpenFile,
  customIconSrc = null,
}: ChatViewProps) {
  const draft = tab.draft ?? "";
  const attachments = tab.draftAttachments ?? [];
  const [toolsOpen, setToolsOpen] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [attachError, setAttachError] = useState<string | null>(null);
  const [whisperStatus, setWhisperStatus] = useState<WhisperStatus | null>(null);
  const [voiceState, setVoiceState] = useState<"idle" | "recording" | "transcribing">("idle");
  const [voicePreview, setVoicePreview] = useState("");
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const [findOpen, setFindOpen] = useState(false);
  const [sessionIdExpanded, setSessionIdExpanded] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findMatchIdx, setFindMatchIdx] = useState(0);
  const [findMatchCount, setFindMatchCount] = useState(0);
  const streamRef = useRef<HTMLDivElement | null>(null);
  const endRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const findInputRef = useRef<HTMLInputElement | null>(null);
  const findRangesRef = useRef<Range[]>([]);
  const isPinnedToBottomRef = useRef(true);
  const recorderRef = useRef<VoiceRecorder | null>(null);
  const previewTimerRef = useRef<number | null>(null);
  const previewInFlightRef = useRef(false);
  const draftRef = useRef(draft);
  const isBusy = tab.status === "running" || tab.status === "compacting";

  useEffect(() => {
    draftRef.current = draft;
  }, [draft]);

  useEffect(() => {
    let cancelled = false;
    void getWhisperStatus()
      .then((status) => {
        if (!cancelled) setWhisperStatus(status);
      })
      .catch(() => {
        if (!cancelled) {
          setWhisperStatus({
            available: false,
            binaryPath: null,
            modelPath: null,
            modelName: null,
            note: "Failed to check local Whisper status.",
          });
        }
      });
    return () => {
      cancelled = true;
      if (previewTimerRef.current !== null) {
        window.clearInterval(previewTimerRef.current);
        previewTimerRef.current = null;
      }
      if (recorderRef.current) {
        void recorderRef.current.stop();
        recorderRef.current = null;
      }
    };
  }, []);

  const stopPreviewLoop = () => {
    if (previewTimerRef.current !== null) {
      window.clearInterval(previewTimerRef.current);
      previewTimerRef.current = null;
    }
  };

  const toggleVoiceRecording = async () => {
    setVoiceError(null);

    if (voiceState === "transcribing") return;

    if (voiceState === "recording") {
      stopPreviewLoop();
      const recorder = recorderRef.current;
      recorderRef.current = null;
      setVoiceState("transcribing");
      try {
        const wav = recorder ? await recorder.stop() : null;
        if (wav) {
          const contextPrompt = buildWhisperContextPrompt(
            tab.messages,
            project.name,
            draftRef.current
          );
          const text = await transcribeAudio(wav, contextPrompt);
          if (text) {
            const current = draftRef.current;
            const sep = current.trim().length === 0 ? "" : current.endsWith(" ") ? "" : " ";
            onChangeDraft(`${current}${sep}${text}`);
            requestAnimationFrame(() => textareaRef.current?.focus());
          }
        }
      } catch (err) {
        setVoiceError(err instanceof Error ? err.message : String(err));
      } finally {
        setVoicePreview("");
        setVoiceState("idle");
      }
      return;
    }

    // Start recording
    const status = whisperStatus ?? (await getWhisperStatus().catch(() => null));
    if (status) setWhisperStatus(status);
    if (!status?.available) {
      setVoiceError(
        status?.note ?? "Local whisper.cpp is not installed. Run scripts/download-whisper.ps1."
      );
      return;
    }

    const recorder = new VoiceRecorder();
    try {
      await recorder.start();
    } catch (err) {
      setVoiceError(
        err instanceof Error ? `Mic access failed: ${err.message}` : "Mic access failed."
      );
      return;
    }

    recorderRef.current = recorder;
    setVoicePreview("");
    setVoiceState("recording");

    // Live transparent preview: transcribe the rolling audio window every ~1.8s
    previewTimerRef.current = window.setInterval(() => {
      if (!recorderRef.current || previewInFlightRef.current) return;
      const wav = recorderRef.current.snapshotWavBase64(12);
      if (!wav) return;
      previewInFlightRef.current = true;
      const contextPrompt = buildWhisperContextPrompt(
        tab.messages,
        project.name,
        draftRef.current
      );
      void transcribeAudio(wav, contextPrompt)
        .then((partial) => {
          if (recorderRef.current && partial) {
            setVoicePreview(partial);
          }
        })
        .catch(() => {
          // Keep recording even if a transient preview chunk fails
        })
        .finally(() => {
          previewInFlightRef.current = false;
        });
    }, 1800);
  };

  // Open custom find bar on Ctrl+F (dispatched from App.tsx)
  useEffect(() => {
    const onOpenFind = () => {
      const sel = window.getSelection()?.toString().trim();
      if (sel && !sel.includes("\n") && sel.length <= 120) {
        setFindQuery(sel);
      }
      setFindOpen(true);
      requestAnimationFrame(() => {
        findInputRef.current?.focus();
        findInputRef.current?.select();
      });
    };
    window.addEventListener("zenith-open-find", onOpenFind);
    return () => window.removeEventListener("zenith-open-find", onOpenFind);
  }, []);

  // Recompute text matches in .chat-stream using CSS Custom Highlight API (no DOM mutation)
  useEffect(() => {
    const cssAny = CSS as unknown as {
      highlights?: Map<string, unknown>;
    };
    const HighlightCtor = (
      window as unknown as { Highlight?: new (...ranges: Range[]) => unknown }
    ).Highlight;

    const clearHighlights = () => {
      cssAny.highlights?.delete("chat-find");
      cssAny.highlights?.delete("chat-find-active");
    };

    const needle = findOpen ? findQuery.trim().toLowerCase() : "";
    const container = streamRef.current;
    if (!needle || !container) {
      findRangesRef.current = [];
      setFindMatchCount(0);
      setFindMatchIdx(0);
      clearHighlights();
      return;
    }

    const ranges: Range[] = [];
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    let node: Node | null;
    while ((node = walker.nextNode())) {
      const text = node.textContent ?? "";
      const lower = text.toLowerCase();
      let from = 0;
      while (from <= lower.length - needle.length) {
        const idx = lower.indexOf(needle, from);
        if (idx === -1) break;
        const range = document.createRange();
        range.setStart(node, idx);
        range.setEnd(node, idx + needle.length);
        ranges.push(range);
        from = idx + needle.length;
      }
    }

    findRangesRef.current = ranges;
    setFindMatchCount(ranges.length);
    const clampedIdx = ranges.length > 0 ? Math.min(findMatchIdx, ranges.length - 1) : 0;
    if (clampedIdx !== findMatchIdx) {
      setFindMatchIdx(clampedIdx);
    }

    if (cssAny.highlights && HighlightCtor) {
      if (ranges.length > 0) {
        cssAny.highlights.set("chat-find", new HighlightCtor(...ranges));
        cssAny.highlights.set(
          "chat-find-active",
          new HighlightCtor(ranges[clampedIdx])
        );
      } else {
        clearHighlights();
      }
    }

    return clearHighlights;
  }, [findOpen, findQuery, findMatchIdx, tab.messages]);

  function scrollToFindMatch(index: number) {
    const ranges = findRangesRef.current;
    const container = streamRef.current;
    if (!container || ranges.length === 0) return;
    const safeIdx = ((index % ranges.length) + ranges.length) % ranges.length;
    setFindMatchIdx(safeIdx);
    const range = ranges[safeIdx];
    const rect = range.getBoundingClientRect();
    const cRect = container.getBoundingClientRect();
    const targetTop =
      container.scrollTop + (rect.top - cRect.top) - container.clientHeight / 2 + rect.height / 2;
    container.scrollTo({ top: Math.max(0, targetTop), behavior: "smooth" });
  }

  function stepFindMatch(delta: number) {
    if (findRangesRef.current.length === 0) return;
    scrollToFindMatch(findMatchIdx + delta);
  }

  // Only auto-scroll when the user is already near the bottom of the stream.
  useEffect(() => {
    if (!isPinnedToBottomRef.current) return;
    endRef.current?.scrollIntoView({ behavior: "auto" });
  }, [tab.messages]);

  // Auto-expand textarea vertically as draft text grows.
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    const nextHeight = Math.min(Math.max(el.scrollHeight, 44), 240);
    el.style.height = `${nextHeight}px`;
  }, [draft, tab.id]);

  function handleStreamScroll() {
    const el = streamRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    isPinnedToBottomRef.current = distanceFromBottom < 64;
  }

  async function ingestFiles(files: File[]) {
    if (files.length === 0) return;
    setAttachError(null);
    const added: DraftAttachment[] = [];
    for (const file of files) {
      try {
        const { base64, dataUrl } = await readFileAsBase64(file);
        const ext = file.type.split("/")[1]?.split(";")[0] || "bin";
        const fallbackName = `pasted-${Date.now()}.${ext}`;
        const name = file.name && file.name !== "image.png" ? file.name : fallbackName;
        const savedPath = await saveClipboardAttachment(name, base64);
        const path = savedPath ?? name;
        const previewDataUrl = file.type.startsWith("image/")
          ? isTauriRuntime() && savedPath
            ? convertFileSrc(savedPath)
            : dataUrl
          : undefined;
        added.push({
          id: makeId(),
          name,
          path,
          mimeType: file.type || "application/octet-stream",
          size: file.size,
          previewDataUrl,
        });
      } catch (err) {
        setAttachError(err instanceof Error ? err.message : String(err));
      }
    }
    if (added.length > 0) {
      onChangeDraftAttachments([...attachments, ...added]);
    }
  }

  function handlePaste(e: React.ClipboardEvent<HTMLTextAreaElement>) {
    const dt = e.clipboardData;
    if (!dt) return;
    const files: File[] = [];
    if (dt.files && dt.files.length > 0) {
      for (let i = 0; i < dt.files.length; i++) {
        const f = dt.files[i];
        if (f) files.push(f);
      }
    } else if (dt.items) {
      for (let i = 0; i < dt.items.length; i++) {
        const item = dt.items[i];
        if (item.kind === "file") {
          const f = item.getAsFile();
          if (f) files.push(f);
        }
      }
    }
    if (files.length > 0) {
      e.preventDefault();
      void ingestFiles(files);
    }
  }

  function submit() {
    const trimmed = draft.trim();
    if (!trimmed && attachments.length === 0) return;
    if (tab.status === "compacting") return;
    if (tab.status === "running") {
      onSteer(trimmed, attachments);
    } else {
      onSend(trimmed, attachments);
    }
    textareaRef.current?.focus();
  }

  function queueDraft() {
    const trimmed = draft.trim();
    if (!trimmed && attachments.length === 0) return;
    if (tab.status !== "running") return;
    onQueue(trimmed, attachments);
    textareaRef.current?.focus();
  }

  const queuedPrompts = tab.queuedPrompts ?? [];

  const meta = HARNESS_META[tab.harness];
  const harnessAvail = availability[tab.harness];
  const isAvailable = harnessAvail?.available ?? meta.available;

  return (
    <div className="chat-view">
      <div className="chat-subbar">
        <button
          type="button"
          className="cwd-chip"
          onClick={onRebindProject}
          title="Change bound project directory"
        >
          <UiIcons.Folder size={13} />
          <span className="cwd-name">{project.name}</span>
          <span className="cwd-sep">/</span>
          <span className="cwd-path">{project.path}</span>
        </button>
        <div className="subbar-meta">
          <GitActions
            projectPath={project.path}
            sessionStatus={tab.status}
            harness={tab.harness}
            taskHint={tab.title}
          />
          <span className={`status-pill status-${tab.status}`}>
            <span className="status-dot" />
            {tab.status === "running"
              ? "Streaming"
              : tab.status === "compacting"
                ? "Compacting"
                : tab.status === "error"
                  ? "Error"
                  : "Ready"}
          </span>
          {tab.cliSessionId && (
            <button
              type="button"
              className={`session-id-chip ${sessionIdExpanded ? "is-expanded" : "is-collapsed"}`}
              title={
                sessionIdExpanded
                  ? `CLI Session ID: ${tab.cliSessionId} (click to collapse)`
                  : `CLI Session ID: ${tab.cliSessionId} (click to expand)`
              }
              onClick={() => setSessionIdExpanded((v) => !v)}
            >
              {sessionIdExpanded
                ? tab.cliSessionId
                : `${tab.cliSessionId.slice(0, 8)}…`}
            </button>
          )}
        </div>
      </div>

      {findOpen && (
        <div className="chat-find-bar">
          <input
            ref={findInputRef}
            type="text"
            className="chat-find-input"
            placeholder="Find in chat..."
            value={findQuery}
            onChange={(e) => {
              setFindQuery(e.target.value);
              setFindMatchIdx(0);
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                setFindOpen(false);
                textareaRef.current?.focus();
              } else if (e.key === "Enter") {
                e.preventDefault();
                stepFindMatch(e.shiftKey ? -1 : 1);
              }
            }}
          />
          <span className="chat-find-count">
            {findQuery.trim()
              ? findMatchCount > 0
                ? `${findMatchIdx + 1} / ${findMatchCount}`
                : "0 / 0"
              : ""}
          </span>
          <button
            type="button"
            className="chat-find-btn"
            title="Previous match (Shift+Enter)"
            disabled={findMatchCount === 0}
            onClick={() => stepFindMatch(-1)}
          >
            ▲
          </button>
          <button
            type="button"
            className="chat-find-btn"
            title="Next match (Enter)"
            disabled={findMatchCount === 0}
            onClick={() => stepFindMatch(1)}
          >
            ▼
          </button>
          <button
            type="button"
            className="chat-find-btn"
            title="Close (Esc)"
            onClick={() => {
              setFindOpen(false);
              textareaRef.current?.focus();
            }}
          >
            <UiIcons.Close />
          </button>
        </div>
      )}

      <div className="chat-stream" ref={streamRef} onScroll={handleStreamScroll}>
        {tab.messages.length === 0 ? (
          <div className="chat-empty">
            <DecoratedAgentBadge
              decoration={tab.decoration}
              size={46}
              active
              customIconSrc={customIconSrc}
            />
            <h3>{project.name}</h3>
            <p className="chat-empty-path">{project.path}</p>
            <div className="quick-prompts">
              {[
                "Summarize this project",
                "Review recent changes",
                "Find bugs or TODOs",
              ].map((sample) => (
                <button
                  key={sample}
                  type="button"
                  className="quick-prompt-chip"
                  onClick={() => onSend(sample)}
                >
                  {sample}
                </button>
              ))}
            </div>
          </div>
        ) : (
          tab.messages.map((msg) => (
            <MessageBubble
              key={msg.id}
              message={msg}
              decoration={tab.decoration}
              projectPath={project.path}
              onRespondPermission={onRespondPermission}
              onOpenFile={onOpenFile}
              customIconSrc={customIconSrc}
            />
          ))
        )}
        <div ref={endRef} />
      </div>

      <div className="composer-wrap">
        {queuedPrompts.length > 0 && (
          <div className="queued-prompts-bar" aria-label="Queued prompts">
            <div className="queued-prompts-header">
              <span>Queued ({queuedPrompts.length})</span>
              <span className="queued-prompts-hint">Auto-sends when current run finishes</span>
            </div>
            <div className="queued-prompts-list">
              {queuedPrompts.map((q, idx) => (
                <div key={q.id} className="queued-prompt-item">
                  <span className="queued-prompt-idx">#{idx + 1}</span>
                  <span className="queued-prompt-text" title={q.text}>
                    {q.text || `${q.attachments?.length ?? 0} attachment(s)`}
                  </span>
                  {q.attachments && q.attachments.length > 0 && (
                    <span className="queued-prompt-att">+{q.attachments.length} file</span>
                  )}
                  <button
                    type="button"
                    className="queued-prompt-btn"
                    title="Interrupt and send now (Steer)"
                    onClick={() => onSendQueuedNow(q.id)}
                  >
                    Steer
                  </button>
                  <button
                    type="button"
                    className="queued-prompt-remove"
                    title="Remove from queue"
                    onClick={() => onRemoveQueued(q.id)}
                  >
                    <UiIcons.Close />
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}
        <div
          className={`composer ${dragOver ? "drag-over" : ""}`}
          onDragOver={(e) => {
            e.preventDefault();
            setDragOver(true);
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragOver(false);
            const dropped = Array.from(e.dataTransfer.files ?? []);
            if (dropped.length > 0) {
              void ingestFiles(dropped);
            }
          }}
        >
          {attachments.length > 0 && (
            <div className="composer-attachments">
              {attachments.map((att) =>
                att.previewDataUrl ? (
                  <div key={att.id} className="attachment-tile" title={`Preview ${att.path}`}>
                    <button
                      type="button"
                      className="attachment-tile-preview"
                      onClick={() => onOpenFile?.({ path: att.path })}
                    >
                      <img
                        src={att.previewDataUrl}
                        alt={att.name}
                        className="attachment-tile-img"
                      />
                    </button>
                    <button
                      type="button"
                      className="attachment-tile-remove"
                      title="Remove attachment"
                      onClick={() =>
                        onChangeDraftAttachments(
                          attachments.filter((a) => a.id !== att.id)
                        )
                      }
                    >
                      <UiIcons.Close />
                    </button>
                  </div>
                ) : (
                  <div key={att.id} className="attachment-chip" title={att.path}>
                    <button
                      type="button"
                      className="attachment-chip-open"
                      onClick={() => onOpenFile?.({ path: att.path })}
                    >
                      <svg width={13} height={13} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                        <polyline points="14 2 14 8 20 8" />
                      </svg>
                      <span className="attachment-name">{att.name}</span>
                    </button>
                    <button
                      type="button"
                      className="attachment-remove"
                      title="Remove attachment"
                      onClick={() =>
                        onChangeDraftAttachments(
                          attachments.filter((a) => a.id !== att.id)
                        )
                      }
                    >
                      <UiIcons.Close />
                    </button>
                  </div>
                )
              )}
            </div>
          )}
          {attachError && (
            <div className="attachment-error">{attachError}</div>
          )}
          {voiceError && (
            <div className="attachment-error">{voiceError}</div>
          )}
          <div className="composer-input-row">
            <textarea
              ref={textareaRef}
              rows={1}
            placeholder={
              tab.status === "compacting"
                ? "Compacting conversation... press Esc or click Stop"
                : tab.status === "running"
                  ? "Running... Enter to steer, Ctrl+Enter or Queue to wait, Esc to stop"
                  : `Message ${meta.label} in ${project.name}... (paste or drop files/images)`
            }
            value={draft}
            onChange={(e) => onChangeDraft(e.target.value)}
            onPaste={handlePaste}
            onKeyDown={(e) => {
              if (e.key === "Escape" && isBusy) {
                e.preventDefault();
                onStop();
                return;
              }
              if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && tab.status === "running") {
                e.preventDefault();
                queueDraft();
                return;
              }
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                submit();
              }
            }}
            />
            <button
              type="button"
              className={`mic-btn composer-mic-inline ${voiceState === "recording" ? "is-recording" : ""}`}
              disabled={voiceState === "transcribing"}
              aria-label={
                voiceState === "recording"
                  ? "Stop recording and transcribe"
                  : voiceState === "transcribing"
                    ? "Transcribing audio"
                    : "Voice input (local Whisper)"
              }
              title={
                voiceState === "recording"
                  ? "Stop recording and insert transcript"
                  : voiceState === "transcribing"
                    ? "Transcribing..."
                    : whisperStatus?.available
                      ? `Dictate with local Whisper (${whisperStatus.modelName ?? "ready"})`
                      : whisperStatus?.note ?? "Dictate with local Whisper"
              }
              onClick={() => void toggleVoiceRecording()}
            >
              {voiceState === "recording" ? <UiIcons.Stop /> : <UiIcons.Mic />}
            </button>
          </div>
          {voiceState !== "idle" && (
            <div className="voice-preview-bar" aria-live="polite">
              <span
                className={`voice-preview-dot ${voiceState === "transcribing" ? "is-processing" : ""}`}
              />
              <span className="voice-preview-text">
                {voiceState === "transcribing"
                  ? voicePreview || "Finishing transcription..."
                  : voicePreview || "Listening..."}
              </span>
            </div>
          )}
          {toolsOpen && (
            <div className="allowed-tools-bar">
              <label htmlFor={`tools-${tab.id}`}>Allowed tools</label>
              <input
                id={`tools-${tab.id}`}
                type="text"
                value={tab.allowedTools}
                placeholder="e.g. Read, Edit, Bash(git status)"
                onChange={(e) => onChangeAllowedTools(e.target.value)}
              />
              {tab.allowedTools.trim() && (
                <button
                  type="button"
                  className="btn-clear-tools"
                  onClick={() => onChangeAllowedTools("")}
                >
                  Clear
                </button>
              )}
            </div>
          )}
          <div className="composer-toolbar">
            <div className="composer-selectors">
              <ModelPicker
                harness={tab.harness}
                model={tab.model}
                availability={availability}
                modelsByHarness={modelsByHarness}
                modelsLoading={modelsLoading}
                onSelect={onChangeHarness}
                onRefresh={onRefreshModels}
              />
              <select
                className={`approval-select mode-${tab.approvalMode}`}
                value={tab.approvalMode}
                aria-label="Select approval mode"
                title={APPROVAL_MODE_META[tab.approvalMode].description}
                onChange={(e) =>
                  onChangeApprovalMode(e.target.value as ApprovalMode)
                }
              >
                {(Object.keys(APPROVAL_MODE_META) as ApprovalMode[]).map(
                  (mode) => (
                    <option key={mode} value={mode}>
                      {APPROVAL_MODE_META[mode].label}
                    </option>
                  )
                )}
              </select>
              <button
                type="button"
                className={`tools-toggle-btn ${toolsOpen || tab.allowedTools.trim() ? "active" : ""}`}
                title="Configure allowed tools for this tab"
                onClick={() => setToolsOpen((v) => !v)}
              >
                <UiIcons.Shield />
                <span>
                  {tab.allowedTools.trim() ? "Tools*" : "Tools"}
                </span>
              </button>
              {!isAvailable && (
                <span className="adapter-note" title={harnessAvail?.note}>
                  {tab.harness === "codex"
                    ? "Planned adapter"
                    : "CLI not detected"}
                </span>
              )}
            </div>
            <div className="composer-actions">
              {isBusy ? (
                <>
                  {tab.status === "running" && (
                    <>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={!draft.trim() && attachments.length === 0}
                        title="Queue this message to auto-send when the current run finishes (Ctrl+Enter)"
                        onClick={queueDraft}
                      >
                        <span>Queue</span>
                      </button>
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        disabled={!draft.trim() && attachments.length === 0}
                        title="Interrupt current run and immediately send this prompt (Enter)"
                        onClick={submit}
                      >
                        <UiIcons.Send />
                        <span>Steer</span>
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    className="btn btn-danger btn-sm"
                    onClick={onStop}
                  >
                    <UiIcons.Stop />
                    <span>Stop</span>
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={!draft.trim() && attachments.length === 0}
                  onClick={submit}
                >
                  <UiIcons.Send />
                  <span>Send</span>
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
