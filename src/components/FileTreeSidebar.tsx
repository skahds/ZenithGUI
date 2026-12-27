import { memo, useCallback, useEffect, useRef, useState } from "react";
import { createProjectDir, createProjectFile, listProjectDir } from "../cliAdapter";
import { FileTypeIcon } from "../fileIcons";
import { UiIcons } from "../icons";
import {
  normalizePathKey,
  toProjectRelativePath,
  type PeerFileBadge,
} from "../sessionAwareness";
import type { DirEntryItem, FilePreviewTarget, Project } from "../types";

type CreateKind = "file" | "dir";

interface CreatePromptState {
  kind: CreateKind;
  parentDir: string;
}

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
  const [activeDir, setActiveDir] = useState<string | null>(null);
  const [createPrompt, setCreatePrompt] = useState<CreatePromptState | null>(null);
  const [createName, setCreateName] = useState("");
  const [createError, setCreateError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const createInputRef = useRef<HTMLInputElement>(null);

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
    setActiveDir(project?.path ?? null);
    setCreatePrompt(null);
    setCreateName("");
    setCreateError(null);
    if (!project) return;
    void loadDir(project.path);
  }, [project?.path, loadDir]);

  useEffect(() => {
    if (createPrompt) {
      createInputRef.current?.focus();
    }
  }, [createPrompt]);

  function handleRefresh() {
    if (!project) return;
    setChildrenByDir({});
    setExpanded({});
    setActiveDir(project.path);
    setCreatePrompt(null);
    setCreateError(null);
    void loadDir(project.path);
  }

  function handleToggleDir(dirPath: string) {
    if (!project) return;
    const nextOpen = !expanded[dirPath];
    setActiveDir(dirPath);
    setExpanded((prev) => ({ ...prev, [dirPath]: nextOpen }));
    if (nextOpen && !childrenByDir[dirPath] && !loadingDirs[dirPath]) {
      void loadDir(project.path, dirPath);
    }
  }

  function openCreatePrompt(kind: CreateKind) {
    if (!project) return;
    const targetDir = activeDir ?? project.path;
    setCreateName("");
    setCreateError(null);
    if (targetDir !== project.path) {
      setExpanded((prev) => ({ ...prev, [targetDir]: true }));
      if (!childrenByDir[targetDir] && !loadingDirs[targetDir]) {
        void loadDir(project.path, targetDir);
      }
    }
    setCreatePrompt({ kind, parentDir: targetDir });
  }

  function cancelCreatePrompt() {
    if (creating) return;
    setCreatePrompt(null);
    setCreateName("");
    setCreateError(null);
  }

  async function submitCreate() {
    if (!project || !createPrompt || creating) return;
    const trimmed = createName.trim();
    if (!trimmed) {
      cancelCreatePrompt();
      return;
    }
    setCreating(true);
    setCreateError(null);
    try {
      const parentArg =
        createPrompt.parentDir === project.path ? null : createPrompt.parentDir;
      const createdPath =
        createPrompt.kind === "file"
          ? await createProjectFile(project.path, parentArg, trimmed)
          : await createProjectDir(project.path, parentArg, trimmed);

      const refreshKey =
        createPrompt.parentDir === project.path ? undefined : createPrompt.parentDir;
      await loadDir(project.path, refreshKey);

      if (createPrompt.kind === "file") {
        onSelectFile({ path: createdPath });
      } else {
        setActiveDir(createdPath);
        setExpanded((prev) => ({ ...prev, [createdPath]: true }));
        void loadDir(project.path, createdPath);
      }
      setCreatePrompt(null);
      setCreateName("");
    } catch (err) {
      setCreateError(err instanceof Error ? err.message : String(err));
    } finally {
      setCreating(false);
    }
  }

  function renderCreateRow(depth: number) {
    if (!createPrompt) return null;
    return (
      <div className="tree-create-wrap">
        <div className="tree-create-row" style={{ paddingLeft: 8 + depth * 14 }}>
          <span className="tree-chevron leaf" />
          <span className="tree-icon">
            <FileTypeIcon
              name={createName || (createPrompt.kind === "file" ? "file" : "folder")}
              ext={
                createPrompt.kind === "file" && createName.includes(".")
                  ? createName.split(".").pop()?.toLowerCase() ?? ""
                  : ""
              }
              isDir={createPrompt.kind === "dir"}
              open={false}
              size={14}
            />
          </span>
          <input
            ref={createInputRef}
            type="text"
            className="tree-create-input"
            placeholder={createPrompt.kind === "file" ? "new-file.ts" : "new-folder"}
            value={createName}
            disabled={creating}
            aria-label={createPrompt.kind === "file" ? "New file name" : "New folder name"}
            onChange={(e) => {
              setCreateName(e.target.value);
              if (createError) setCreateError(null);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                void submitCreate();
              } else if (e.key === "Escape") {
                e.preventDefault();
                cancelCreatePrompt();
              }
            }}
            onBlur={() => {
              if (!createName.trim() && !createError) {
                cancelCreatePrompt();
              }
            }}
          />
        </div>
        {createError && (
          <div className="tree-create-error" style={{ paddingLeft: 24 + depth * 14 }}>
            {createError}
          </div>
        )}
      </div>
    );
  }

  function renderEntries(dirPath: string, depth: number) {
    const items = childrenByDir[dirPath];
    const showCreateHere = createPrompt?.parentDir === dirPath;

    if (!items) {
      return (
        <>
          {showCreateHere && renderCreateRow(depth)}
          {loadingDirs[dirPath] && (
            <div className="tree-status" style={{ paddingLeft: 12 + depth * 14 }}>
              Loading...
            </div>
          )}
        </>
      );
    }

    if (items.length === 0 && !showCreateHere) {
      return (
        <div className="tree-status" style={{ paddingLeft: 12 + depth * 14 }}>
          Empty folder
        </div>
      );
    }

    return (
      <>
        {showCreateHere && renderCreateRow(depth)}
        {items.map((item) => {
          const isOpen = Boolean(expanded[item.path]);
          const isSelected = !item.isDir && selectedPath === item.path;
          const isActiveFolder =
            item.isDir && project && activeDir === item.path && item.path !== project.path;
          const relKey =
            !item.isDir && project && peerBadges
              ? normalizePathKey(toProjectRelativePath(item.path, project.path))
              : "";
          const filePeers = relKey && peerBadges ? peerBadges[relKey] : undefined;
          return (
            <div key={item.path}>
              <button
                type="button"
                className={`tree-row ${isSelected ? "is-selected" : ""} ${isActiveFolder ? "is-active-dir" : ""}`}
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
        })}
      </>
    );
  }

  return (
    <aside className="left-sidebar" aria-label="Project files">
      <div className="left-sidebar-header">
        <div
          className="left-sidebar-title"
          title={project ? `Project root: ${project.path} (click to target root for new items)` : "Files"}
          onClick={() => {
            if (project) setActiveDir(project.path);
          }}
        >
          <UiIcons.Folder size={13} />
          <span>{project ? project.name : "Files"}</span>
        </div>
        {project && (
          <div className="left-sidebar-actions">
            <button
              type="button"
              className="tree-action-btn"
              title="New file"
              onClick={() => openCreatePrompt("file")}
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
                <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                <polyline points="14 2 14 8 20 8" />
                <line x1="12" y1="12" x2="12" y2="18" />
                <line x1="9" y1="15" x2="15" y2="15" />
              </svg>
            </button>
            <button
              type="button"
              className="tree-action-btn"
              title="New folder"
              onClick={() => openCreatePrompt("dir")}
            >
              <UiIcons.FolderPlus size={13} />
            </button>
            <button
              type="button"
              className="tree-action-btn"
              title="Collapse all folders"
              onClick={() => {
                setExpanded({});
                if (project) setActiveDir(project.path);
              }}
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
