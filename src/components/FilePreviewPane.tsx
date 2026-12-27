import { memo, useEffect, useMemo, useState } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { readFilePreview, writeProjectFile } from "../cliAdapter";
import { FileTypeIcon } from "../fileIcons";
import { renderHighlightedCode } from "../highlight";
import { UiIcons } from "../icons";
import { isTauriRuntime } from "../platform";
import type { FilePreviewData, FilePreviewTarget, Project } from "../types";

interface FilePreviewPaneProps {
  project: Project | null;
  target: FilePreviewTarget | null;
  width?: number;
  isResizing?: boolean;
  onClose: () => void;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export const FilePreviewPane = memo(function FilePreviewPane({
  project,
  target,
  width,
  isResizing,
  onClose,
}: FilePreviewPaneProps) {
  const [data, setData] = useState<FilePreviewData | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [imageActualSize, setImageActualSize] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    setEditing(false);
    setDraft("");
    setSaveError(null);
  }, [target?.path]);

  useEffect(() => {
    if (!target) {
      setData(null);
      setError(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    setImageActualSize(false);

    readFilePreview(project?.path ?? "", target.path)
      .then((res) => {
        if (!cancelled) {
          setData(res);
        }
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
  }, [target?.path, project?.path, reloadTick]);

  useEffect(() => {
    if (!data || data.kind !== "text" || !target?.lineStart) return;
    const el = document.getElementById(`preview-line-${target.lineStart}`);
    if (el) {
      el.scrollIntoView({ block: "center", behavior: "smooth" });
    }
  }, [data, target?.lineStart, target?.lineEnd]);

  const mediaSrc = useMemo(() => {
    if (!data) return null;
    if (data.kind !== "image" && data.kind !== "audio" && data.kind !== "video") {
      return null;
    }
    return data.content ?? (isTauriRuntime() ? convertFileSrc(data.path) : null);
  }, [data]);

  const highlightedCode = useMemo(() => {
    if (!data || data.kind !== "text" || data.content === null) return null;
    return renderHighlightedCode(
      data.content,
      data.language,
      target?.lineStart,
      target?.lineEnd
    );
  }, [data, target?.lineStart, target?.lineEnd]);

  if (!target) return null;

  const displayPath = data?.path ?? target.path;
  const fileName =
    data?.name ?? (target.path.split(/[/\\]/).pop() || target.path);
  const fileExt =
    data?.ext ??
    (fileName.includes(".") ? fileName.split(".").pop()?.toLowerCase() ?? "" : "");

  const canEdit = Boolean(
    project && data && data.kind === "text" && data.content !== null && !data.truncated
  );
  const isDirty = editing && data?.content !== undefined && draft !== data.content;

  function handleStartEdit() {
    if (!canEdit || !data || data.content === null) return;
    setDraft(data.content);
    setSaveError(null);
    setEditing(true);
  }

  function handleCancelEdit() {
    if (saving) return;
    setEditing(false);
    setDraft("");
    setSaveError(null);
  }

  async function handleSave() {
    if (!project || !data || !editing || saving) return;
    setSaving(true);
    setSaveError(null);
    try {
      const size = await writeProjectFile(project.path, data.path, draft);
      setData((prev) => (prev ? { ...prev, content: draft, size } : prev));
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  function handleCopyPath() {
    navigator.clipboard?.writeText(displayPath).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    }).catch(() => {});
  }

  return (
    <section
      className={`preview-pane ${isResizing ? "resizing" : ""}`}
      style={width ? { width, minWidth: width, maxWidth: width } : undefined}
      aria-label="File preview"
    >
      <div className="preview-header">
        <div className="preview-title-wrap" title={displayPath}>
          <FileTypeIcon name={fileName} ext={fileExt} isDir={false} size={15} />
          <span className="preview-filename">
            {fileName}
            {isDirty && (
              <span className="preview-dirty-dot" title="Unsaved changes">
                •
              </span>
            )}
          </span>
          {target.lineStart !== undefined && (
            <span className="preview-line-badge">
              L{target.lineStart}
              {target.lineEnd && target.lineEnd !== target.lineStart
                ? `-${target.lineEnd}`
                : ""}
            </span>
          )}
          {data && (
            <span className="preview-meta-chip">{formatBytes(data.size)}</span>
          )}
          {data && data.kind === "text" && data.language !== "text" && (
            <span className="preview-meta-chip">{data.language}</span>
          )}
        </div>

        <div className="preview-actions">
          {data?.kind === "text" && data.content !== null && !editing && (
            <button
              type="button"
              className="preview-btn"
              onClick={handleStartEdit}
              disabled={!canEdit}
              title={
                data.truncated
                  ? "Editing disabled for truncated files (> 512 KB)"
                  : "Edit file"
              }
            >
              Edit
            </button>
          )}
          {editing && (
            <>
              <button
                type="button"
                className="preview-btn preview-btn-primary"
                onClick={() => void handleSave()}
                disabled={saving || !isDirty}
                title="Save file (Ctrl+S)"
              >
                {saving ? "Saving..." : "Save"}
              </button>
              <button
                type="button"
                className="preview-btn"
                onClick={handleCancelEdit}
                disabled={saving}
                title="Exit edit mode"
              >
                Done
              </button>
            </>
          )}
          {data?.kind === "image" && (
            <button
              type="button"
              className="preview-btn"
              onClick={() => setImageActualSize((v) => !v)}
              title="Toggle fit vs 100% size"
            >
              {imageActualSize ? "Fit" : "100%"}
            </button>
          )}
          <button
            type="button"
            className="preview-btn"
            onClick={handleCopyPath}
            title="Copy full file path"
          >
            {copied ? "Copied" : "Copy path"}
          </button>
          <button
            type="button"
            className="preview-icon-btn"
            onClick={() => setReloadTick((n) => n + 1)}
            title="Reload file"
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
          <button
            type="button"
            className="preview-icon-btn"
            onClick={onClose}
            title="Close preview (Esc)"
          >
            <UiIcons.Close />
          </button>
        </div>
      </div>

      <div className="preview-subpath" title={displayPath}>
        {displayPath}
      </div>

      {data?.note && <div className="preview-notice">{data.note}</div>}
      {saveError && <div className="preview-notice preview-save-error">{saveError}</div>}

      <div className="preview-body">
        {loading && <div className="preview-state">Loading preview...</div>}
        {!loading && error && <div className="preview-error">{error}</div>}

        {!loading && !error && data && data.kind === "image" && mediaSrc && (
          <div className={`preview-media-wrap ${imageActualSize ? "actual-size" : ""}`}>
            <img
              src={mediaSrc}
              alt={data.name}
              className="preview-image"
              decoding="async"
            />
          </div>
        )}

        {!loading && !error && data && data.kind === "audio" && mediaSrc && (
          <div className="preview-audio-card">
            <FileTypeIcon name={data.name} ext={data.ext} isDir={false} size={36} />
            <div className="preview-audio-name">{data.name}</div>
            <div className="preview-audio-meta">
              {data.mime} · {formatBytes(data.size)}
            </div>
            <audio controls src={mediaSrc} className="preview-audio-player" />
          </div>
        )}

        {!loading && !error && data && data.kind === "video" && mediaSrc && (
          <div className="preview-media-wrap">
            <video controls src={mediaSrc} className="preview-video" />
          </div>
        )}

        {!loading && !error && data && data.kind === "text" && data.content !== null && (
          editing ? (
            <textarea
              className="preview-editor"
              value={draft}
              spellCheck={false}
              autoFocus
              aria-label={`Edit ${data.name}`}
              onChange={(e) => {
                setDraft(e.target.value);
                if (saveError) setSaveError(null);
              }}
              onKeyDown={(e) => {
                if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
                  e.preventDefault();
                  void handleSave();
                } else if (e.key === "Escape" && !isDirty) {
                  e.preventDefault();
                  handleCancelEdit();
                }
              }}
            />
          ) : (
            <div className="preview-code-scroll">{highlightedCode}</div>
          )
        )}

        {!loading && !error && data && data.kind === "binary" && (
          <div className="preview-state">
            <FileTypeIcon name={data.name} ext={data.ext} isDir={false} size={32} />
            <div>{data.note ?? "Binary file preview is not supported."}</div>
          </div>
        )}
      </div>
    </section>
  );
});
