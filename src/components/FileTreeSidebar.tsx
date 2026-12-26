import { memo, useCallback, useEffect, useState } from "react";
import { listProjectDir } from "../cliAdapter";
import { FileTypeIcon } from "../fileIcons";
import { UiIcons } from "../icons";
import {
  normalizePathKey,
  toProjectRelativePath,
  type PeerFileBadge,
} from "../sessionAwareness";
import type { DirEntryItem, FilePreviewTarget, Project } from "../types";

interface FileTreeSidebarProps {
  project: Project | null;
  selectedPath: string | null;
  peerBadges?: Record<string, PeerFileBadge[]>;
  onSelectFile: (target: FilePreviewTarget) => void;
}

export const FileTreeSidebar = memo(function FileTreeSidebar({
  project,
  selectedPath,
  peerBadges,
  onSelectFile,
}: FileTreeSidebarProps) {
  const [childrenByDir, setChildrenByDir] = useState<Record<string, DirEntryItem[]>>({});
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [loadingDirs, setLoadingDirs] = useState<Record<string, boolean>>({});
  const [error, setError] = useState<string | null>(null);

  const loadDir = useCallback(
    async (projectPath: string, dirPath?: string) => {
      const key = dirPath ?? projectPath;
      setLoadingDirs((prev) => ({ ...prev, [key]: true }));
      try {
        const items = await listProjectDir(projectPath, dirPath);
        setChildrenByDir((prev) => ({ ...prev, [key]: items }));
        if (!dirPath) {
          setError(null);
        }
      } catch (err) {
        if (!dirPath) {
          setError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        setLoadingDirs((prev) => ({ ...prev, [key]: false }));
      }
    },
    []
  );

  useEffect(() => {
    setChildrenByDir({});
    setExpanded({});
    setError(null);
    if (!project) return;
    void loadDir(project.path);
  }, [project?.path, loadDir]);

  function handleRefresh() {
    if (!project) return;
    setChildrenByDir({});
    setExpanded({});
    void loadDir(project.path);
  }

  function handleToggleDir(dirPath: string) {
    if (!project) return;
    const nextOpen = !expanded[dirPath];
    setExpanded((prev) => ({ ...prev, [dirPath]: nextOpen }));
    if (nextOpen && !childrenByDir[dirPath] && !loadingDirs[dirPath]) {
      void loadDir(project.path, dirPath);
    }
  }

  function renderEntries(dirPath: string, depth: number) {
    const items = childrenByDir[dirPath];
    if (!items) {
      if (loadingDirs[dirPath]) {
        return (
          <div className="tree-status" style={{ paddingLeft: 12 + depth * 14 }}>
            Loading...
          </div>
        );
      }
      return null;
    }

    if (items.length === 0) {
      return (
        <div className="tree-status" style={{ paddingLeft: 12 + depth * 14 }}>
          Empty folder
        </div>
      );
    }

    return items.map((item) => {
      const isOpen = Boolean(expanded[item.path]);
      const isSelected = !item.isDir && selectedPath === item.path;
      const relKey =
        !item.isDir && project && peerBadges
          ? normalizePathKey(toProjectRelativePath(item.path, project.path))
          : "";
      const filePeers = relKey && peerBadges ? peerBadges[relKey] : undefined;
      return (
        <div key={item.path}>
          <button
            type="button"
            className={`tree-row ${isSelected ? "is-selected" : ""}`}
            style={{ paddingLeft: 8 + depth * 14 }}
            title={
              filePeers && filePeers.length > 0
                ? `${item.path}\n${filePeers
                    .map((p) => `${p.mode === "write" ? "Editing" : "Reading"}: ${p.tabTitle}`)
                    .join("\n")}`
                : item.path
            }
            onClick={() => {
              if (item.isDir) {
                handleToggleDir(item.path);
              } else {
                onSelectFile({ path: item.path });
              }
            }}
          >
            <span className={`tree-chevron ${item.isDir ? (isOpen ? "open" : "") : "leaf"}`}>
              {item.isDir && <UiIcons.ChevronDown />}
            </span>
            <span className="tree-icon">
              <FileTypeIcon
                name={item.name}
                ext={item.ext}
                isDir={item.isDir}
                open={isOpen}
                size={14}
              />
            </span>
            <span className="tree-name">{item.name}</span>
            {filePeers && filePeers.length > 0 && (
              <span className="tree-peer-dots" aria-hidden="true">
                {filePeers.slice(0, 3).map((peer) => (
                  <span
                    key={peer.tabId}
                    className={`tree-peer-dot ${peer.mode === "write" ? "is-write" : "is-read"} ${peer.isRunning ? "is-running" : ""}`}
                    style={{ backgroundColor: peer.color }}
                  />
                ))}
              </span>
            )}
          </button>
          {item.isDir && isOpen && renderEntries(item.path, depth + 1)}
        </div>
      );
    });
  }

  return (
    <aside className="left-sidebar" aria-label="Project files">
      <div className="left-sidebar-header">
        <div className="left-sidebar-title">
          <UiIcons.Folder size={13} />
          <span>{project ? project.name : "Files"}</span>
        </div>
        {project && (
          <div className="left-sidebar-actions">
            <button
              type="button"
              className="tree-action-btn"
              title="Collapse all folders"
              onClick={() => setExpanded({})}
            >
              <UiIcons.Compact />
            </button>
            <button
              type="button"
              className="tree-action-btn"
              title="Refresh file tree"
              onClick={handleRefresh}
            >
              <svg
                width="13"
                height="13"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <polyline points="23 4 23 10 17 10" />
                <path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10" />
              </svg>
            </button>
          </div>
        )}
      </div>

      <div className="left-sidebar-body">
        {!project ? (
          <div className="tree-empty">Select a project to browse files.</div>
        ) : error ? (
          <div className="tree-error">{error}</div>
        ) : (
          renderEntries(project.path, 0)
        )}
      </div>
    </aside>
  );
});
