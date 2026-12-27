import { useEffect, useRef } from "react";
import type { ChatMessage, Project, TabSession } from "../../types";
import { renderFormattedText } from "../../components/MarkdownRenderer";
import { formatFullTimestamp, formatMessageTimestamp } from "../../utils/time";
import { getMobileFileUrl } from "../remoteClient";
import { basename, extractImagePaths } from "../utils";

interface MobileChatStreamProps {
  loading: boolean;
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

export function MobileChatStream({
  loading,
  activeTab,
  activeProject,
  token,
  onPermission,
  onOpenLightbox,
}: MobileChatStreamProps) {
  const messagesEndRef = useRef<HTMLDivElement | null>(null);

  // Auto-scroll to latest message (and as streaming COT/reply grows)
  const lastMsg = activeTab?.messages[activeTab.messages.length - 1];
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [
    activeTab?.id,
    activeTab?.messages.length,
    lastMsg?.content?.length,
    lastMsg?.thinking?.length,
  ]);

  return (
    <main className="m-messages">
      {loading ? (
        <div className="m-empty">Loading chats…</div>
      ) : !activeTab ? (
        <div className="m-empty">
          No active chats yet. Tap <strong>+ New</strong> to start a session.
        </div>
      ) : activeTab.messages.length === 0 ? (
        <div className="m-empty">
          Start a message in <strong>{activeProject?.name ?? "this chat"}</strong>.
        </div>
      ) : (
        activeTab.messages.map((msg) => {
          const imgs = extractImagePaths(msg.content);
          const hasOrderedBlocks =
            msg.role === "assistant" &&
            Array.isArray(msg.blocks) &&
            msg.blocks.length > 0;
          const renderPermCard = (
            perm: NonNullable<ChatMessage["permissionRequests"]>[number]
          ) => (
            <div key={perm.requestId} className="m-perm-card">
              <div>
                <strong>Permission needed:</strong> {perm.toolName}
              </div>
              {perm.reason && (
                <div style={{ color: "var(--text-secondary)" }}>{perm.reason}</div>
              )}
              {perm.status === "pending" ? (
                <div className="m-perm-actions">
                  <button
                    className="m-btn primary"
                    onClick={() =>
                      onPermission(
                        perm.requestId,
                        "allow",
                        perm.input,
                        perm.toolName
                      )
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
                      onPermission(
                        perm.requestId,
                        "deny",
                        perm.input,
                        perm.toolName
                      )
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

          const renderOrderedBlocks = () => {
            const blocks = msg.blocks ?? [];
            const toolMap = new Map((msg.toolCalls ?? []).map((tc) => [tc.id, tc]));
            const permMap = new Map(
              (msg.permissionRequests ?? []).map((pr) => [pr.requestId, pr])
            );
            const nodes: React.ReactNode[] = [];
            let i = 0;

            while (i < blocks.length) {
              const b = blocks[i];
              if (b.type === "thinking") {
                nodes.push(
                  <details className="m-thinking" key={`think-${i}`}>
                    <summary>Thinking</summary>
                    <pre>{b.text}</pre>
                  </details>
                );
                i += 1;
              } else if (b.type === "text") {
                if (b.text) {
                  nodes.push(
                    <div className="m-md" key={`text-${i}`}>
                      {renderFormattedText(b.text)}
                    </div>
                  );
                }
                i += 1;
              } else if (b.type === "tool_use") {
                const items: NonNullable<ChatMessage["toolCalls"]> = [];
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
                    <div className="m-tools" key={`tools-${startIdx}`}>
                      {items.map((tc) => (
                        <span
                          key={tc.id}
                          className={`m-tool-pill ${tc.isError ? "error" : ""}`}
                        >
                          {tc.name}
                        </span>
                      ))}
                    </div>
                  );
                }
              } else if (b.type === "permission_request") {
                const startIdx = i;
                const items: NonNullable<ChatMessage["permissionRequests"]> = [];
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

            return nodes;
          };

          return (
            <div
              key={msg.id}
              className={`m-msg ${msg.role} ${msg.isError ? "error" : ""}`}
            >
              <div className="m-msg-role">
                <span>
                  {msg.role === "user"
                    ? "You"
                    : msg.role === "assistant"
                      ? activeTab.harness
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
                  {msg.thinking && (
                    <details className="m-thinking">
                      <summary>Thinking</summary>
                      <pre>{msg.thinking}</pre>
                    </details>
                  )}

                  {msg.content &&
                    (msg.role === "user" ? (
                      <div className="m-msg-text">{msg.content}</div>
                    ) : (
                      <div className="m-md">{renderFormattedText(msg.content)}</div>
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
                    <div className="m-tools">
                      {msg.toolCalls.map((tc) => (
                        <span
                          key={tc.id}
                          className={`m-tool-pill ${tc.isError ? "error" : ""}`}
                        >
                          {tc.name}
                        </span>
                      ))}
                    </div>
                  )}

                  {msg.permissionRequests?.map(renderPermCard)}
                </>
              )}
            </div>
          );
        })
      )}
      <div ref={messagesEndRef} />
    </main>
  );
}
