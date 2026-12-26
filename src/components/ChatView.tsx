import { useEffect, useRef, useState } from "react";
import {
  APPROVAL_MODE_META,
  HARNESS_META,
  type ApprovalMode,
  type ChatMessage,
  type HarnessAvailability,
  type HarnessKind,
  type ModelOption,
  type PermissionRequestItem,
  type Project,
  type TabSession,
  type ToolCallItem,
} from "../types";
import { DecoratedAgentBadge, UiIcons } from "../icons";
import { ModelPicker } from "./ModelPicker";

interface ChatViewProps {
  tab: TabSession;
  project: Project;
  availability: Record<HarnessKind, HarnessAvailability>;
  modelsByHarness: Record<HarnessKind, ModelOption[]>;
  modelsLoading: boolean;
  onRefreshModels: () => void;
  onSend: (prompt: string) => void;
  onStop: () => void;
  onChangeHarness: (harness: HarnessKind, model: string) => void;
  onChangeApprovalMode: (mode: ApprovalMode) => void;
  onChangeAllowedTools: (tools: string) => void;
  onRespondPermission: (
    messageId: string,
    requestId: string,
    decision: "allow" | "always_allow" | "deny"
  ) => void;
  onRebindProject: () => void;
}

function renderInline(text: string): React.ReactNode[] {
  const parts = text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g);
  return parts.map((part, idx) => {
    if (part.startsWith("**") && part.endsWith("**")) {
      return <strong key={idx}>{part.slice(2, -2)}</strong>;
    }
    if (part.startsWith("`") && part.endsWith("`")) {
      return (
        <code key={idx} className="inline-code">
          {part.slice(1, -1)}
        </code>
      );
    }
    return <span key={idx}>{part}</span>;
  });
}

function renderFormattedText(text: string): React.ReactNode[] {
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

    const isQuote = line.startsWith("> ");
    const content = isQuote ? line.slice(2) : line;
    const rendered = renderInline(content);

    if (isQuote) {
      nodes.push(
        <blockquote key={i} className="md-quote">
          {rendered}
        </blockquote>
      );
    } else if (/^[-*]\s+/.test(content)) {
      nodes.push(
        <div key={i} className="md-li">
          <span className="md-bullet">•</span>
          <span>{renderInline(content.replace(/^[-*]\s+/, ""))}</span>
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

function ToolCallCard({ item }: { item: ToolCallItem }) {
  const [open, setOpen] = useState(false);

  return (
    <div className={`tool-card status-${item.status}`}>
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
}

function ThinkingCard({ text, isStreaming }: { text: string; isStreaming?: boolean }) {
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
}

function PermissionCard({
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
}

function MessageBubble({
  message,
  tab,
  onRespondPermission,
}: {
  message: ChatMessage;
  tab: TabSession;
  onRespondPermission: (
    requestId: string,
    decision: "allow" | "always_allow" | "deny"
  ) => void;
}) {
  if (message.role === "user") {
    return (
      <div className="msg-row msg-user">
        <div className="msg-bubble user-bubble">{message.content}</div>
      </div>
    );
  }

  if (message.role === "system") {
    return (
      <div className="msg-row msg-system">
        <div className="system-pill">
          <UiIcons.Compact />
          <span>{renderFormattedText(message.content)}</span>
        </div>
      </div>
    );
  }

  return (
    <div className="msg-row msg-assistant">
      <div className="msg-avatar">
        <DecoratedAgentBadge decoration={tab.decoration} size={26} />
      </div>
      <div className="msg-assistant-body">
        {message.thinking && (
          <ThinkingCard text={message.thinking} isStreaming={message.isStreaming} />
        )}
        {message.toolCalls && message.toolCalls.length > 0 && (
          <div className="tool-call-list">
            {message.toolCalls.map((tc) => (
              <ToolCallCard key={tc.id} item={tc} />
            ))}
          </div>
        )}
        {message.permissionRequests && message.permissionRequests.length > 0 && (
          <div className="perm-list">
            {message.permissionRequests.map((pr) => (
              <PermissionCard
                key={pr.requestId}
                item={pr}
                onRespond={(decision) => onRespondPermission(pr.requestId, decision)}
              />
            ))}
          </div>
        )}
        {(message.content || message.isStreaming) && (
          <div className={`assistant-text ${message.isError ? "is-error" : ""}`}>
            {renderFormattedText(message.content)}
            {message.isStreaming && <span className="stream-cursor" />}
          </div>
        )}
      </div>
    </div>
  );
}

export function ChatView({
  tab,
  project,
  availability,
  modelsByHarness,
  modelsLoading,
  onRefreshModels,
  onSend,
  onStop,
  onChangeHarness,
  onChangeApprovalMode,
  onChangeAllowedTools,
  onRespondPermission,
  onRebindProject,
}: ChatViewProps) {
  const [draft, setDraft] = useState("");
  const [toolsOpen, setToolsOpen] = useState(false);
  const endRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const isBusy = tab.status === "running" || tab.status === "compacting";

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [tab.messages]);

  function submit() {
    const trimmed = draft.trim();
    if (!trimmed || isBusy) return;
    setDraft("");
    onSend(trimmed);
    textareaRef.current?.focus();
  }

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
            <span className="session-id-chip" title="CLI Session ID">
              {tab.cliSessionId}
            </span>
          )}
        </div>
      </div>

      <div className="chat-stream">
        {tab.messages.length === 0 ? (
          <div className="chat-empty">
            <DecoratedAgentBadge decoration={tab.decoration} size={46} active />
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
              tab={tab}
              onRespondPermission={(reqId, decision) =>
                onRespondPermission(msg.id, reqId, decision)
              }
            />
          ))
        )}
        <div ref={endRef} />
      </div>

      <div className="composer-wrap">
        <div className="composer">
          <textarea
            ref={textareaRef}
            rows={2}
            placeholder={
              isBusy
                ? "Running... press Esc or click Stop"
                : `Message ${meta.label} in ${project.name}...`
            }
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape" && isBusy) {
                e.preventDefault();
                onStop();
                return;
              }
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                submit();
              }
            }}
          />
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
                <button
                  type="button"
                  className="btn btn-danger btn-sm"
                  onClick={onStop}
                >
                  <UiIcons.Stop />
                  <span>Stop</span>
                </button>
              ) : (
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={!draft.trim()}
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
