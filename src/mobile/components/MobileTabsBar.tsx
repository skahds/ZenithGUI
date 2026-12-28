import { memo, useEffect, useRef } from "react";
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

export const MobileTabsBar = memo(function MobileTabsBar({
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
  const activeTabElRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    activeTabElRef.current?.scrollIntoView({
      inline: "nearest",
      block: "nearest",
      behavior: "smooth",
    });
  }, [activeTab?.id]);

  return (
    <>
      {/* Tab pills */}
      <nav className="m-tabs">
        {tabs.map((tab) => {
          const isActive = tab.id === activeTab?.id;
          const pendingPerms = tab.messages.reduce(
            (sum, m) =>
              sum +
              (m.permissionRequests?.filter((p) => p.status === "pending")
                .length ?? 0),
            0
          );
          return (
            <button
              key={tab.id}
              ref={isActive ? activeTabElRef : null}
              className={`m-tab ${isActive ? "active" : ""}`}
              onClick={() => onSelectTab(tab.id)}
            >
              <span className={`m-tab-status ${tab.status}`} />
              <span>{tab.title || "Untitled"}</span>
              {pendingPerms > 0 && (
                <span
                  className="m-tab-perm-badge"
                  title={`${pendingPerms} pending approval${
                    pendingPerms === 1 ? "" : "s"
                  }`}
                >
                  {pendingPerms}
                </span>
              )}
            </button>
          );
        })}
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
            disabled={isBusy || !activeProject || activeTab.harness === "mock"}
            onClick={onCompact}
          >
            {activeTab.status === "compacting" ? "Compacting…" : "Compact"}
          </button>
        </div>
      )}
    </>
  );
});
