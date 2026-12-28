import { memo, useMemo, useRef, useState } from "react";
import {
  HARNESS_META,
  type AgentDecoration,
  type ClosedTabRecord,
  type PastConversation,
  type Project,
  type TabSession,
  type ToolCallItem,
} from "../types";
import { DecoratedAgentBadge, UiIcons } from "../icons";
import { DecorationPicker } from "./DecorationPicker";
import { HistoryPopover } from "./HistoryPopover";
import { SidebarCharacter } from "./SidebarCharacter";
import type { ThemeCharacter } from "../themes";

interface RightSidebarProps {
  tabs: TabSession[];
  activeTab: TabSession | null;
  activeProject: Project | null;
  projectsById: Record<string, Project>;
  closedTabs: ClosedTabRecord[];
  onSelectTab: (tabId: string) => void;
  onNewTab: () => void;
  onCloseTab: (tabId: string) => void;
  onReorderTabs: (fromTabId: string, toTabId: string, insertAfter: boolean) => void;
  onTabContextMenu: (tabId: string, x: number, y: number) => void;
  onReopenClosed: (record: ClosedTabRecord) => void;
  onRemoveClosed: (tabId: string) => void;
  onClearClosed: () => void;
  onOpenPastConversation: (item: PastConversation) => void;
  onStopTab: (tabId: string) => void;
  onUpdateDecoration: (tabId: string, next: AgentDecoration) => void;
  onCompact: (tabId: string) => void;
  onHandoffTab: (tabId: string) => void;
  onAskPeerReview: (tabId: string) => void;
  character?: ThemeCharacter | null;
  characterScale?: number;
  harnessIconSrcs?: Partial<Record<string, string>>;
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

interface ContextSegment {
  key: string;
  label: string;
  tokens: number;
  color: string;
}

function estimateTokensFromChars(chars: number): number {
  return chars > 0 ? Math.max(1, Math.round(chars / 4)) : 0;
}

const toolInputLengthCache = new WeakMap<ToolCallItem, number>();

function getToolInputCharLength(tc: ToolCallItem): number {
  const cached = toolInputLengthCache.get(tc);
  if (cached !== undefined) return cached;
  let len = 0;
  if (tc.input) {
    try {
      len = JSON.stringify(tc.input).length;
    } catch {
      len = 0;
    }
  }
  toolInputLengthCache.set(tc, len);
  return len;
}

function computeContextBreakdown(tab: TabSession): {
  segments: ContextSegment[];
  freeTokens: number;
} {
  const limit = Math.max(1, tab.usage.contextLimit);
  const used = Math.max(0, Math.min(limit, tab.usage.contextUsed));
  const freeTokens = Math.max(0, limit - used);

  if (used === 0) {
    return { segments: [], freeTokens };
  }

  let userChars = 0;
  let assistantChars = 0;
  let thinkingChars = 0;
  let toolsChars = 0;
  let systemMsgChars = 0;

  for (const m of tab.messages) {
    if (m.role === "user") {
      userChars += m.content.length;
    } else if (m.role === "assistant") {
      assistantChars += m.content.length;
      if (m.thinking) thinkingChars += m.thinking.length;
    } else {
      systemMsgChars += m.content.length;
    }
    if (m.toolCalls) {
      for (const tc of m.toolCalls) {
        toolsChars += getToolInputCharLength(tc);
        if (tc.output) toolsChars += tc.output.length;
      }
    }
  }

  let systemTok = estimateTokensFromChars(systemMsgChars);
  let userTok = estimateTokensFromChars(userChars);
  let assistantTok = estimateTokensFromChars(assistantChars);
  let thinkingTok = estimateTokensFromChars(thinkingChars);
  let toolsTok = estimateTokensFromChars(toolsChars);

  const visibleEst = systemTok + userTok + assistantTok + thinkingTok + toolsTok;
  if (visibleEst === 0) {
    systemTok = used;
  } else if (visibleEst <= used) {
    // Remaining context represents system prompt, tool definitions, rules, and cache overhead.
    systemTok += used - visibleEst;
  } else {
    const scale = used / visibleEst;
    systemTok = Math.round(systemTok * scale);
    userTok = Math.round(userTok * scale);
    assistantTok = Math.round(assistantTok * scale);
    thinkingTok = Math.round(thinkingTok * scale);
    toolsTok = Math.round(toolsTok * scale);
  }

  const all: ContextSegment[] = [
    { key: "system", label: "System", tokens: systemTok, color: "#818cf8" },
    { key: "user", label: "Messages", tokens: userTok, color: "#38bdf8" },
    { key: "assistant", label: "Assistant", tokens: assistantTok, color: "#2dd4bf" },
    { key: "tools", label: "Tools", tokens: toolsTok, color: "#fb923c" },
    { key: "thinking", label: "Thinking", tokens: thinkingTok, color: "#f472b6" },
  ];

  return {
    segments: all.filter((s) => s.tokens > 0),
    freeTokens,
  };
}

export const RightSidebar = memo(function RightSidebar({
  tabs,
  activeTab,
  activeProject,
  projectsById,
  closedTabs,
  onSelectTab,
  onNewTab,
  onCloseTab,
  onReorderTabs,
  onTabContextMenu,
  onReopenClosed,
  onRemoveClosed,
  onClearClosed,
  onOpenPastConversation,
  onStopTab,
  onUpdateDecoration,
  onCompact,
  onHandoffTab,
  onAskPeerReview,
  character = null,
  characterScale = 1,
  harnessIconSrcs = {},
}: RightSidebarProps) {
  const [editingTabId, setEditingTabId] = useState<string | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [draggingTabId, setDraggingTabId] = useState<string | null>(null);
  const agentListRef = useRef<HTMLDivElement | null>(null);
  const suppressClickRef = useRef(false);

  function handleAgentPointerDown(e: React.PointerEvent, tabId: string) {
    if (e.button !== 0) return;
    const target = e.target as HTMLElement;
    if (target.closest(".agent-badge-btn, .agent-stop-btn, .agent-close-btn")) return;

    const startY = e.clientY;
    let moved = false;
    suppressClickRef.current = false;

    const onMove = (ev: PointerEvent) => {
      if (!moved && Math.abs(ev.clientY - startY) > 5) {
        moved = true;
        suppressClickRef.current = true;
        setDraggingTabId(tabId);
        document.body.style.cursor = "grabbing";
        document.body.style.userSelect = "none";
      }
      if (!moved || !agentListRef.current) return;

      const els = Array.from(
        agentListRef.current.querySelectorAll<HTMLElement>(".agent-item[data-tab-id]")
      );
      for (const el of els) {
        const targetId = el.dataset.tabId;
        if (!targetId || targetId === tabId) continue;
        const rect = el.getBoundingClientRect();
        const midY = rect.top + rect.height / 2;
        onReorderTabs(tabId, targetId, ev.clientY > midY);
      }
    };

    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      setDraggingTabId(null);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      if (moved) {
        window.setTimeout(() => {
          suppressClickRef.current = false;
        }, 0);
      }
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  }

  const totalTokens = useMemo(
    () =>
      tabs.reduce(
        (sum, t) => sum + t.usage.inputTokens + t.usage.outputTokens
          + (t.discussor?.usage?.inputTokens ?? 0) + (t.discussor?.usage?.outputTokens ?? 0),
        0
      ),
    [tabs]
  );

  const activeContextPct = activeTab
    ? Math.min(
        100,
        Math.round((activeTab.usage.contextUsed / activeTab.usage.contextLimit) * 100)
      )
    : 0;
  const meterLevel =
    activeContextPct >= 80 ? "danger" : activeContextPct >= 55 ? "warn" : "ok";

  const contextBreakdown = useMemo(
    () => (activeTab ? computeContextBreakdown(activeTab) : { segments: [], freeTokens: 0 }),
    [activeTab?.id, activeTab?.usage.contextUsed, activeTab?.usage.contextLimit, activeTab?.messages]
  );

  return (
    <aside
      className="right-sidebar"
      onClick={() => {
        if (editingTabId) setEditingTabId(null);
        if (historyOpen) setHistoryOpen(false);
      }}
    >
      <div className="sidebar-section sidebar-agents-section">
        <div className="sidebar-section-title">
          <div className="sidebar-title-left">
            <span>Agents</span>
            <span className="count-pill">{tabs.length}</span>
          </div>
        </div>
        <div className="agent-list" ref={agentListRef}>
          {tabs.map((t) => {
            const proj = t.projectId ? projectsById[t.projectId] : null;
            const isActive = activeTab?.id === t.id;
            const isDragging = draggingTabId === t.id;
            const isBusy = t.status === "running" || t.status === "compacting";
            const hasPendingPerm = t.messages.some((m) =>
              m.permissionRequests?.some((pr) => pr.status === "pending")
            );
            const queuedCount = t.queuedPrompts?.length ?? 0;
            return (
              <div
                key={t.id}
                data-tab-id={t.id}
                className={`agent-item compact ${isActive ? "active" : ""} ${isDragging ? "dragging" : ""}`}
                onPointerDown={(e) => handleAgentPointerDown(e, t.id)}
                onClick={() => {
                  if (suppressClickRef.current) return;
                  onSelectTab(t.id);
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  onTabContextMenu(
                    t.id,
                    Math.min(e.clientX, window.innerWidth - 210),
                    Math.min(e.clientY, window.innerHeight - 190)
                  );
                }}
              >
                <button
                  type="button"
                  className="agent-badge-btn"
                  title="Customize icon & frame"
                  onClick={(e) => {
                    e.stopPropagation();
                    setHistoryOpen(false);
                    setEditingTabId((prev) => (prev === t.id ? null : t.id));
                  }}
                >
                  <DecoratedAgentBadge
                    decoration={t.decoration}
                    size={22}
                    active={isActive}
                    customIconSrc={harnessIconSrcs[t.harness] ?? null}
                  />
                </button>
                <div className="agent-item-body">
                  <div className="agent-item-top">
                    <span className="agent-item-name">{t.title}</span>
                    {hasPendingPerm && (
                      <span
                        className="agent-perm-badge"
                        title="Waiting for permission approval"
                      >
                        !
                      </span>
                    )}
                    {queuedCount > 0 && (
                      <span
                        className="agent-queue-badge"
                        title={`${queuedCount} queued prompt(s)`}
                      >
                        +{queuedCount}
                      </span>
                    )}
                    <span className="agent-item-tag">
                      {HARNESS_META[t.harness].shortLabel}
                    </span>
                  </div>
                  {proj && (
                    <div className="agent-item-sub">
                      <span className="truncate">{proj.name}</span>
                    </div>
                  )}
                </div>
                <div className="agent-item-end">
                  {isBusy ? (
                    <button
                      type="button"
                      className="agent-stop-btn"
                      title="Stop agent"
                      onClick={(e) => {
                        e.stopPropagation();
                        onStopTab(t.id);
                      }}
                    >
                      <UiIcons.Stop />
                    </button>
                  ) : (
                    <span className={`agent-status-dot status-${t.status}`} />
                  )}
                  <button
                    type="button"
                    className="agent-close-btn"
                    title="Close session"
                    onClick={(e) => {
                      e.stopPropagation();
                      onCloseTab(t.id);
                    }}
                  >
                    <UiIcons.Close />
                  </button>
                </div>
                {editingTabId === t.id && (
                  <DecorationPicker
                    decoration={t.decoration}
                    onChange={(next) => onUpdateDecoration(t.id, next)}
                    onClose={() => setEditingTabId(null)}
                  />
                )}
              </div>
            );
          })}
        </div>
        <div className="agent-slot-actions" onClick={(e) => e.stopPropagation()}>
          <button
            type="button"
            className={`agent-slot-btn ${historyOpen ? "active" : ""}`}
            title="Past conversations & recently closed tabs"
            aria-label="Past conversations"
            onClick={() => {
              setEditingTabId(null);
              setHistoryOpen((v) => !v);
            }}
          >
            <UiIcons.History />
          </button>
          <button
            type="button"
            className="agent-slot-btn agent-slot-btn-new"
            title="New chat session"
            aria-label="New chat session"
            onClick={onNewTab}
          >
            <UiIcons.Plus />
          </button>
          {historyOpen && (
            <HistoryPopover
              closedTabs={closedTabs}
              activeProject={activeProject}
              projectsById={projectsById}
              onReopenClosed={onReopenClosed}
              onRemoveClosed={onRemoveClosed}
              onClearClosed={onClearClosed}
              onOpenPastConversation={onOpenPastConversation}
              onClose={() => setHistoryOpen(false)}
            />
          )}
        </div>
      </div>

      {activeTab && (
        <div className="sidebar-section">
          <div className="sidebar-section-title">
            <span>Context</span>
            <span className={`pct-label level-${meterLevel}`}>
              {activeContextPct}%
            </span>
          </div>
          <div className="meter-track" role="img" aria-label={`Context usage ${activeContextPct}%`}>
            {contextBreakdown.segments.map((seg) => {
              const pct = (seg.tokens / Math.max(1, activeTab.usage.contextLimit)) * 100;
              return (
                <div
                  key={seg.key}
                  className="meter-segment"
                  style={{
                    width: `${pct}%`,
                    backgroundColor: seg.color,
                  }}
                  title={`${seg.label}: ${formatTokens(seg.tokens)} (${pct.toFixed(1)}%)`}
                />
              );
            })}
          </div>
          <div className="meter-meta">
            <span>{formatTokens(activeTab.usage.contextUsed)} used</span>
            <span>{formatTokens(activeTab.usage.contextLimit)} limit</span>
          </div>
          <div className="meter-legend">
            {contextBreakdown.segments.map((seg) => {
              const pct = (seg.tokens / Math.max(1, activeTab.usage.contextLimit)) * 100;
              return (
                <div
                  key={seg.key}
                  className="meter-legend-item"
                  title={`${seg.label}: ${seg.tokens.toLocaleString()} tokens (${pct.toFixed(1)}%)`}
                >
                  <span
                    className="meter-legend-dot"
                    style={{ backgroundColor: seg.color }}
                  />
                  <span className="meter-legend-label">{seg.label}</span>
                  <span className="meter-legend-val">{formatTokens(seg.tokens)}</span>
                </div>
              );
            })}
            <div
              className="meter-legend-item"
              title={`Free: ${contextBreakdown.freeTokens.toLocaleString()} tokens (${((contextBreakdown.freeTokens / Math.max(1, activeTab.usage.contextLimit)) * 100).toFixed(1)}%)`}
            >
              <span className="meter-legend-dot dot-free" />
              <span className="meter-legend-label">Free</span>
              <span className="meter-legend-val">
                {formatTokens(contextBreakdown.freeTokens)}
              </span>
            </div>
          </div>
          <button
            type="button"
            className="btn btn-secondary btn-block btn-sm"
            disabled={
              activeTab.status === "running" ||
              activeTab.status === "compacting" ||
              (activeTab.usage.contextUsed === 0 && !activeTab.cliSessionId)
            }
            onClick={() => onCompact(activeTab.id)}
          >
            <UiIcons.Compact />
            <span>
              {activeTab.status === "compacting" ? "Compacting..." : "Compact"}
            </span>
          </button>
          {activeTab.projectId && activeTab.messages.length > 0 && (
            <div className="sidebar-action-row">
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                title="Open a new tab (preferring another CLI) pre-seeded with this session's summary"
                onClick={() => onHandoffTab(activeTab.id)}
              >
                <span>Hand off</span>
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                title="Open a read-only peer review tab (preferring another CLI) with the current git diff"
                onClick={() => onAskPeerReview(activeTab.id)}
              >
                <span>Peer review</span>
              </button>
            </div>
          )}
        </div>
      )}

      {activeTab && (
        <div className="sidebar-section">
          <div className="sidebar-section-title">
            <span>{activeTab.delegated ? "Executor usage" : "Usage"}</span>
          </div>
          <div className="stats-grid">
            <div className="stat-card">
              <div className="stat-label">Input</div>
              <div className="stat-value">
                {formatTokens(activeTab.usage.inputTokens)}
              </div>
            </div>
            <div className="stat-card">
              <div className="stat-label">Output</div>
              <div className="stat-value">
                {formatTokens(activeTab.usage.outputTokens)}
              </div>
            </div>
            <div className="stat-card stat-card-wide">
              <div className="stat-label">Total</div>
              <div className="stat-value accent">
                {formatTokens(activeTab.usage.inputTokens + activeTab.usage.outputTokens)}
              </div>
            </div>
            {activeTab.discussor?.usage && (
              <div className="stat-card stat-card-wide">
                <div className="stat-label">Discussor</div>
                <div className="stat-value">
                  {formatTokens(activeTab.discussor.usage.inputTokens + activeTab.discussor.usage.outputTokens)}
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      <SidebarCharacter
        character={character}
        status={activeTab?.status ?? "idle"}
        scale={characterScale}
      />

      <div className="sidebar-footer">
        <div className="rollup-row">
          <span>All tabs</span>
          <span className="accent">{formatTokens(totalTokens)} tok</span>
        </div>
      </div>
    </aside>
  );
});
