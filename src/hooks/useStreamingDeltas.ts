import { useCallback, useEffect, useRef, type Dispatch, type SetStateAction } from "react";
import type { ChatMessage, MessageBlock, TabSession } from "../types";

export function appendMessageDelta(
  m: ChatMessage,
  kind: "text" | "thinking",
  chunk: string
): ChatMessage {
  if (!chunk) return m;
  const blocks: MessageBlock[] = m.blocks ? [...m.blocks] : [];
  const last = blocks[blocks.length - 1];
  const needsSeparator =
    kind === "text" &&
    blocks.length > 0 &&
    last?.type !== "text" &&
    Boolean(m.content) &&
    !m.content.endsWith("\n");

  if (last && last.type === kind) {
    blocks[blocks.length - 1] = { type: kind, text: last.text + chunk };
  } else {
    blocks.push({ type: kind, text: chunk });
  }

  return {
    ...m,
    blocks,
    content:
      kind === "text"
        ? m.content + (needsSeparator ? "\n\n" : "") + chunk
        : m.content,
    thinking: kind === "thinking" ? (m.thinking ?? "") + chunk : m.thinking,
  };
}

export function appendMessageBlockRef(
  m: ChatMessage,
  block:
    | { type: "tool_use"; id: string }
    | { type: "permission_request"; requestId: string }
): ChatMessage {
  const blocks: MessageBlock[] = m.blocks ? [...m.blocks] : [];
  blocks.push(block);
  return { ...m, blocks };
}

// Text may already be complete while a tool is still running.
export function finishMessage(m: ChatMessage, now: number, reason?: "(cancelled)" | "(steered)"): ChatMessage {
  const running = m.toolCalls?.some((tool) => tool.status === "running");
  if (!m.isStreaming && !running) return m;
  return {
    ...m,
    isStreaming: false,
    completedAt: m.completedAt ?? now,
    toolCalls: running
      ? m.toolCalls?.map((tool) => tool.status === "running"
          ? { ...tool, status: "done", output: tool.output ?? reason }
          : tool)
      : m.toolCalls,
  };
}

type PendingDeltaEntry = {
  messageId: string;
  segments: Array<{ kind: "text" | "thinking"; text: string }>;
};

export function useStreamingDeltas(
  setTabs: Dispatch<SetStateAction<TabSession[]>>
) {
  const pendingDeltasRef = useRef<Map<string, PendingDeltaEntry>>(new Map());
  const cancelFlushRef = useRef<(() => void) | null>(null);

  const flushPendingDeltas = useCallback(() => {
    cancelFlushRef.current?.();
    cancelFlushRef.current = null;
    const pending = pendingDeltasRef.current;
    if (pending.size === 0) return;
    const snapshot = new Map(pending);
    pending.clear();
    setTabs((prev) =>
      prev.map((t) => {
        const entry = snapshot.get(t.id);
        if (!entry) return t;
        // The streaming reply is normally last, even in very long sessions.
        let index = t.messages.length - 1;
        while (index >= 0 && t.messages[index].id !== entry.messageId) index--;
        if (index < 0) return t;
        const messages = t.messages.slice();
        for (const seg of entry.segments) {
          messages[index] = appendMessageDelta(messages[index], seg.kind, seg.text);
        }
        return { ...t, updatedAt: Date.now(), messages };
      })
    );
  }, [setTabs]);

  function queueStreamingDelta(
    tabId: string,
    messageId: string,
    kind: "text" | "thinking",
    chunk: string
  ) {
    if (!chunk) return;
    const map = pendingDeltasRef.current;
    const existing = map.get(tabId);
    if (existing && existing.messageId === messageId) {
      const last = existing.segments[existing.segments.length - 1];
      if (last && last.kind === kind) {
        last.text += chunk;
      } else {
        existing.segments.push({ kind, text: chunk });
      }
    } else {
      if (existing) flushPendingDeltas();
      map.set(tabId, {
        messageId,
        segments: [{ kind, text: chunk }],
      });
    }
    if (!cancelFlushRef.current) {
      // A minimized webview can suspend animation frames while mobile is active.
      if (document.hidden) {
        const timer = window.setTimeout(flushPendingDeltas, 200);
        cancelFlushRef.current = () => window.clearTimeout(timer);
      } else {
        const frame = window.requestAnimationFrame(flushPendingDeltas);
        cancelFlushRef.current = () => window.cancelAnimationFrame(frame);
      }
    }
  }

  useEffect(() => {
    document.addEventListener("visibilitychange", flushPendingDeltas);
    return () => {
      document.removeEventListener("visibilitychange", flushPendingDeltas);
      cancelFlushRef.current?.();
      cancelFlushRef.current = null;
    };
  }, [flushPendingDeltas]);

  return {
    flushPendingDeltas,
    queueStreamingDelta,
  };
}
