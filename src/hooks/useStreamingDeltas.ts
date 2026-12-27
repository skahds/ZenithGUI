import { useEffect, useRef, type Dispatch, type SetStateAction } from "react";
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

type PendingDeltaEntry = {
  messageId: string;
  segments: Array<{ kind: "text" | "thinking"; text: string }>;
};

export function useStreamingDeltas(
  setTabs: Dispatch<SetStateAction<TabSession[]>>
) {
  const pendingDeltasRef = useRef<Map<string, PendingDeltaEntry>>(new Map());
  const flushRafRef = useRef<number | null>(null);

  function flushPendingDeltas() {
    if (flushRafRef.current !== null) {
      window.cancelAnimationFrame(flushRafRef.current);
      flushRafRef.current = null;
    }
    const pending = pendingDeltasRef.current;
    if (pending.size === 0) return;
    const snapshot = new Map(pending);
    pending.clear();
    setTabs((prev) =>
      prev.map((t) => {
        const entry = snapshot.get(t.id);
        if (!entry) return t;
        return {
          ...t,
          updatedAt: Date.now(),
          messages: t.messages.map((m) => {
            if (m.id !== entry.messageId) return m;
            let next = m;
            for (const seg of entry.segments) {
              next = appendMessageDelta(next, seg.kind, seg.text);
            }
            return next;
          }),
        };
      })
    );
  }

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
      map.set(tabId, {
        messageId,
        segments: [{ kind, text: chunk }],
      });
    }
    if (flushRafRef.current === null) {
      flushRafRef.current = window.requestAnimationFrame(() => {
        flushPendingDeltas();
      });
    }
  }

  useEffect(() => {
    return () => {
      if (flushRafRef.current !== null) {
        window.cancelAnimationFrame(flushRafRef.current);
        flushRafRef.current = null;
      }
    };
  }, []);

  return {
    flushPendingDeltas,
    queueStreamingDelta,
  };
}
