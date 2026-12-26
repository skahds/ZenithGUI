import { useState } from "react";
import type {
  BackgroundFit,
  CursorEffectKind,
  ThemeCatalog,
  ThemeSettings,
} from "../themes";

interface ThemePopoverProps {
  settings: ThemeSettings;
  catalog: ThemeCatalog;
  loading: boolean;
  onChange: (next: ThemeSettings) => void;
  onReload: (folder?: string) => void;
  onOpenFolder: () => void;
  onClose: () => void;
}

const CURSOR_EFFECT_OPTIONS: { id: CursorEffectKind; label: string }[] = [
  { id: "none", label: "Off" },
  { id: "spotlight", label: "Spotlight" },
  { id: "bokeh", label: "Bokeh Drift" },
  { id: "grid", label: "Pulse Grid" },
];

const FIT_OPTIONS: { id: BackgroundFit; label: string }[] = [
  { id: "cover", label: "Cover" },
  { id: "contain", label: "Contain" },
  { id: "tile", label: "Tile" },
];

export function ThemePopover({
  settings,
  catalog,
  loading,
  onChange,
  onReload,
  onOpenFolder,
  onClose,
}: ThemePopoverProps) {
  const [folderDraft, setFolderDraft] = useState(settings.folder);

  function commitFolder() {
    const trimmed = folderDraft.trim();
    if (!trimmed) return;
    onChange({ ...settings, folder: trimmed });
    onReload(trimmed);
  }

  return (
    <div
      className="theme-popover"
      role="dialog"
      aria-label="Appearance & Themes"
      onClick={(e) => e.stopPropagation()}
    >
      <div className="theme-popover-header">
        <span>Appearance</span>
        <button
          type="button"
          className="icon-btn"
          title="Close"
          onClick={onClose}
        >
          ✕
        </button>
      </div>

      <div className="theme-group">
        <label className="theme-label">Themes Folder</label>
        <div className="theme-folder-row">
          <input
            type="text"
            className="theme-input"
            value={folderDraft}
            onChange={(e) => setFolderDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") commitFolder();
            }}
            placeholder="D:\ZenithThemes"
          />
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={loading}
            onClick={commitFolder}
            title="Reload themes folder"
          >
            {loading ? "…" : "Reload"}
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={onOpenFolder}
            title="Open folder in Explorer"
          >
            Open
          </button>
        </div>
        {!catalog.exists && (
          <div className="theme-hint">Folder not found yet — click Open to create it.</div>
        )}
      </div>

      <div className="theme-group">
        <label className="theme-label" htmlFor="theme-palette-select">
          Color Palette
        </label>
        <select
          id="theme-palette-select"
          className="theme-select"
          value={settings.paletteId ?? ""}
          onChange={(e) =>
            onChange({
              ...settings,
              paletteId: e.target.value || null,
            })
          }
        >
          <option value="">Built-in Default (Slate Teal)</option>
          {catalog.palettes.map((p) => (
            <option key={p.id} value={p.id}>
              {p.label}
            </option>
          ))}
        </select>
      </div>

      <div className="theme-group">
        <label className="theme-label" htmlFor="theme-bg-select">
          Chat Background
        </label>
        <select
          id="theme-bg-select"
          className="theme-select"
          value={settings.backgroundPath ?? ""}
          onChange={(e) =>
            onChange({
              ...settings,
              backgroundPath: e.target.value || null,
            })
          }
        >
          <option value="">None</option>
          {catalog.backgrounds.map((bg) => (
            <option key={bg.path} value={bg.path}>
              {bg.label} ({bg.ext})
            </option>
          ))}
        </select>
        {catalog.backgrounds.length === 0 && (
          <div className="theme-hint">
            Drop images or loops into <code>backgrounds\</code> to use them here.
          </div>
        )}
        {settings.backgroundPath && (
          <div className="theme-bg-controls">
            <div className="theme-slider-row">
              <span>Opacity</span>
              <input
                type="range"
                min={0.05}
                max={1}
                step={0.05}
                value={settings.backgroundOpacity}
                onChange={(e) =>
                  onChange({
                    ...settings,
                    backgroundOpacity: Number(e.target.value),
                  })
                }
              />
            </div>
            <div className="theme-slider-row">
              <span>Dim</span>
              <input
                type="range"
                min={0}
                max={0.85}
                step={0.05}
                value={settings.backgroundDim}
                onChange={(e) =>
                  onChange({
                    ...settings,
                    backgroundDim: Number(e.target.value),
                  })
                }
              />
            </div>
            <div className="theme-slider-row">
              <span>Blur</span>
              <input
                type="range"
                min={0}
                max={20}
                step={1}
                value={settings.backgroundBlur}
                onChange={(e) =>
                  onChange({
                    ...settings,
                    backgroundBlur: Number(e.target.value),
                  })
                }
              />
            </div>
            <div className="theme-chip-row">
              {FIT_OPTIONS.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  className={`frame-chip ${settings.backgroundFit === opt.id ? "selected" : ""}`}
                  onClick={() => onChange({ ...settings, backgroundFit: opt.id })}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>

      <div className="theme-group">
        <div className="theme-label">Cursor Background FX</div>
        <div className="theme-chip-row">
          {CURSOR_EFFECT_OPTIONS.map((opt) => (
            <button
              key={opt.id}
              type="button"
              className={`frame-chip ${settings.cursorEffect === opt.id ? "selected" : ""}`}
              onClick={() => onChange({ ...settings, cursorEffect: opt.id })}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      <div className="theme-group">
        <label className="theme-label" htmlFor="theme-char-select">
          Sidebar Companion
        </label>
        <select
          id="theme-char-select"
          className="theme-select"
          value={settings.characterId ?? ""}
          onChange={(e) =>
            onChange({
              ...settings,
              characterId: e.target.value || null,
            })
          }
        >
          <option value="">Hidden</option>
          {catalog.characters.map((ch) => (
            <option key={ch.id} value={ch.id}>
              {ch.label}
            </option>
          ))}
        </select>
        {settings.characterId && (
          <div className="theme-slider-row">
            <span>Size</span>
            <input
              type="range"
              min={0.65}
              max={1.35}
              step={0.05}
              value={settings.characterScale}
              onChange={(e) =>
                onChange({
                  ...settings,
                  characterScale: Number(e.target.value),
                })
              }
            />
          </div>
        )}
      </div>
    </div>
  );
}
