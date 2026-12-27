import type { FilePreviewTarget, Project, TabSession } from "../types";

export interface TabContextMenuProps {
  menu: { tabId: string; x: number; y: number } | null;
  tabs: TabSession[];
  onClose: () => void;
  onHandoffTab: (tabId: string) => void;
  onAskPeerReview: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  onCloseOtherTabs: (tabId: string) => void;
  onCloseTabsToLeft: (tabId: string) => void;
  onCloseTabsToRight: (tabId: string) => void;
}

export function TabContextMenu({
  menu,
  tabs,
  onClose,
  onHandoffTab,
  onAskPeerReview,
  onCloseTab,
  onCloseOtherTabs,
  onCloseTabsToLeft,
  onCloseTabsToRight,
}: TabContextMenuProps) {
  if (!menu) return null;
  const idx = tabs.findIndex((t) => t.id === menu.tabId);
  const hasOthers = tabs.length > 1;
  const hasLeft = idx > 0;
  const hasRight = idx >= 0 && idx < tabs.length - 1;
  const menuTab = idx >= 0 ? tabs[idx] : null;
  const canTransfer = Boolean(menuTab?.projectId && menuTab.messages.length > 0);

  return (
    <div
      className="tab-context-menu"
      style={{ left: menu.x, top: menu.y }}
      role="menu"
      onMouseDown={(e) => e.stopPropagation()}
    >
      <button
        type="button"
        className="tab-context-item"
        disabled={!canTransfer}
        onClick={() => {
          onHandoffTab(menu.tabId);
          onClose();
        }}
      >
        Hand off to New Tab
      </button>
      <button
        type="button"
        className="tab-context-item"
        disabled={!canTransfer}
        onClick={() => {
          onAskPeerReview(menu.tabId);
          onClose();
        }}
      >
        Ask Peer to Review
      </button>
      <div className="tab-context-sep" />
      <button
        type="button"
        className="tab-context-item"
        onClick={() => {
          onCloseTab(menu.tabId);
          onClose();
        }}
      >
        Close Session
      </button>
      <div className="tab-context-sep" />
      <button
        type="button"
        className="tab-context-item"
        disabled={!hasOthers}
        onClick={() => {
          onCloseOtherTabs(menu.tabId);
          onClose();
        }}
      >
        Close All Other Sessions
      </button>
      <button
        type="button"
        className="tab-context-item"
        disabled={!hasLeft}
        onClick={() => {
          onCloseTabsToLeft(menu.tabId);
          onClose();
        }}
      >
        Close Above
      </button>
      <button
        type="button"
        className="tab-context-item"
        disabled={!hasRight}
        onClick={() => {
          onCloseTabsToRight(menu.tabId);
          onClose();
        }}
      >
        Close Below
      </button>
    </div>
  );
}

export interface FileContextMenuProps {
  menu: { path: string; x: number; y: number } | null;
  activeProject: Project | null;
  onClose: () => void;
  onRevealInExplorer: (projPath: string, filePath: string) => void;
  onOpenFileFromChat: (target: FilePreviewTarget) => void;
}

export function FileContextMenu({
  menu,
  activeProject,
  onClose,
  onRevealInExplorer,
  onOpenFileFromChat,
}: FileContextMenuProps) {
  if (!menu) return null;

  return (
    <div
      className="tab-context-menu"
      style={{ left: menu.x, top: menu.y }}
      role="menu"
      onMouseDown={(e) => e.stopPropagation()}
    >
      <button
        type="button"
        className="tab-context-item"
        onClick={() => {
          void navigator.clipboard?.writeText(menu.path).catch(() => {});
          onClose();
        }}
      >
        Copy Path
      </button>
      <button
        type="button"
        className="tab-context-item"
        onClick={() => {
          const targetPath = menu.path;
          const projPath = activeProject?.path ?? "";
          onClose();
          onRevealInExplorer(projPath, targetPath);
        }}
      >
        Open in File Explorer
      </button>
      <div className="tab-context-sep" />
      <button
        type="button"
        className="tab-context-item"
        onClick={() => {
          onOpenFileFromChat({ path: menu.path });
          onClose();
        }}
      >
        Open in Side Panel
      </button>
    </div>
  );
}
