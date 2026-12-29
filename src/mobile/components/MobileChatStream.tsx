import { memo, useLayoutEffect, useMemo, useRef, useState } from "react";
import type {
  ChatMessage,
  HarnessKind,
  PermissionRequestItem,
  Project,
  TabSession,
  ToolCallItem,
} from "../../types";
import { renderFormattedText } from "../../components/MarkdownRenderer";
import { formatFullTimestamp, formatMessageTimestamp } from "../../utils/time";
import { getMobileFileUrl } from "../remoteClient";
import { basename, extractImagePaths } from "../utils";

interface MobileChatStreamProps {
  firstPending?: number;
  loading: boolean;
  unavailable: boolean;
  onRetry: () => void;
  activeTab: TabSession | null;
  activeProject: Project | null;
  token: string;
  onPermission: (
    requestId: string,
    decision: "allow" | "always_allow" | "deny",
    input: Record<string, unknown>,
    toolName?: string
  ) => void;
  onOpenLightbox: (url: string) => void;
}

const COMMAND_KEYS = ["command", "CommandLine", "cmd"] as const;
const PATH_KEYS = [
  "file_path",
  "path",
  "target_file",
  "TargetFile",
  "filename",
] as const;

function truncateText(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, maxLen)}\n… (truncated)`;
}

function getPermissionPreview(input: Record<string, unknown> | undefined): {
  preview: string | null;
  fullJson: string | null;
} {
  if (!input || typeof input !== "object") {
    return { preview: null, fullJson: null };
  }
  const keys = Object.keys(input);
  if (keys.length === 0) {
    return { preview: null, fullJson: null };
  }

  let fullJson: string | null = null;
  try {
    fullJson = truncateText(JSON.stringify(input, null, 2), 4000);
  } catch {
    fullJson = null;
  }

  for (const k of COMMAND_KEYS) {
    const val = input[k];
    if (typeof val === "string" && val.trim()) {
      return { preview: truncateText(val.trim(), 400), fullJson };
    }
  }
  for (const k of PATH_KEYS) {
    const val = input[k];
    if (typeof val === "string" && val.trim()) {
      return { preview: truncateText(val.trim(), 300), fullJson };
    }
  }
  if (fullJson) {
    const compact = fullJson.replace(/\s+/g, " ").trim();
    return { preview: compact.length > 220 ? `${compact.slice(0, 220)}…` : compact, fullJson };
  }
  return { preview: null, fullJson: null };
}

function formatToolInput(input: Record<string, unknown> | undefined): string {
  if (!input || Object.keys(input).length === 0) return "";
  try {
    return truncateText(JSON.stringify(input, null, 2), 2000);
  } catch {
    return String(input);
  }
}

const MobileTextBlock = memo(function MobileTextBlock({
  text,
}: {
  text: string;
}) {
  return <div className="m-md">{renderFormattedText(text)}</div>;
});

const MobileThinkingBlock = memo(function MobileThinkingBlock({
  text,
}: {
  text: string;
}) {
  return (
    <details className="m-thinking">
      <summary>Thinking</summary>
      <pre>{text}</pre>
    </details>
  );
});

const MobileToolDetail = memo(function MobileToolDetail({
  tool,
}: {
  tool: ToolCallItem;
}) {
  const formattedInput = useMemo(() => formatToolInput(tool.input), [tool.input]);
  const formattedOutput = useMemo(
    () => (tool.output ? truncateText(tool.output, 2000) : ""),
    [tool.output]
  );

  return (
    <div className="m-tool-detail">
      <div className="m-tool-detail-head">
        <span>{tool.name}</span>
        <span className="m-tool-detail-status">
          {tool.isError ? "error" : tool.status}
        </span>
      </div>
      {formattedInput && (
        <div className="m-tool-detail-sec">
          <div className="m-tool-detail-label">Input</div>
          <pre>{formattedInput}</pre>
        </div>
      )}
      {formattedOutput && (
        <div className="m-tool-detail-sec">
          <div className="m-tool-detail-label">Output</div>
          <pre>{formattedOutput}</pre>
        </div>
      )}
      {!formattedInput && !formattedOutput && (
        <div className="m-tool-detail-empty">No input or output recorded.</div>
      )}
    </div>
  );
});

const MobileToolGroup = memo(function MobileToolGroup({
  items,
}: {
  items: ToolCallItem[];
}) {
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const expanded = expandedId ? items.find((tc) => tc.id === expandedId) : null;

  return (
    <div className="m-tools-wrap">
      <div className="m-tools">
        {items.map((tc) => {
          const isOpen = tc.id === expandedId;
          const dotClass = tc.isError ? "error" : tc.status;
          return (
            <button
              key={tc.id}
              type="button"
              className={`m-tool-pill ${tc.isError ? "error" : ""} ${
                isOpen ? "active" : ""
              }`}
              onClick={() => setExpandedId(isOpen ? null : tc.id)}
              aria-expanded={isOpen}
            >
              <span className={`m-tool-dot ${dotClass}`} />
              <span>{tc.name}</span>
            </button>
          );
        })}
      </div>
      {expanded && <MobileToolDetail tool={expanded} />}
    </div>
  );
});

interface MobileMessageItemProps {
  msg: ChatMessage;
  harness: HarnessKind;
  token: string;
  onPermission: MobileChatStreamProps["onPermission"];
  onOpenLightbox: (url: string) => void;
}

const MobileMessageItem = memo(function MobileMessageItem({
  msg,
  harness,
  token,
  onPermission,
  onOpenLightbox,
}: MobileMessageItemProps) {
  const imgs = extractImagePaths(msg.content);
  const hasOrderedBlocks =
    msg.role === "assistant" &&
    Array.isArray(msg.blocks) &&
    msg.blocks.length > 0;

  const renderPermCard = (perm: PermissionRequestItem) => {
    const { preview, fullJson } = getPermissionPreview(perm.input);
    return (
      <div key={perm.requestId} className="m-perm-card">
        <div>
          <strong>Permission needed:</strong> {perm.toolName}
        </div>
        {perm.reason && (
          <div style={{ color: "var(--text-secondary)" }}>{perm.reason}</div>
        )}
        {preview && <pre className="m-perm-input">{preview}</pre>}
        {fullJson && fullJson !== preview && (
          <details className="m-perm-details">
            <summary>Full input</summary>
            <pre>{fullJson}</pre>
          </details>
        )}
        {perm.status === "pending" ? (
          <div className="m-perm-actions">
            <button
              className="m-btn primary"
              onClick={() =>
                onPermission(perm.requestId, "allow", perm.input, perm.toolName)
              }
            >
              Allow
            </button>
            <button
              className="m-btn"
              onClick={() =>
                onPermission(
                  perm.requestId,
                  "always_allow",
                  perm.input,
                  perm.toolName
                )
              }
            >
              Always
            </button>
            <button
              className="m-btn danger"
              onClick={() =>
                onPermission(perm.requestId, "deny", perm.input, perm.toolName)
              }
            >
              Deny
            </button>
          </div>
        ) : (
          <div style={{ color: "var(--text-muted)" }}>
            Decision: {perm.status}
          </div>
        )}
      </div>
    );
  };

  const renderOrderedBlocks = () => {
    const blocks = msg.blocks ?? [];
    const toolMap = new Map((msg.toolCalls ?? []).map((tc) => [tc.id, tc]));
    const permMap = new Map(
      (msg.permissionRequests ?? []).map((pr) => [pr.requestId, pr])
    );
    const renderedPermIds = new Set<string>();
    const nodes: React.ReactNode[] = [];
    let i = 0;

    while (i < blocks.length) {
      const b = blocks[i];
      if (b.type === "thinking") {
        nodes.push(<MobileThinkingBlock key={`think-${i}`} text={b.text} />);
        i += 1;
      } else if (b.type === "text") {
        if (b.text) {
          nodes.push(<MobileTextBlock key={`text-${i}`} text={b.text} />);
        }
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
          nodes.push(<MobileToolGroup key={`tools-${startIdx}`} items={items} />);
        }
      } else if (b.type === "permission_request") {
        const startIdx = i;
        const items: PermissionRequestItem[] = [];
        while (i < blocks.length && blocks[i].type === "permission_request") {
          const pb = blocks[i];
          if (pb.type === "permission_request") {
            const item = permMap.get(pb.requestId);
            if (item) {
              items.push(item);
              renderedPermIds.add(item.requestId);
            }
          }
          i += 1;
        }
        if (items.length > 0) {
          nodes.push(
            <div
              key={`perms-${startIdx}`}
              style={{ display: "flex", flexDirection: "column", gap: 6 }}
            >
              {items.map(renderPermCard)}
            </div>
          );
        }
      } else {
        i += 1;
      }
    }

    const unreferencedPerms = (msg.permissionRequests ?? []).filter(
      (pr) => !renderedPermIds.has(pr.requestId)
    );
    if (unreferencedPerms.length > 0) {
      nodes.push(
        <div
          key="perms-fallback"
          style={{ display: "flex", flexDirection: "column", gap: 6 }}
        >
          {unreferencedPerms.map(renderPermCard)}
        </div>
      );
    }

    return nodes;
  };

  return (
    <div className={`m-msg ${msg.role} ${msg.isError ? "error" : ""}`}>
      <div className="m-msg-role">
        <span>
          {msg.role === "user"
            ? "You"
            : msg.role === "assistant"
              ? msg.agentRole ? `${msg.agentRole} · ${msg.agentModel}` : harness
              : "System"}
        </span>
        <span className="m-msg-meta">
          {msg.isStreaming ? (
            <span style={{ color: "var(--warn)" }}>streaming…</span>
          ) : (
            (() => {
              const displayTs =
                msg.role === "assistant"
                  ? (msg.completedAt ?? msg.createdAt)
                  : msg.createdAt;
              return (
                displayTs > 0 && (
                  <time
                    className="m-msg-time"
                    dateTime={new Date(displayTs).toISOString()}
                    title={formatFullTimestamp(displayTs)}
                  >
                    {formatMessageTimestamp(displayTs)}
                  </time>
                )
              );
            })()
          )}
        </span>
      </div>

      {hasOrderedBlocks ? (
        <>
          {renderOrderedBlocks()}
          {imgs.length > 0 && (
            <div className="m-img-grid">
              {imgs.map((p) => {
                const url = getMobileFileUrl(p, token);
                return (
                  <img
                    key={p}
                    src={url}
                    alt={basename(p)}
                    className="m-img-thumb"
                    loading="lazy"
                    onClick={() => onOpenLightbox(url)}
                  />
                );
              })}
            </div>
          )}
        </>
      ) : (
        <>
          {msg.thinking && <MobileThinkingBlock text={msg.thinking} />}

          {msg.content &&
            (msg.role === "user" ? (
              <div className="m-msg-text">{msg.content}</div>
            ) : (
              <MobileTextBlock text={msg.content} />
            ))}

          {imgs.length > 0 && (
            <div className="m-img-grid">
              {imgs.map((p) => {
                const url = getMobileFileUrl(p, token);
                return (
                  <img
                    key={p}
                    src={url}
                    alt={basename(p)}
                    className="m-img-thumb"
                    loading="lazy"
                    onClick={() => onOpenLightbox(url)}
                  />
                );
              })}
            </div>
          )}

          {msg.toolCalls && msg.toolCalls.length > 0 && (
            <MobileToolGroup items={msg.toolCalls} />
          )}

          {msg.permissionRequests?.map(renderPermCard)}
        </>
      )}
    </div>
  );
});

const PAGE_SIZE = 40;

export function MobileChatStream({
  firstPending,
  loading,
  unavailable,
  onRetry,
  activeTab,
  activeProject,
  token,
  onPermission,
  onOpenLightbox,
}: MobileChatStreamProps) {
  const containerRef = useRef<HTMLElement | null>(null);
  const isNearBottomRef = useRef(true);
  const [showJumpBtn, setShowJumpBtn] = useState(false);
  // The parent keys this component by tab. Keep the start fixed as replies arrive.
  const messages = activeTab?.messages ?? [];
  const [start, setStart] = useState(() => Math.max(0, messages.length - PAGE_SIZE));
  const first = Math.min(
    start, Math.max(0, messages.length - PAGE_SIZE), firstPending ?? messages.length
  );
  const anchor = useRef<{ node: Element; top: number } | null>(null);
  const showEarlier = () => {
    const node = containerRef.current?.querySelector(".m-msg");
    if (node) anchor.current = { node, top: node.getBoundingClientRect().top };
    isNearBottomRef.current = false;
    setStart(Math.max(0, first - PAGE_SIZE));
  };

  useLayoutEffect(() => {
    // Keep revealed messages visible after a permission is answered or history shrinks.
    if (first < start) setStart(first);
    const el = containerRef.current;
    const previous = anchor.current;
    anchor.current = null;
    if (el && previous?.node.isConnected) {
      el.scrollTop += previous.node.getBoundingClientRect().top - previous.top;
      handleScroll();
    }
  }, [first, start]);

  const handleScroll = () => {
    const el = containerRef.current;
    if (!el) return;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    const near = dist < 100;
    isNearBottomRef.current = near;
    setShowJumpBtn(!near);
  };

  // Follow streaming/new messages ONLY when user is near bottom
  const lastMsg = activeTab?.messages[activeTab.messages.length - 1];
  useLayoutEffect(() => {
    if (!isNearBottomRef.current) return;
    const el = containerRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [
    activeTab?.messages.length,
    lastMsg?.content?.length,
    lastMsg?.thinking?.length,
    lastMsg?.toolCalls?.length,
    lastMsg?.permissionRequests?.length,
    lastMsg?.blocks?.length,
  ]);

  const handleJumpToBottom = () => {
    const el = containerRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    isNearBottomRef.current = true;
    setShowJumpBtn(false);
  };

  return (
    <div className="m-messages-wrap">
      <main className="m-messages" ref={containerRef} onScroll={handleScroll}>
        {loading ? (
          <div className="m-empty" role="status">Loading chats…</div>
        ) : unavailable ? (
          <div className="m-empty">
            <p>Couldn’t load chats from the desktop.</p>
            <button className="m-history-page" onClick={onRetry}>Retry</button>
          </div>
        ) : !activeTab ? (
          <div className="m-empty">
            No active chats yet. Tap <strong>+</strong> to start a session.
          </div>
        ) : activeTab.messages.length === 0 ? (
          <div className="m-empty">
            Start a message in <strong>{activeProject?.name ?? "this chat"}</strong>.
          </div>
        ) : (
          <>
            {first > 0 && (
              <button type="button" className="m-history-page" onClick={showEarlier}>
                Show {Math.min(first, PAGE_SIZE)} earlier {first === 1 ? "message" : "messages"}
              </button>
            )}
            {messages.slice(first).map((msg) => (
              <MobileMessageItem
                key={msg.id}
                msg={msg}
                harness={activeTab.harness}
                token={token}
                onPermission={onPermission}
                onOpenLightbox={onOpenLightbox}
              />
            ))}
          </>
        )}
      </main>
      {showJumpBtn && (
        <button
          type="button"
          className="m-jump-bottom"
          onClick={handleJumpToBottom}
        >
          ↓ Latest
        </button>
      )}
    </div>
  );
}
