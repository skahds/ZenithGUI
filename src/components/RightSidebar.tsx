import { memo, useState } from "react";
import {
  HARNESS_META,
  type AgentDecoration,
  type Project,
  type TabSession,
} from "../types";
import { DecoratedAgentBadge, UiIcons } from "../icons";
import { DecorationPicker } from "./DecorationPicker";
import { SidebarCharacter } from "./SidebarCharacter";
import type { ThemeCharacter } from "../themes";

interface RightSidebarProps {
  tabs: TabSession[];
  activeTab: TabSession | null;
  projectsById: Record<string, Project>;
  onSelectTab: (tabId: string) => void;
  onStopTab: (tabId: string) => void;
  onUpdateDecoration: (tabId: string, next: AgentDecoration) => void;
  onCompact: (tabId: string) => void;
  onHandoffTab: (tabId: string) => void;
  onAskPeerReview: (tabId: string) => void;
  character?: ThemeCharacter | null;
  characterScale?: number;
}

function formatTokens(n: number): string {
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

export const RightSidebar = memo(function RightSidebar({
  tabs,
  activeTab,
  projectsById,
  onSelectTab,
  onStopTab,
  onUpdateDecoration,
  onCompact,
  onHandoffTab,
  onAskPeerReview,
  character = null,
  characterScale = 1,
}: RightSidebarProps) {
  const [editingTabId, setEditingTabId] = useState<string | null>(null);

  const totalTokens = tabs.reduce(
    (sum, t) => sum + t.usage.inputTokens + t.usage.outputTokens,
    0
  );

  const activeContextPct = activeTab
    ? Math.min(
        100,
        Math.round((activeTab.usage.contextUsed / activeTab.usage.contextLimit) * 100)
      )
    : 0;
  const meterLevel =
    activeContextPct >= 80 ? "danger" : activeContextPct >= 55 ? "warn" : "ok";

  return (
    <aside
      className="right-sidebar"
      onClick={() => {
        if (editingTabId) setEditingTabId(null);
      }}
    >
      <div className="sidebar-section">
        <div className="sidebar-section-title">
          <span>Agents</span>
          <span className="count-pill">{tabs.length}</span>
        </div>
        <div className="agent-list">
          {tabs.map((t) => {
            const proj = t.projectId ? projectsById[t.projectId] : null;
            const isActive = activeTab?.id === t.id;
            const isBusy = t.status === "running" || t.status === "compacting";
            const hasPendingPerm = t.messages.some((m) =>
              m.permissionRequests?.some((pr) => pr.status === "pending")
            );
            const queuedCount = t.queuedPrompts?.length ?? 0;
            return (
              <div
                key={t.id}
                className={`agent-item compact ${isActive ? "active" : ""}`}
                onClick={() => onSelectTab(t.id)}
              >
                <button
                  type="button"
                  className="agent-badge-btn"
                  title="Customize icon & frame"
                  onClick={(e) => {
                    e.stopPropagation();
                    setEditingTabId((prev) => (prev === t.id ? null : t.id));
                  }}
                >
                  <DecoratedAgentBadge
                    decoration={t.decoration}
                    size={22}
                    active={isActive}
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
      </div>

      {activeTab && (
        <div className="sidebar-section">
          <div className="sidebar-section-title">
            <span>Context</span>
            <span className={`pct-label level-${meterLevel}`}>
              {activeContextPct}%
            </span>
          </div>
          <div className="meter-track">
            <div
              className={`meter-fill level-${meterLevel}`}
              style={{ width: `${activeContextPct}%` }}
            />
          </div>
          <div className="meter-meta">
            <span>{formatTokens(activeTab.usage.contextUsed)} used</span>
            <span>{formatTokens(activeTab.usage.contextLimit)} limit</span>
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
            <span>Usage</span>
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
