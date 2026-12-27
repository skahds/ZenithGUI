import type { Project, TabSession } from "../../types";
import { formatTokens } from "../utils";

interface MobileTabsBarProps {
  tabs: TabSession[];
  activeTab: TabSession | null;
  activeProject: Project | null;
  contextUsed: number;
  contextLimit: number;
  contextPct: number;
  isBusy: boolean;
  onSelectTab: (tabId: string) => void;
  onCompact: () => void;
}

export function MobileTabsBar({
  tabs,
  activeTab,
  activeProject,
  contextUsed,
  contextLimit,
  contextPct,
  isBusy,
  onSelectTab,
  onCompact,
}: MobileTabsBarProps) {
  return (
    <>
      {/* Tab pills */}
      <nav className="m-tabs">
        {tabs.map((tab) => (
          <button
            key={tab.id}
            className={`m-tab ${tab.id === activeTab?.id ? "active" : ""}`}
            onClick={() => onSelectTab(tab.id)}
          >
            <span className={`m-tab-status ${tab.status}`} />
            <span>{tab.title || "Untitled"}</span>
          </button>
        ))}
      </nav>

      {/* Context & Compact bar */}
      {activeTab && (
        <div className="m-context-bar">
          <div className="m-context-left">
            <div className="m-context-meta">
              <span>
                {activeTab.harness} · {activeTab.model || "default"}
              </span>
              <span>
                {formatTokens(contextUsed)} / {formatTokens(contextLimit)} ({contextPct}%)
              </span>
            </div>
            <div className="m-meter">
              <div
                className={`m-meter-fill ${
                  contextPct >= 85 ? "danger" : contextPct >= 65 ? "warn" : ""
                }`}
                style={{ width: `${contextPct}%` }}
              />
            </div>
          </div>
          <button
            className="m-icon-btn"
            style={{ height: 28 }}
            disabled={isBusy || !activeProject}
            onClick={onCompact}
          >
            {activeTab.status === "compacting" ? "Compacting…" : "Compact"}
          </button>
        </div>
      )}
    </>
  );
}
