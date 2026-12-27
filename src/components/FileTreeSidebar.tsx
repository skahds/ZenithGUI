import { memo, useCallback, useEffect, useRef, useState } from "react";
import {
  copyProjectEntry,
  createProjectDir,
  createProjectFile,
  deleteProjectEntry,
  listProjectDir,
  moveProjectEntry,
  renameProjectEntry,
  revealInExplorer,
} from "../cliAdapter";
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

interface RenamePromptState {
  item: DirEntryItem;
  parentDir: string;
}

interface TreeContextMenuState {
  x: number;
  y: number;
  item: DirEntryItem | null; // null = empty area (project root)
  parentDir: string;
}

interface TreeClipboardState {
  mode: "cut" | "copy";
  item: DirEntryItem;
  parentDir: string;
}

type ConfirmActionState =
  | { kind: "delete"; item: DirEntryItem; parentDir: string }
  | { kind: "move"; source: DirEntryItem; sourceParentDir: string; targetDir: string };

interface FileTreeSidebarProps {
  project: Project | null;
  selectedPath: string | null;
  peerBadges?: Record<string, PeerFileBadge[]>;
  onSelectFile: (target: FilePreviewTarget) => void;
  onPathChanged?: (oldPath: string, newPath: string | null) => void;
}

function getParentDir(entryPath: string, fallbackRoot: string): string {
  const trimmed = entryPath.replace(/[\\/]+$/, "");
  const lastSlash = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  if (lastSlash <= 0) return fallbackRoot;
  const parent = trimmed.slice(0, lastSlash);
  if (/^[a-zA-Z]:$/.test(parent)) return `${parent}\\`;
  return parent;
}

function normPath(p: string): string {
  return p.replace(/[\\/]+$/, "").replace(/\\/g, "/").toLowerCase();
}

function isSameOrChildPath(candidate: string, ancestor: string): boolean {
  const c = normPath(candidate);
  const a = normPath(ancestor);
  return c === a || c.startsWith(`${a}/`);
}

function displayRelative(path: string, root: string): string {
  const rel = toProjectRelativePath(path, root);
  return rel && rel !== path ? rel : path === root ? "." : path;
}

