import { useRef } from "react";
import type { DraftAttachment, Project, TabSession } from "../../types";

interface MobileComposerProps {
  activeTab: TabSession | null;
  activeProject: Project | null;
  isBusy: boolean;
  composerText: string;
  draftAttachments: DraftAttachment[];
  onComposerTextChange: (value: string) => void;
  onRemoveAttachment: (id: string) => void;
  onFilePick: (e: React.ChangeEvent<HTMLInputElement>) => void;
  onSend: () => void;
  onCancel: () => void;
}

export function MobileComposer({
  activeTab,
  activeProject,
  isBusy,
  composerText,
  draftAttachments,
  onComposerTextChange,
  onRemoveAttachment,
  onFilePick,
  onSend,
  onCancel,
}: MobileComposerProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  return (
    <footer className="m-composer">
      {draftAttachments.length > 0 && (
        <div className="m-draft-imgs">
          {draftAttachments.map((a) => (
            <span key={a.id} className="m-draft-img-chip">
              <span>{a.name}</span>
              <button
                style={{
                  background: "none",
                  border: "none",
                  color: "var(--text-muted)",
                  padding: 0,
                  cursor: "pointer",
                }}
                onClick={() => onRemoveAttachment(a.id)}
              >
                ×
              </button>
            </span>
          ))}
        </div>
      )}
      <div className="m-composer-row">
        <input
          ref={fileInputRef}
          type="file"
          accept="image/*"
          style={{ display: "none" }}
          onChange={onFilePick}
        />
        <button
          className="m-icon-btn"
          style={{ height: 40, padding: "0 11px" }}
          onClick={() => fileInputRef.current?.click()}
          title="Attach image"
        >
          Img
        </button>
        <textarea
          className="m-textarea"
          rows={1}
          placeholder={activeProject ? "Message agent…" : "Create a chat first…"}
          value={composerText}
          onChange={(e) => onComposerTextChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void onSend();
            }
          }}
        />
        {isBusy ? (
          <button
            className="m-btn danger"
            style={{ height: 40 }}
            onClick={onCancel}
          >
            Stop
          </button>
        ) : (
          <button
            className="m-btn primary"
            style={{ height: 40 }}
            disabled={!activeTab || !activeProject}
            onClick={onSend}
          >
            Send
          </button>
        )}
      </div>
    </footer>
  );
}
