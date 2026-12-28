import {
  forwardRef,
  memo,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import type {
  ChatMessage,
  FilePreviewTarget,
  PermissionRequestItem,
  Project,
  TabSession,
  ToolCallItem,
} from "../types";
import { DecoratedAgentBadge, UiIcons } from "../icons";
import { isTauriRuntime } from "../platform";
import { formatFullTimestamp, formatMessageTimestamp } from "../utils/time";
import { CopyButton, renderFormattedText } from "./MarkdownRenderer";

function extractToolFilePath(input: Record<string, unknown>): string | null {
  for (const key of ["file_path", "path", "target_file", "TargetFile", "filename"]) {
    const val = input[key];
    if (typeof val === "string" && val.trim()) {
      return val.trim();
    }
  }
  return null;
}

function extractToolCommand(input: Record<string, unknown>): string | null {
  for (const key of ["command", "CommandLine", "cmd"]) {
    const val = input[key];
    if (typeof val === "string" && val.trim()) {
      return val.trim();
    }
  }
  return null;
}

function formatToolArgPreview(input: Record<string, unknown>): string {
  const MAX_TOTAL = 160;
  const MAX_VAL = 80;
  const parts: string[] = [];
  let totalLen = 0;

  for (const [k, v] of Object.entries(input)) {
    let strVal: string;
    if (typeof v === "string") {
      strVal = v.length > MAX_VAL ? `${v.slice(0, MAX_VAL)}…` : v;
    } else if (v === null || typeof v !== "object") {
      const s = String(v);
      strVal = s.length > MAX_VAL ? `${s.slice(0, MAX_VAL)}…` : s;
    } else {
      strVal = Array.isArray(v) ? `[${v.length}]` : "{…}";
    }
    const part = `${k}=${strVal}`;
    const sepLen = parts.length > 0 ? 3 : 0;
    if (parts.length > 0 && totalLen + sepLen + part.length > MAX_TOTAL) {
      const remaining = MAX_TOTAL - totalLen - sepLen;
      parts.push(remaining > 4 ? `${part.slice(0, remaining)}…` : "…");
      break;
    }
    if (parts.length === 0 && part.length > MAX_TOTAL) {
      parts.push(`${part.slice(0, MAX_TOTAL)}…`);
      break;
    }
    parts.push(part);
    totalLen += sepLen + part.length;
  }

  return parts.join(" · ");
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
  const command = extractToolCommand(item.input);
  const argPreview = useMemo(() => formatToolArgPreview(item.input), [item.input]);
  const formattedInput = useMemo(
    () => (open ? JSON.stringify(item.input, null, 2) : null),
    [open, item.input]
  );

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
          <span className="tool-arg-preview">{argPreview}</span>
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
        {open && (
          <div className="collapsible-inner">
            <div className="tool-card-body">
              <div className="tool-section-row">
                <div className="tool-section-label">Input</div>
                {command && (
                  <CopyButton
                    text={command}
                    label="Copy cmd"
                    copiedLabel="Copied"
                    title="Copy command"
                  />
                )}
              </div>
              <pre>{formattedInput}</pre>
              {item.output !== undefined && (
                <>
                  <div className="tool-section-label">Output</div>
                  <pre>{item.output}</pre>
                </>
              )}
            </div>
          </div>
        )}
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
          {text.slice(0, 600).replace(/\s+/g, " ").trim()}
        </span>
        <span className={`tool-chevron ${open ? "open" : ""}`}>
          <UiIcons.ChevronDown />
        </span>
      </button>
      <div className={`collapsible ${open ? "is-open" : ""}`}>
        {open && (
          <div className="collapsible-inner">
            <div className="thinking-card-body">{text}</div>
          </div>
        )}
      </div>
    </div>
  );
});

function formatPermissionPreview(input: Record<string, unknown>): {
  kind: "command" | "path" | "json";
  summary: string | null;
  hasExtra: boolean;
} {
  const keys = Object.keys(input);
  for (const key of ["command", "CommandLine", "cmd"]) {
    const val = input[key];
    if (typeof val === "string" && val.trim()) {
      return { kind: "command", summary: val.trim(), hasExtra: keys.length > 1 };
    }
  }
  const filePath = extractToolFilePath(input);
  if (filePath) {
    return { kind: "path", summary: filePath, hasExtra: keys.length > 1 };
  }
  return { kind: "json", summary: null, hasExtra: keys.length > 0 };
}

