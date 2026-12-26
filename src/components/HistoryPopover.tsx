import { useEffect, useMemo, useState } from "react";
import {
  HARNESS_META,
  type ClosedTabRecord,
  type PastConversation,
  type Project,
} from "../types";
import { listPastConversations } from "../cliAdapter";
import { DecoratedAgentBadge, UiIcons } from "../icons";

type HistorySource = "closed" | "claude" | "agy";

interface HistoryPopoverProps {
  closedTabs: ClosedTabRecord[];
  activeProject: Project | null;
  projectsById: Record<string, Project>;
  onReopenClosed: (record: ClosedTabRecord) => void;
  onRemoveClosed: (tabId: string) => void;
  onClearClosed: () => void;
  onOpenPastConversation: (item: PastConversation) => void;
  onClose: () => void;
}

function formatRelativeTime(ts: number, fallback?: string | null): string {
  if (fallback && fallback.trim()) return fallback.trim();
  if (!ts) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return "just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 30) return `${diffDay}d ago`;
  return new Date(ts).toLocaleDateString();
}

export function HistoryPopover({
  closedTabs,
  activeProject,
  projectsById,
  onReopenClosed,
  onRemoveClosed,
  onClearClosed,
  onOpenPastConversation,
  onClose,
}: HistoryPopoverProps) {
  const [source, setSource] = useState<HistorySource>(
    closedTabs.length > 0 ? "closed" : "claude"
  );
  const [query, setQuery] = useState("");
  const [scopeToProject, setScopeToProject] = useState(true);
  const [cliItems, setCliItems] = useState<PastConversation[]>([]);
  const [loading, setLoading] = useState(false);

  const loadCli = async (target: "claude" | "agy", scoped: boolean) => {
    setLoading(true);
    try {
      const items = await listPastConversations({
        harness: target,
        projectPath: target === "claude" && scoped ? activeProject?.path ?? null : null,
        limit: 40,
      });
      setCliItems(items);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (source === "closed") return;
    void loadCli(source, scopeToProject);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source, scopeToProject, activeProject?.path]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const filteredClosed = useMemo(() => {
    const q = query.trim().toLowerCase();
    return closedTabs.filter((rec) => {
      if (scopeToProject && activeProject && rec.tab.projectId !== activeProject.id) {
        return false;
      }
      if (!q) return true;
      const projName = rec.tab.projectId
        ? projectsById[rec.tab.projectId]?.name ?? rec.projectName ?? ""
        : rec.projectName ?? "";
      return (
        rec.tab.title.toLowerCase().includes(q) ||
        projName.toLowerCase().includes(q) ||
        rec.tab.harness.toLowerCase().includes(q)
      );
    });
  }, [closedTabs, query, scopeToProject, activeProject, projectsById]);

  const filteredCli = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return cliItems;
    return cliItems.filter(
      (item) =>
        item.title.toLowerCase().includes(q) ||
        item.preview.toLowerCase().includes(q) ||
        item.id.toLowerCase().includes(q) ||
        (item.projectPath ?? "").toLowerCase().includes(q)
    );
  }, [cliItems, query]);

  return (
    <div
      className="history-popover"
      role="dialog"
      aria-label="Conversation History"
      onClick={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
    >
      <div className="history-popover-header">
        <span className="history-popover-title">History</span>
        <div className="history-popover-actions">
          {source === "closed" && closedTabs.length > 0 && (
            <button
              type="button"
              className="history-link-btn"
              title="Clear recently closed tabs"
              onClick={onClearClosed}
            >
              Clear
            </button>
          )}
          {source !== "closed" && (
            <button
              type="button"
              className="history-link-btn"
              disabled={loading}
              title="Refresh list"
              onClick={() => void loadCli(source, scopeToProject)}
            >
              {loading ? "Loading..." : "Refresh"}
            </button>
          )}
          <button
            type="button"
            className="tab-close"
            title="Close history"
            onClick={onClose}
          >
            <UiIcons.Close />
          </button>
        </div>
      </div>

      <div className="history-tabs">
        <button
          type="button"
          className={`history-tab ${source === "closed" ? "active" : ""}`}
          onClick={() => setSource("closed")}
        >
          Closed ({closedTabs.length})
        </button>
        <button
          type="button"
          className={`history-tab ${source === "claude" ? "active" : ""}`}
          onClick={() => setSource("claude")}
        >
          Claude
        </button>
        <button
          type="button"
          className={`history-tab ${source === "agy" ? "active" : ""}`}
          onClick={() => setSource("agy")}
        >
          Antigravity
        </button>
      </div>

      <div className="history-controls">
        <input
          type="text"
          className="history-search"
          placeholder="Filter conversations..."
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          autoFocus
        />
        {source !== "agy" && activeProject && (
          <label className="history-scope-toggle">
            <input
              type="checkbox"
              checked={scopeToProject}
              onChange={(e) => setScopeToProject(e.target.checked)}
            />
            <span>{activeProject.name}</span>
          </label>
        )}
      </div>

      <div className="history-list">
        {source === "closed" ? (
          filteredClosed.length === 0 ? (
            <div className="history-empty">
              {closedTabs.length === 0
                ? "No recently closed tabs yet."
                : "No closed tabs match this filter."}
            </div>
          ) : (
            filteredClosed.map((rec) => {
              const projName = rec.tab.projectId
                ? projectsById[rec.tab.projectId]?.name ?? rec.projectName
                : rec.projectName;
              const msgCount = rec.tab.messages.length;
              return (
                <div
                  key={`${rec.tab.id}-${rec.closedAt}`}
                  className="history-item"
                  onClick={() => {
                    onReopenClosed(rec);
                    onClose();
                  }}
                >
                  <DecoratedAgentBadge decoration={rec.tab.decoration} size={22} />
                  <div className="history-item-body">
                    <div className="history-item-title">{rec.tab.title}</div>
                    <div className="history-item-meta">
                      <span className="history-item-date">
                        {formatRelativeTime(rec.closedAt)}
                      </span>
                      <span>· {HARNESS_META[rec.tab.harness].shortLabel}</span>
                      {projName && <span>· {projName}</span>}
                      <span>· {msgCount} msg{msgCount === 1 ? "" : "s"}</span>
                    </div>
                  </div>
                  <button
                    type="button"
                    className="tab-close history-item-remove"
                    title="Remove from closed list"
                    onClick={(e) => {
                      e.stopPropagation();
                      onRemoveClosed(rec.tab.id);
                    }}
                  >
                    <UiIcons.Close />
                  </button>
                </div>
              );
            })
          )
        ) : loading ? (
          <div className="history-empty">Scanning {source === "claude" ? "Claude Code" : "Antigravity"} sessions...</div>
        ) : filteredCli.length === 0 ? (
          <div className="history-empty">
            {source === "claude"
              ? "No Claude Code sessions found for this filter."
              : "No Antigravity conversations returned by agy."}
          </div>
        ) : (
          filteredCli.map((item) => {
            const folderName = item.projectPath
              ? item.projectPath.split(/[\\/]/).filter(Boolean).pop()
              : null;
            return (
              <div
                key={`${item.harness}-${item.id}`}
                className="history-item"
                onClick={() => {
                  onOpenPastConversation(item);
                  onClose();
                }}
              >
                <div className="history-item-body">
                  <div className="history-item-title" title={item.title}>
                    {item.title}
                  </div>
                  <div className="history-item-meta">
                    <span className="history-item-date">
                      {formatRelativeTime(item.updatedAt, item.ageLabel)}
                    </span>
                    <span>· {item.harness === "claude" ? "Claude" : "agy"}</span>
                    {folderName && <span>· {folderName}</span>}
                  </div>
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
