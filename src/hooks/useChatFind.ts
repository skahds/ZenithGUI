import { useEffect, useRef, useState, type RefObject } from "react";
import type { ChatMessage } from "../types";

interface UseChatFindOptions {
  streamRef: RefObject<HTMLDivElement | null>;
  messages: ChatMessage[];
}

export function useChatFind({ streamRef, messages }: UseChatFindOptions) {
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findMatchIdx, setFindMatchIdx] = useState(0);
  const [findMatchCount, setFindMatchCount] = useState(0);
  const findInputRef = useRef<HTMLInputElement | null>(null);
  const findRangesRef = useRef<Range[]>([]);
  const prevTriggerRef = useRef({
    findOpen: false,
    findQuery: "",
    findMatchIdx: 0,
  });
  const debounceTimerRef = useRef<number | null>(null);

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

  // Clear CSS highlights on unmount
  useEffect(() => {
    return () => {
      const cssAny = CSS as unknown as {
        highlights?: Map<string, unknown>;
      };
      cssAny.highlights?.delete("chat-find");
      cssAny.highlights?.delete("chat-find-active");
    };
  }, []);

  // Recompute text matches in .chat-stream using CSS Custom Highlight API (no DOM mutation).
  // Runs immediately on query/open/index changes; debounces streaming `messages` updates.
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

    const prev = prevTriggerRef.current;
    const immediateChange =
      prev.findOpen !== findOpen ||
      prev.findQuery !== findQuery ||
      prev.findMatchIdx !== findMatchIdx;
    prevTriggerRef.current = { findOpen, findQuery, findMatchIdx };

    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }

    const needle = findOpen ? findQuery.trim().toLowerCase() : "";
    const container = streamRef.current;
    if (!needle || !container) {
      findRangesRef.current = [];
      setFindMatchCount(0);
      setFindMatchIdx(0);
      clearHighlights();
      return;
    }

    const runScan = () => {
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
    };

    if (immediateChange) {
      runScan();
    } else {
      debounceTimerRef.current = window.setTimeout(() => {
        debounceTimerRef.current = null;
        runScan();
      }, 220);
    }

    return () => {
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
    };
  }, [findOpen, findQuery, findMatchIdx, messages, streamRef]);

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

  return {
    findOpen,
    setFindOpen,
    findQuery,
    setFindQuery,
    findMatchIdx,
    setFindMatchIdx,
    findMatchCount,
    findInputRef,
    scrollToFindMatch,
    stepFindMatch,
  };
}