export const FileTreeSidebar = memo(function FileTreeSidebar({
  project,
  selectedPath,
  peerBadges,
  onSelectFile,
  onPathChanged,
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

  const [renamePrompt, setRenamePrompt] = useState<RenamePromptState | null>(null);
  const [renameName, setRenameName] = useState("");
  const [renameError, setRenameError] = useState<string | null>(null);
  const [renaming, setRenaming] = useState(false);
  const renameInputRef = useRef<HTMLInputElement>(null);

  const [contextMenu, setContextMenu] = useState<TreeContextMenuState | null>(null);
  const [clipboard, setClipboard] = useState<TreeClipboardState | null>(null);
  const [draggedItem, setDraggedItem] = useState<{
    item: DirEntryItem;
    parentDir: string;
  } | null>(null);
  const [dropTargetDir, setDropTargetDir] = useState<string | null>(null);
  const [confirmAction, setConfirmAction] = useState<ConfirmActionState | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [confirmError, setConfirmError] = useState<string | null>(null);

  const loadDir = useCallback(async (projectPath: string, dirPath?: string) => {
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
  }, []);

  const refreshDir = useCallback(
    async (projectPath: string, dirPath: string) => {
      const isRoot = normPath(dirPath) === normPath(projectPath);
      await loadDir(projectPath, isRoot ? undefined : dirPath);
    },
    [loadDir]
  );

  useEffect(() => {
    setChildrenByDir({});
    setExpanded({});
    setError(null);
    setActiveDir(project?.path ?? null);
    setCreatePrompt(null);
    setCreateName("");
    setCreateError(null);
    setRenamePrompt(null);
    setRenameName("");
    setRenameError(null);
    setContextMenu(null);
    setClipboard(null);
    setConfirmAction(null);
    setDraggedItem(null);
    setDropTargetDir(null);
    if (!project) return;
    void loadDir(project.path);
  }, [project?.path, loadDir]);

  useEffect(() => {
    if (createPrompt) {
      createInputRef.current?.focus();
    }
  }, [createPrompt]);

  useEffect(() => {
    if (renamePrompt && renameInputRef.current) {
      const input = renameInputRef.current;
      input.focus();
      const dotIdx = !renamePrompt.item.isDir ? renamePrompt.item.name.lastIndexOf(".") : -1;
      if (dotIdx > 0) {
        input.setSelectionRange(0, dotIdx);
      } else {
        input.select();
      }
    }
  }, [renamePrompt]);

  useEffect(() => {
    if (!contextMenu) return;
    const onDown = () => setContextMenu(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setContextMenu(null);
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    window.addEventListener("resize", onDown);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", onDown);
    };
  }, [contextMenu]);

  useEffect(() => {
    if (!confirmAction) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !confirmBusy) {
        setConfirmAction(null);
        setConfirmError(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [confirmAction, confirmBusy]);

  function handleRefresh() {
    if (!project) return;
    setChildrenByDir({});
    setExpanded({});
    setActiveDir(project.path);
    setCreatePrompt(null);
    setCreateError(null);
    setRenamePrompt(null);
    setRenameError(null);
    setContextMenu(null);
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

  function openCreatePrompt(kind: CreateKind, explicitParent?: string) {
    if (!project) return;
    const targetDir = explicitParent ?? activeDir ?? project.path;
    setRenamePrompt(null);
    setRenameError(null);
    setCreateName("");
    setCreateError(null);
    setActiveDir(targetDir);
    if (normPath(targetDir) !== normPath(project.path)) {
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
        normPath(createPrompt.parentDir) === normPath(project.path)
          ? null
          : createPrompt.parentDir;
      const createdPath =
        createPrompt.kind === "file"
          ? await createProjectFile(project.path, parentArg, trimmed)
          : await createProjectDir(project.path, parentArg, trimmed);

      await refreshDir(project.path, createPrompt.parentDir);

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

  function openRenamePrompt(item: DirEntryItem, parentDir: string) {
    setCreatePrompt(null);
    setCreateError(null);
    setRenameName(item.name);
    setRenameError(null);
    setRenamePrompt({ item, parentDir });
  }

  function cancelRenamePrompt() {
    if (renaming) return;
    setRenamePrompt(null);
    setRenameName("");
    setRenameError(null);
  }

  async function submitRename() {
    if (!project || !renamePrompt || renaming) return;
    const trimmed = renameName.trim();
    if (!trimmed || trimmed === renamePrompt.item.name) {
      cancelRenamePrompt();
      return;
    }
    setRenaming(true);
    setRenameError(null);
    try {
      const newPath = await renameProjectEntry(
        project.path,
        renamePrompt.item.path,
        trimmed
      );
      await refreshDir(project.path, renamePrompt.parentDir);
      if (renamePrompt.item.isDir && expanded[renamePrompt.item.path]) {
        setExpanded((prev) => {
          const next = { ...prev };
          delete next[renamePrompt.item.path];
          next[newPath] = true;
          return next;
        });
        void loadDir(project.path, newPath);
      }
      if (activeDir && normPath(activeDir) === normPath(renamePrompt.item.path)) {
        setActiveDir(newPath);
      }
      onPathChanged?.(renamePrompt.item.path, newPath);
      setRenamePrompt(null);
      setRenameName("");
    } catch (err) {
      setRenameError(err instanceof Error ? err.message : String(err));
    } finally {
      setRenaming(false);
    }
  }

  function openContextMenu(
    e: React.MouseEvent,
    item: DirEntryItem | null,
    parentDir: string
  ) {
    if (!project) return;
    e.preventDefault();
    e.stopPropagation();
    const menuWidth = 200;
    const menuHeight = item ? 350 : 180;
    const x = Math.min(e.clientX, Math.max(8, window.innerWidth - menuWidth - 8));
    const y = Math.min(e.clientY, Math.max(8, window.innerHeight - menuHeight - 8));
    setContextMenu({ x, y, item, parentDir });
  }

  function canDropInto(source: DirEntryItem, sourceParent: string, targetDir: string): boolean {
    if (normPath(sourceParent) === normPath(targetDir)) return false;
    if (source.isDir && isSameOrChildPath(targetDir, source.path)) return false;
    return true;
  }

  function canPasteInto(targetDir: string): boolean {
    if (!clipboard) return false;
    if (clipboard.item.isDir && isSameOrChildPath(targetDir, clipboard.item.path)) {
      return false;
    }
    if (
      clipboard.mode === "cut" &&
      normPath(clipboard.parentDir) === normPath(targetDir)
    ) {
      return false;
    }
    return true;
  }

  async function handlePaste(targetDir: string) {
    if (!project || !clipboard || !canPasteInto(targetDir)) return;
    const entry = clipboard;
    try {
      if (entry.mode === "cut") {
        const movedPath = await moveProjectEntry(
          project.path,
          entry.item.path,
          targetDir
        );
        await refreshDir(project.path, entry.parentDir);
        await refreshDir(project.path, targetDir);
        setExpanded((prev) => ({ ...prev, [targetDir]: true }));
        setClipboard(null);
        onPathChanged?.(entry.item.path, movedPath);
      } else {
        const copiedPath = await copyProjectEntry(
          project.path,
          entry.item.path,
          targetDir
        );
        await refreshDir(project.path, targetDir);
        if (normPath(targetDir) !== normPath(project.path)) {
          setExpanded((prev) => ({ ...prev, [targetDir]: true }));
        }
        if (!entry.item.isDir) {
          onSelectFile({ path: copiedPath });
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function executeConfirmAction() {
    if (!project || !confirmAction || confirmBusy) return;
    setConfirmBusy(true);
    setConfirmError(null);
    try {
      if (confirmAction.kind === "delete") {
        await deleteProjectEntry(project.path, confirmAction.item.path);
        await refreshDir(project.path, confirmAction.parentDir);
        if (confirmAction.item.isDir && activeDir && isSameOrChildPath(activeDir, confirmAction.item.path)) {
          setActiveDir(confirmAction.parentDir);
        }
        onPathChanged?.(confirmAction.item.path, null);
      } else {
        const movedPath = await moveProjectEntry(
          project.path,
          confirmAction.source.path,
          confirmAction.targetDir
        );
        await refreshDir(project.path, confirmAction.sourceParentDir);
        await refreshDir(project.path, confirmAction.targetDir);
        setExpanded((prev) => ({ ...prev, [confirmAction.targetDir]: true }));
        onPathChanged?.(confirmAction.source.path, movedPath);
      }
      setConfirmAction(null);
    } catch (err) {
      setConfirmError(err instanceof Error ? err.message : String(err));
    } finally {
      setConfirmBusy(false);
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

  function renderRenameRow(item: DirEntryItem, depth: number) {
    return (
      <div className="tree-create-wrap">
        <div className="tree-create-row" style={{ paddingLeft: 8 + depth * 14 }}>
          <span className="tree-chevron leaf" />
          <span className="tree-icon">
            <FileTypeIcon
              name={renameName || item.name}
              ext={
                !item.isDir && renameName.includes(".")
                  ? renameName.split(".").pop()?.toLowerCase() ?? ""
                  : item.ext
              }
              isDir={item.isDir}
              open={Boolean(expanded[item.path])}
              size={14}
            />
          </span>
          <input
            ref={renameInputRef}
            type="text"
            className="tree-create-input"
            value={renameName}
            disabled={renaming}
            aria-label={`Rename ${item.name}`}
            onChange={(e) => {
              setRenameName(e.target.value);
              if (renameError) setRenameError(null);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                void submitRename();
              } else if (e.key === "Escape") {
                e.preventDefault();
                cancelRenamePrompt();
              }
            }}
            onBlur={() => {
              if (!renameError) {
                cancelRenamePrompt();
              }
            }}
          />
        </div>
        {renameError && (
          <div className="tree-create-error" style={{ paddingLeft: 24 + depth * 14 }}>
            {renameError}
          </div>
        )}
      </div>
    );
  }

  function renderEntries(dirPath: string, depth: number) {
    const items = childrenByDir[dirPath];
    const showCreateHere =
      createPrompt && normPath(createPrompt.parentDir) === normPath(dirPath);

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
            item.isDir &&
            project &&
            activeDir &&
            normPath(activeDir) === normPath(item.path) &&
            normPath(item.path) !== normPath(project.path);
          const isDropTarget =
            item.isDir && dropTargetDir && normPath(dropTargetDir) === normPath(item.path);
          const isCut =
            clipboard?.mode === "cut" &&
            normPath(clipboard.item.path) === normPath(item.path);
          const isRenamingThis =
            renamePrompt && normPath(renamePrompt.item.path) === normPath(item.path);

          const relKey =
            !item.isDir && project && peerBadges
              ? normalizePathKey(toProjectRelativePath(item.path, project.path))
              : "";
          const filePeers = relKey && peerBadges ? peerBadges[relKey] : undefined;

          if (isRenamingThis) {
            return (
              <div key={item.path}>
                {renderRenameRow(item, depth)}
                {item.isDir && isOpen && renderEntries(item.path, depth + 1)}
              </div>
            );
          }

          return (
            <div key={item.path}>
              <button
                type="button"
                draggable
                className={`tree-row ${isSelected ? "is-selected" : ""} ${isActiveFolder ? "is-active-dir" : ""} ${isDropTarget ? "is-drop-target" : ""} ${isCut ? "is-cut" : ""}`}
                style={{ paddingLeft: 8 + depth * 14 }}
                title={
                  filePeers && filePeers.length > 0
                    ? `${item.path}\n${filePeers
                        .map(
                          (p) =>
                            `${p.mode === "write" ? "Editing" : "Reading"}: ${p.tabTitle}`
                        )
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
                onContextMenu={(e) => openContextMenu(e, item, dirPath)}
                onDragStart={(e) => {
                  setDraggedItem({ item, parentDir: dirPath });
                  e.dataTransfer.effectAllowed = "move";
                  e.dataTransfer.setData("text/plain", item.path);
                }}
                onDragEnd={() => {
                  setDraggedItem(null);
                  setDropTargetDir(null);
                }}
                onDragOver={(e) => {
                  if (!item.isDir || !draggedItem) return;
                  if (!canDropInto(draggedItem.item, draggedItem.parentDir, item.path)) {
                    return;
                  }
                  e.preventDefault();
                  e.stopPropagation();
                  e.dataTransfer.dropEffect = "move";
                  setDropTargetDir(item.path);
                }}
                onDragLeave={() => {
                  if (dropTargetDir && normPath(dropTargetDir) === normPath(item.path)) {
                    setDropTargetDir(null);
                  }
                }}
                onDrop={(e) => {
                  if (!item.isDir || !draggedItem) return;
                  e.preventDefault();
                  e.stopPropagation();
                  const { item: src, parentDir: srcParent } = draggedItem;
                  setDraggedItem(null);
                  setDropTargetDir(null);
                  if (!canDropInto(src, srcParent, item.path)) return;
                  setConfirmError(null);
                  setConfirmAction({
                    kind: "move",
                    source: src,
                    sourceParentDir: srcParent,
                    targetDir: item.path,
                  });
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

  const rootIsDropTarget = Boolean(
    project && dropTargetDir && normPath(dropTargetDir) === normPath(project.path)
  );

  return (
    <aside className="left-sidebar" aria-label="Project files">
      <div className="left-sidebar-header">
        <div
          className="left-sidebar-title"
          title={
            project
              ? `Project root: ${project.path} (click to target root for new items)`
              : "Files"
          }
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

      <div
        className={`left-sidebar-body ${rootIsDropTarget ? "is-drop-target" : ""}`}
        onContextMenu={(e) => {
          if (!project) return;
          openContextMenu(e, null, project.path);
        }}
        onDragOver={(e) => {
          if (!project || !draggedItem) return;
          if (!canDropInto(draggedItem.item, draggedItem.parentDir, project.path)) {
            return;
          }
          e.preventDefault();
          e.dataTransfer.dropEffect = "move";
          setDropTargetDir(project.path);
        }}
        onDragLeave={(e) => {
          if (e.currentTarget === e.target && rootIsDropTarget) {
            setDropTargetDir(null);
          }
        }}
        onDrop={(e) => {
          if (!project || !draggedItem) return;
          e.preventDefault();
          const { item: src, parentDir: srcParent } = draggedItem;
          setDraggedItem(null);
          setDropTargetDir(null);
          if (!canDropInto(src, srcParent, project.path)) return;
          setConfirmError(null);
          setConfirmAction({
            kind: "move",
            source: src,
            sourceParentDir: srcParent,
            targetDir: project.path,
          });
        }}
      >
        {!project ? (
          <div className="tree-empty">Select a project to browse files.</div>
        ) : error ? (
          <div className="tree-error">{error}</div>
        ) : (
          renderEntries(project.path, 0)
        )}
      </div>

      {contextMenu && project && (
        <div
          className="tab-context-menu"
          style={{ left: contextMenu.x, top: contextMenu.y }}
          role="menu"
          onMouseDown={(e) => e.stopPropagation()}
        >
          {contextMenu.item && !contextMenu.item.isDir && (
            <>
              <button
                type="button"
                className="tab-context-item"
                onClick={() => {
                  onSelectFile({ path: contextMenu.item!.path });
                  setContextMenu(null);
                }}
              >
                Open Preview
              </button>
              <div className="tab-context-sep" />
            </>
          )}
          <button
            type="button"
            className="tab-context-item"
            onClick={() => {
              const targetDir = contextMenu.item
                ? contextMenu.item.isDir
                  ? contextMenu.item.path
                  : getParentDir(contextMenu.item.path, project.path)
                : project.path;
              setContextMenu(null);
              openCreatePrompt("file", targetDir);
            }}
          >
            New File
          </button>
          <button
            type="button"
            className="tab-context-item"
            onClick={() => {
              const targetDir = contextMenu.item
                ? contextMenu.item.isDir
                  ? contextMenu.item.path
                  : getParentDir(contextMenu.item.path, project.path)
                : project.path;
              setContextMenu(null);
              openCreatePrompt("dir", targetDir);
            }}
          >
            New Folder
          </button>
          <div className="tab-context-sep" />
          {contextMenu.item && (
            <>
              <button
                type="button"
                className="tab-context-item"
                onClick={() => {
                  const { item, parentDir } = contextMenu;
                  setContextMenu(null);
                  setClipboard({ mode: "cut", item: item!, parentDir });
                }}
              >
                Cut
              </button>
              <button
                type="button"
                className="tab-context-item"
                onClick={() => {
                  const { item, parentDir } = contextMenu;
                  setContextMenu(null);
                  setClipboard({ mode: "copy", item: item!, parentDir });
                }}
              >
                Copy
              </button>
            </>
          )}
          <button
            type="button"
            className="tab-context-item"
            disabled={
              !canPasteInto(
                contextMenu.item
                  ? contextMenu.item.isDir
                    ? contextMenu.item.path
                    : getParentDir(contextMenu.item.path, project.path)
                  : project.path
              )
            }
            onClick={() => {
              const targetDir = contextMenu.item
                ? contextMenu.item.isDir
                  ? contextMenu.item.path
                  : getParentDir(contextMenu.item.path, project.path)
                : project.path;
              setContextMenu(null);
              void handlePaste(targetDir);
            }}
          >
            Paste{clipboard ? ` (${clipboard.item.name})` : ""}
          </button>
          <div className="tab-context-sep" />
          {contextMenu.item && (
            <button
              type="button"
              className="tab-context-item"
              onClick={() => {
                const { item, parentDir } = contextMenu;
                setContextMenu(null);
                openRenamePrompt(item!, parentDir);
              }}
            >
              Rename
            </button>
          )}
          <button
            type="button"
            className="tab-context-item"
            onClick={() => {
              const p = contextMenu.item?.path ?? project.path;
              void navigator.clipboard?.writeText(p).catch(() => {});
              setContextMenu(null);
            }}
          >
            Copy Path
          </button>
          {contextMenu.item && (
            <button
              type="button"
              className="tab-context-item"
              onClick={() => {
                const rel = toProjectRelativePath(contextMenu.item!.path, project.path);
                void navigator.clipboard?.writeText(rel).catch(() => {});
                setContextMenu(null);
              }}
            >
              Copy Relative Path
            </button>
          )}
          <button
            type="button"
            className="tab-context-item"
            onClick={() => {
              const p = contextMenu.item?.path ?? project.path;
              setContextMenu(null);
              void revealInExplorer(project.path, p).catch(() => {});
            }}
          >
            Reveal in Explorer
          </button>
          {contextMenu.item && (
            <>
              <div className="tab-context-sep" />
              <button
                type="button"
                className="tab-context-item tree-context-danger"
                onClick={() => {
                  const { item, parentDir } = contextMenu;
                  setContextMenu(null);
                  setConfirmError(null);
                  setConfirmAction({ kind: "delete", item: item!, parentDir });
                }}
              >
                Delete
              </button>
            </>
          )}
        </div>
      )}

      {confirmAction && project && (
        <div
          className="tree-confirm-backdrop"
          role="dialog"
          aria-modal="true"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !confirmBusy) {
              setConfirmAction(null);
              setConfirmError(null);
            }
          }}
        >
          <div className="tree-confirm-dialog">
            <div className="tree-confirm-title">
              {confirmAction.kind === "delete"
                ? `Move ${confirmAction.item.isDir ? "folder" : "file"} to Recycle Bin?`
                : `Move ${confirmAction.source.isDir ? "folder" : "file"}?`}
            </div>
            <div className="tree-confirm-body">
              {confirmAction.kind === "delete" ? (
                <>
                  <div>
                    Move <strong>{confirmAction.item.name}</strong>
                    {confirmAction.item.isDir ? " and all of its contents" : ""} to the
                    Recycle Bin?
                  </div>
                  <div className="tree-confirm-path">
                    {displayRelative(confirmAction.item.path, project.path)}
                  </div>
                </>
              ) : (
                <>
                  <div>
                    Move <strong>{confirmAction.source.name}</strong> to{" "}
                    <strong>{displayRelative(confirmAction.targetDir, project.path)}</strong>?
                  </div>
                  <div className="tree-confirm-path">
                    {displayRelative(confirmAction.source.path, project.path)} →{" "}
                    {displayRelative(confirmAction.targetDir, project.path)}
                  </div>
                </>
              )}
            </div>
            {confirmError && <div className="tree-confirm-error">{confirmError}</div>}
            <div className="tree-confirm-actions">
              <button
                type="button"
                className="preview-btn"
                disabled={confirmBusy}
                onClick={() => {
                  setConfirmAction(null);
                  setConfirmError(null);
                }}
              >
                Cancel
              </button>
              <button
                type="button"
                className={`preview-btn ${
                  confirmAction.kind === "delete"
                    ? "tree-confirm-btn-danger"
                    : "preview-btn-primary"
                }`}
                disabled={confirmBusy}
                onClick={() => void executeConfirmAction()}
              >
                {confirmBusy
                  ? confirmAction.kind === "delete"
                    ? "Deleting..."
                    : "Moving..."
                  : confirmAction.kind === "delete"
                    ? "Delete"
                    : "Move"}
              </button>
            </div>
          </div>
        </div>
      )}
    </aside>
  );
});
