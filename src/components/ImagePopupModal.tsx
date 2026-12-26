import { memo, useEffect, useMemo, useState } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { readFilePreview, revealInExplorer } from "../cliAdapter";
import { UiIcons } from "../icons";
import { isTauriRuntime } from "../platform";
import type { FilePreviewData, FilePreviewTarget, Project } from "../types";

interface ImagePopupModalProps {
  project: Project | null;
  target: FilePreviewTarget | null;
  onClose: () => void;
  onOpenInPreview: (target: FilePreviewTarget) => void;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export const ImagePopupModal = memo(function ImagePopupModal({
  project,
  target,
  onClose,
  onOpenInPreview,
}: ImagePopupModalProps) {
  const [data, setData] = useState<FilePreviewData | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [explorerError, setExplorerError] = useState<string | null>(null);

  useEffect(() => {
    if (!target) {
      setData(null);
      setError(null);
      setExplorerError(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    setExplorerError(null);

    readFilePreview(project?.path ?? "", target.path)
      .then((res) => {
        if (!cancelled) setData(res);
      })
      .catch((err) => {
        if (!cancelled) {
          setData(null);
          setError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [target?.path, project?.path]);

  useEffect(() => {
    if (!target) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [target, onClose]);

  const imageSrc = useMemo(() => {
    if (!data || data.kind !== "image") return null;
    return data.content ?? (isTauriRuntime() ? convertFileSrc(data.path) : null);
  }, [data]);

  if (!target) return null;

  const displayPath = data?.path ?? target.path;
  const fileName = data?.name ?? (target.path.split(/[/\\]/).pop() || target.path);

  async function handleOpenExplorer() {
    setExplorerError(null);
    try {
      await revealInExplorer(project?.path ?? "", displayPath);
    } catch (err) {
      setExplorerError(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <div
      className="image-popup-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={`Image preview: ${fileName}`}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="image-popup-card">
        <div className="image-popup-header">
          <div className="image-popup-title-wrap" title={displayPath}>
            <span className="image-popup-filename">{fileName}</span>
            {data && (
              <span className="preview-meta-chip">{formatBytes(data.size)}</span>
            )}
          </div>
          <div className="image-popup-actions">
            <button
              type="button"
              className="image-popup-btn primary"
              onClick={() => {
                onOpenInPreview(target);
                onClose();
              }}
              title="Open this image in the side preview pane"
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
                <rect x="3" y="3" width="18" height="18" rx="2" />
                <line x1="9" y1="3" x2="9" y2="21" />
              </svg>
              <span>Open in Preview</span>
            </button>
            <button
              type="button"
              className="image-popup-btn"
              onClick={() => void handleOpenExplorer()}
              title="Show file in File Explorer"
            >
              <UiIcons.Folder size={13} />
              <span>Open in Explorer</span>
            </button>
            <button
              type="button"
              className="preview-icon-btn"
              onClick={onClose}
              title="Close (Esc)"
            >
              <UiIcons.Close />
            </button>
          </div>
        </div>

        <div className="image-popup-subpath" title={displayPath}>
          {displayPath}
        </div>

        {explorerError && (
          <div className="image-popup-error-bar">{explorerError}</div>
        )}

        <div className="image-popup-body">
          {loading && <div className="preview-state">Loading image...</div>}
          {!loading && error && <div className="preview-error">{error}</div>}
          {!loading && !error && data && data.kind === "image" && imageSrc && (
            <img
              src={imageSrc}
              alt={data.name}
              className="image-popup-img"
              decoding="async"
            />
          )}
          {!loading && !error && data && data.kind !== "image" && (
            <div className="preview-state">
              {data.note ?? "Unable to display image."}
            </div>
          )}
        </div>
      </div>
    </div>
  );
});