const PermissionCard = memo(function PermissionCard({
  item,
  onRespond,
}: {
  item: PermissionRequestItem;
  onRespond: (decision: "allow" | "always_allow" | "deny") => void;
}) {
  const preview = useMemo(() => formatPermissionPreview(item.input), [item.input]);
  const [showDetails, setShowDetails] = useState(
    () => preview.kind === "json" && item.status === "pending"
  );
  const isPending = item.status === "pending";
  const hasInput = Object.keys(item.input).length > 0;
  const formattedInput = useMemo(
    () => (showDetails ? JSON.stringify(item.input, null, 2) : null),
    [showDetails, item.input]
  );
  const statusLabel =
    item.status === "always_allowed"
      ? "Always allowed"
      : item.status === "allowed"
        ? "Allowed"
        : item.status === "denied"
          ? "Declined"
          : "Waiting for approval";

  return (
    <div className={`perm-card status-${item.status}`}>
      <div className="perm-header">
        <span className="perm-icon-badge" aria-hidden="true">
          <UiIcons.Shield />
        </span>
        <div className="perm-heading">
          <span className="perm-title">
            {isPending ? "Permission required" : "Permission"}
          </span>
          <code className="perm-tool-chip">{item.toolName}</code>
        </div>
        <span className={`perm-status-pill status-${item.status}`}>
          {isPending && <span className="perm-pulse-dot" aria-hidden="true" />}
          {statusLabel}
        </span>
      </div>

      {item.reason && <div className="perm-reason">{item.reason}</div>}

      {preview.summary && (
        <div className={`perm-summary-box is-${preview.kind}`}>
          {preview.kind === "command" && (
            <span className="perm-summary-prefix" aria-hidden="true">
              $
            </span>
          )}
          <code className="perm-summary-text">{preview.summary}</code>
          {preview.kind === "command" && (
            <CopyButton
              text={preview.summary}
              title="Copy command"
              className="md-code-copy-btn perm-copy-btn"
            />
          )}
        </div>
      )}

      {hasInput && (preview.kind === "json" || preview.hasExtra || !isPending) && (
        <div className="perm-details-wrap">
          <button
            type="button"
            className="perm-details-toggle"
            onClick={() => setShowDetails((v) => !v)}
          >
            <span className={`tool-chevron ${showDetails ? "open" : ""}`}>
              <UiIcons.ChevronDown />
            </span>
            <span>{showDetails ? "Hide parameters" : "View parameters"}</span>
          </button>
          <div className={`collapsible ${showDetails ? "is-open" : ""}`}>
            {showDetails && (
              <div className="collapsible-inner">
                <pre className="perm-input">{formattedInput}</pre>
              </div>
            )}
          </div>
        </div>
      )}

      {isPending && (
        <div className="perm-actions">
          <button
            type="button"
            className="perm-btn perm-btn-allow"
            onClick={() => onRespond("allow")}
          >
            Allow once
          </button>
          <button
            type="button"
            className="perm-btn perm-btn-always"
            onClick={() => onRespond("always_allow")}
          >
            Always allow
          </button>
          <button
            type="button"
            className="perm-btn perm-btn-deny"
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

const AssistantTextBlock = memo(function AssistantTextBlock({
  text,
  isError,
  showCursor,
  onOpenFile,
}: {
  text: string;
  isError?: boolean;
  showCursor?: boolean;
  onOpenFile?: (target: FilePreviewTarget) => void;
}) {
  const formatted = useMemo(
    () => (text ? renderFormattedText(text, onOpenFile) : null),
    [text, onOpenFile]
  );
  return (
    <div className={`assistant-text ${isError ? "is-error" : ""}`}>
      {formatted}
      {showCursor && <span className="stream-cursor" />}
    </div>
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
  const hasOrderedBlocks =
    message.role === "assistant" &&
    Array.isArray(message.blocks) &&
    message.blocks.length > 0;
  const shouldFormatContent =
    Boolean(message.content) &&
    (message.role === "system" || (message.role !== "user" && !hasOrderedBlocks));
  const formattedContent = useMemo(
    () => (shouldFormatContent ? renderFormattedText(message.content, onOpenFile) : null),
    [shouldFormatContent, message.content, onOpenFile]
  );
  const displayTs =
    message.role === "assistant"
      ? (message.completedAt ?? message.createdAt)
      : message.createdAt;
  const timeLabel = useMemo(() => formatMessageTimestamp(displayTs), [displayTs]);
  const fullTimeTitle = useMemo(() => formatFullTimestamp(displayTs), [displayTs]);

  if (message.role === "user" && parsedUser) {
    return (
      <div className="msg-row msg-user">
        <div className="msg-user-col">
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
          {timeLabel && (
            <time
              className="msg-timestamp msg-timestamp-user"
              dateTime={new Date(message.createdAt).toISOString()}
              title={fullTimeTitle}
            >
              {timeLabel}
            </time>
          )}
        </div>
      </div>
    );
  }

  if (message.role === "system") {
    return (
      <div className="msg-row msg-system">
        <div className="system-pill" title={fullTimeTitle || undefined}>
          <UiIcons.Compact />
          <span>{formattedContent}</span>
        </div>
      </div>
    );
  }

  const renderOrderedBlocks = () => {
    const blocks = message.blocks ?? [];
    const toolMap = new Map((message.toolCalls ?? []).map((tc) => [tc.id, tc]));
    const permMap = new Map(
      (message.permissionRequests ?? []).map((pr) => [pr.requestId, pr])
    );
    const nodes: ReactNode[] = [];
    const lastIdx = blocks.length - 1;
    let i = 0;

    while (i < blocks.length) {
      const b = blocks[i];
      if (b.type === "thinking") {
        nodes.push(
          <ThinkingCard
            key={`think-${i}`}
            text={b.text}
            isStreaming={message.isStreaming && i === lastIdx}
          />
        );
        i += 1;
      } else if (b.type === "text") {
        nodes.push(
          <AssistantTextBlock
            key={`text-${i}`}
            text={b.text}
            isError={message.isError && i === lastIdx}
            showCursor={Boolean(message.isStreaming && i === lastIdx)}
            onOpenFile={onOpenFile}
          />
        );
        i += 1;
      } else if (b.type === "tool_use") {
        const items: ToolCallItem[] = [];
        const startIdx = i;
        while (i < blocks.length && blocks[i].type === "tool_use") {
          const tb = blocks[i];
          if (tb.type === "tool_use") {
            const item = toolMap.get(tb.id);
            if (item) items.push(item);
          }
          i += 1;
        }
        if (items.length > 0) {
          nodes.push(
            <div className="tool-call-list" key={`tools-${startIdx}`}>
              {items.map((tc) => (
                <ToolCallCard key={tc.id} item={tc} onOpenFile={onOpenFile} />
              ))}
            </div>
          );
        }
      } else if (b.type === "permission_request") {
        const items: PermissionRequestItem[] = [];
        const startIdx = i;
        while (i < blocks.length && blocks[i].type === "permission_request") {
          const pb = blocks[i];
          if (pb.type === "permission_request") {
            const item = permMap.get(pb.requestId);
            if (item) items.push(item);
          }
          i += 1;
        }
        if (items.length > 0) {
          nodes.push(
            <div className="perm-list" key={`perms-${startIdx}`}>
              {items.map((pr) => (
                <PermissionCard
                  key={pr.requestId}
                  item={pr}
                  onRespond={(decision) =>
                    onRespondPermission(message.id, pr.requestId, decision)
                  }
                />
              ))}
            </div>
          );
        }
      } else {
        i += 1;
      }
    }

    if (message.isStreaming && blocks[lastIdx]?.type !== "text") {
      nodes.push(
        <div className="assistant-text" key="stream-tail">
          <span className="stream-cursor" />
        </div>
      );
    }

    return nodes;
  };

  return (
    <div className={`msg-row msg-assistant${message.isStreaming ? " is-streaming" : ""}`}>
      <div className="msg-avatar">
        <DecoratedAgentBadge
          decoration={decoration}
          size={26}
          customIconSrc={customIconSrc}
        />
      </div>
      <div className="msg-assistant-body">
        {hasOrderedBlocks ? (
          renderOrderedBlocks()
        ) : (
          <>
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
          </>
        )}
        {timeLabel && !message.isStreaming && (
          <time
            className="msg-timestamp msg-timestamp-assistant"
            dateTime={new Date(displayTs).toISOString()}
            title={fullTimeTitle}
          >
            {timeLabel}
          </time>
        )}
      </div>
    </div>
  );
});

export interface ChatMessageListHandle {
  scrollToBottom: () => void;
}

interface ScrollAnchor {
  element: HTMLElement;
  offsetFromTop: number;
  ratio: number;
  wasAtTop: boolean;
}

const ANCHOR_BLOCK_SELECTOR =
  ".md-p, .md-heading, .md-li, .md-code-block, .md-table-wrap, .md-quote, .md-alert, .tool-card, .thinking-card, .perm-card, .user-bubble, .system-pill";

function findScrollAnchor(container: HTMLElement): ScrollAnchor | null {
  if (container.scrollTop <= 1) {
    return {
      element: container,
      offsetFromTop: 0,
      ratio: 0,
      wasAtTop: true,
    };
  }

  const cTop = container.getBoundingClientRect().top;
  const children = container.children;
  let activeRow: HTMLElement | null = null;
  for (let i = 0; i < children.length; i += 1) {
    const child = children[i] as HTMLElement;
    if (!child.classList?.contains("msg-row")) continue;
    if (child.getBoundingClientRect().bottom > cTop + 1) {
      activeRow = child;
      break;
    }
  }
  if (!activeRow) return null;

  let target: HTMLElement = activeRow;
  const blocks = activeRow.querySelectorAll<HTMLElement>(ANCHOR_BLOCK_SELECTOR);
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i];
    const rect = block.getBoundingClientRect();
    if (rect.height === 0) continue;
    if (rect.bottom > cTop + 1) {
      target = block;
      break;
    }
  }

  const tRect = target.getBoundingClientRect();
  const offsetFromTop = tRect.top - cTop;
  const ratio =
    offsetFromTop < 0 && tRect.height > 0
      ? Math.min(1, Math.max(0, -offsetFromTop / tRect.height))
      : 0;

  return {
    element: target,
    offsetFromTop,
    ratio,
    wasAtTop: false,
  };
}

function applyScrollAnchor(container: HTMLElement, anchor: ScrollAnchor | null) {
  if (!anchor) return;
  if (anchor.wasAtTop) {
    container.scrollTop = 0;
    return;
  }
  if (!container.contains(anchor.element)) return;

  const cTop = container.getBoundingClientRect().top;
  const tRect = anchor.element.getBoundingClientRect();
  const desiredOffset =
    anchor.offsetFromTop < 0 && tRect.height > 0
      ? -(anchor.ratio * tRect.height)
      : anchor.offsetFromTop;
  const delta = tRect.top - cTop - desiredOffset;
  if (Math.abs(delta) > 0.5) {
    container.scrollTop = Math.max(0, container.scrollTop + delta);
  }
}

interface ChatMessageListProps {
  streamRef: RefObject<HTMLDivElement | null>;
  messages: ChatMessage[];
  decoration: TabSession["decoration"];
  project: Project;
  onSend: (prompt: string) => void;
  onRespondPermission: (
    messageId: string,
    requestId: string,
    decision: "allow" | "always_allow" | "deny"
  ) => void;
  onOpenFile?: (target: FilePreviewTarget) => void;
  onShowScrollBottomChange: (show: boolean) => void;
  customIconSrc?: string | null;
}

export const ChatMessageList = forwardRef<ChatMessageListHandle, ChatMessageListProps>(
  function ChatMessageList(
    {
      streamRef,
      messages,
      decoration,
      project,
      onSend,
      onRespondPermission,
      onOpenFile,
      onShowScrollBottomChange,
      customIconSrc = null,
    },
    ref
  ) {
    const endRef = useRef<HTMLDivElement | null>(null);
    const isPinnedToBottomRef = useRef(true);
    const anchorRef = useRef<ScrollAnchor | null>(null);
    const isAdjustingScrollRef = useRef(false);
    const adjustRafRef = useRef<number | null>(null);
    const scrollAnchorRafRef = useRef<number | null>(null);

    // Only auto-scroll when the user is already near the bottom of the stream.
    useEffect(() => {
      if (!isPinnedToBottomRef.current) return;
      const el = streamRef.current;
      if (el) {
        el.scrollTop = el.scrollHeight;
      }
    }, [messages, streamRef]);

    useEffect(() => {
      return () => {
        if (scrollAnchorRafRef.current !== null) {
          window.cancelAnimationFrame(scrollAnchorRafRef.current);
          scrollAnchorRafRef.current = null;
        }
      };
    }, []);

    // Preserve the user's reading position when the chat stream resizes
    // (e.g. opening, closing, or resizing the file preview pane or sidebars).
    useEffect(() => {
      const el = streamRef.current;
      if (!el || typeof ResizeObserver === "undefined") return;
      let lastWidth = el.clientWidth;

      const observer = new ResizeObserver(() => {
        const nextWidth = el.clientWidth;
        if (nextWidth === lastWidth) return;
        lastWidth = nextWidth;

        isAdjustingScrollRef.current = true;
        if (isPinnedToBottomRef.current) {
          el.scrollTop = el.scrollHeight;
        } else {
          applyScrollAnchor(el, anchorRef.current);
        }

        if (adjustRafRef.current !== null) {
          window.cancelAnimationFrame(adjustRafRef.current);
        }
        adjustRafRef.current = window.requestAnimationFrame(() => {
          adjustRafRef.current = null;
          isAdjustingScrollRef.current = false;
        });
      });

      observer.observe(el);
      return () => {
        observer.disconnect();
        if (adjustRafRef.current !== null) {
          window.cancelAnimationFrame(adjustRafRef.current);
          adjustRafRef.current = null;
        }
      };
    }, [streamRef]);

    function handleStreamScroll() {
      const el = streamRef.current;
      if (!el || isAdjustingScrollRef.current) return;
      const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
      const pinned = distanceFromBottom < 64;
      isPinnedToBottomRef.current = pinned;
      onShowScrollBottomChange(!pinned && el.scrollHeight > el.clientHeight + 120);
      if (pinned) {
        if (scrollAnchorRafRef.current !== null) {
          window.cancelAnimationFrame(scrollAnchorRafRef.current);
          scrollAnchorRafRef.current = null;
        }
        anchorRef.current = null;
        return;
      }
      if (scrollAnchorRafRef.current !== null) return;
      scrollAnchorRafRef.current = window.requestAnimationFrame(() => {
        scrollAnchorRafRef.current = null;
        const curr = streamRef.current;
        if (!curr || isPinnedToBottomRef.current) return;
        anchorRef.current = findScrollAnchor(curr);
      });
    }

    function scrollToBottom() {
      isPinnedToBottomRef.current = true;
      anchorRef.current = null;
      onShowScrollBottomChange(false);
      endRef.current?.scrollIntoView({ behavior: "smooth" });
    }

    useImperativeHandle(ref, () => ({ scrollToBottom }));

    return (
      <div className="chat-stream" ref={streamRef} onScroll={handleStreamScroll}>
        {messages.length === 0 ? (
          <div className="chat-empty">
            <DecoratedAgentBadge
              decoration={decoration}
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
          messages.map((msg) => (
            <MessageBubble
              key={msg.id}
              message={msg}
              decoration={decoration}
              projectPath={project.path}
              onRespondPermission={onRespondPermission}
              onOpenFile={onOpenFile}
              customIconSrc={customIconSrc}
            />
          ))
        )}
        <div ref={endRef} />
      </div>
    );
  }
);
