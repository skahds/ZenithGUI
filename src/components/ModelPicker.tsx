import { useEffect, useMemo, useRef, useState } from "react";
import { isTauriRuntime } from "../platform";
import {
  HARNESS_META,
  type HarnessAvailability,
  type HarnessKind,
  type ModelOption,
} from "../types";
import {
  effortIndex,
  formatEffortLabel,
  groupModels,
  pickBestVariant,
} from "../modelUtils";
import { UiIcons } from "../icons";

interface ModelPickerProps {
  harness: HarnessKind;
  model: string;
  effort?: string;
  roleLabel?: string;
  disabled?: boolean;
  availability: Record<HarnessKind, HarnessAvailability>;
  modelsByHarness: Record<HarnessKind, ModelOption[]>;
  modelsLoading: boolean;
  onSelect: (harness: HarnessKind, model: string) => void;
  onChangeEffort?: (effort: string) => void;
  onRefresh: () => void;
}

const HARNESS_ORDER: HarnessKind[] = ["agy", "claude", "dsh", "codex", "mock"];
const FAVORITES_STORAGE_KEY = "zenith.favoriteModels";

function loadFavoriteModels(): Set<string> {
  try {
    const raw = window.localStorage.getItem(FAVORITES_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? new Set(parsed.filter((v): v is string => typeof v === "string"))
      : new Set();
  } catch {
    return new Set();
  }
}

function favoriteKey(harness: HarnessKind, groupKey: string): string {
  return `${harness}:${groupKey}`;
}

export function ModelPicker({
  harness,
  model,
  effort,
  roleLabel,
  disabled,
  availability,
  modelsByHarness,
  modelsLoading,
  onSelect,
  onChangeEffort,
  onRefresh,
}: ModelPickerProps) {
  const [modelOpen, setModelOpen] = useState(false);
  const [customModel, setCustomModel] = useState("");
  const [customHarness, setCustomHarness] = useState<HarnessKind>(harness);
  const [favorites, setFavorites] = useState<Set<string>>(() => loadFavoriteModels());
  const rootRef = useRef<HTMLDivElement | null>(null);
  const inTauri = isTauriRuntime();

  function toggleFavorite(h: HarnessKind, groupKey: string) {
    const key = favoriteKey(h, groupKey);
    setFavorites((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      try {
        window.localStorage.setItem(
          FAVORITES_STORAGE_KEY,
          JSON.stringify(Array.from(next))
        );
      } catch {
        // ignore storage errors
      }
      return next;
    });
  }

  useEffect(() => {
    setCustomHarness(harness);
  }, [harness]);

  useEffect(() => {
    if (disabled) setModelOpen(false);
  }, [disabled]);

  useEffect(() => {
    if (!modelOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setModelOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setModelOpen(false);
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [modelOpen]);

  const columns = useMemo(() => {
    return HARNESS_ORDER.filter((h) => {
      if (inTauri && h === "mock") return false;
      const avail = availability[h]?.available ?? HARNESS_META[h].available;
      if (!avail) return false;
      const items = modelsByHarness[h];
      return Array.isArray(items) && items.length > 0;
    }).map((h) => {
      const grouped = groupModels(modelsByHarness[h]);
      // Because .model-picker-list uses flex-direction: column-reverse,
      // putting favorites FIRST in DOM order places them at the VERY BOTTOM visually.
      const favs: typeof grouped = [];
      const rest: typeof grouped = [];
      for (const g of grouped) {
        if (favorites.has(favoriteKey(h, g.key))) favs.push(g);
        else rest.push(g);
      }
      return {
        harness: h,
        label: HARNESS_META[h].shortLabel,
        fullLabel: HARNESS_META[h].label,
        groups: [...favs, ...rest],
      };
    });
  }, [availability, favorites, harness, inTauri, modelsByHarness]);

  const activeGroupInfo = useMemo(() => {
    const groups = groupModels(modelsByHarness[harness] ?? []);
    for (const g of groups) {
      const idx = g.variants.findIndex((v) => v.id === model);
      if (idx !== -1) {
        return {
          group: g,
          variantIndex: idx,
          variant: g.variants[idx],
        };
      }
    }
    return null;
  }, [harness, model, modelsByHarness]);

  const activeLabel = activeGroupInfo
    ? activeGroupInfo.group.baseLabel
    : model || "Default";
  const activeEffortVariants =
    activeGroupInfo && activeGroupInfo.group.variants.length > 1
      ? activeGroupInfo.group.variants
      : null;
  const activeExplicitEfforts =
    !activeEffortVariants &&
    activeGroupInfo?.variant.efforts &&
    activeGroupInfo.variant.efforts.length > 1
      ? activeGroupInfo.variant.efforts
      : null;
  const currentEffortIndex = activeGroupInfo ? activeGroupInfo.variantIndex : 0;
  const currentEffort = activeGroupInfo?.variant.effort ?? null;

  const explicitEffortIndex = effortIndex(activeExplicitEfforts, effort);

  const targetCustomHarness = useMemo(() => {
    if (columns.some((c) => c.harness === customHarness)) return customHarness;
    return columns[0]?.harness ?? harness;
  }, [columns, customHarness, harness]);

  function handleApplyCustom() {
    const trimmed = customModel.trim();
    if (!trimmed) return;
    onSelect(targetCustomHarness, trimmed);
    setCustomModel("");
    setModelOpen(false);
  }

  return (
    <div className="model-picker-group" ref={rootRef}>
      <div className="model-picker">
        <button
          type="button"
          className={`model-picker-trigger ${modelOpen ? "open" : ""}`}
          aria-label={roleLabel ? `${roleLabel} model, ${HARNESS_META[harness].label} ${activeLabel}` : undefined}
          aria-haspopup="dialog"
          aria-expanded={modelOpen && !disabled}
          disabled={disabled}
          onClick={() => {
            setModelOpen((v) => !v);
          }}
          title={`${HARNESS_META[harness].label} · ${model}`}
        >
          <span className={`model-picker-family family-${harness}`}>
            {HARNESS_META[harness].shortLabel}
          </span>
          <span className="model-picker-sep">·</span>
          <span className="model-picker-value">{activeLabel}</span>
          <span className={`model-picker-caret ${modelOpen ? "open" : ""}`}>
            <UiIcons.ChevronDown />
          </span>
        </button>

        {modelOpen && !disabled && (
          <div className="model-picker-popover" role="dialog" aria-label={roleLabel ? `Select ${roleLabel} model` : "Select model"}>
            {columns.length === 0 ? (
              <div className="model-picker-empty">
                No local CLIs detected. Click refresh to retry.
              </div>
            ) : (
              <div className="model-picker-columns">
                {columns.map((col) => (
                  <div
                    key={col.harness}
                    className={`model-picker-col col-${col.harness}`}
                  >
                    <div className="model-picker-list" role="listbox">
                      {col.groups.map((grp) => {
                        const selected =
                          col.harness === harness &&
                          grp.variants.some((v) => v.id === model);
                        const chosen = pickBestVariant(grp.variants, currentEffort);
                        const optionEffortCount =
                          grp.variants.length > 1
                            ? grp.variants.length
                            : chosen.efforts && chosen.efforts.length > 1
                            ? chosen.efforts.length
                            : 0;
                        const optionTitle =
                          grp.variants.length > 1
                            ? `${grp.baseLabel} (${grp.variants.map((v) => v.effortLabel).join(" / ")})`
                            : chosen.efforts && chosen.efforts.length > 1
                            ? `${grp.baseLabel} (${chosen.efforts.map(formatEffortLabel).join(" / ")})`
                            : chosen.id;
                        const isFav = favorites.has(favoriteKey(col.harness, grp.key));
                        return (
                          <div
                            key={grp.key}
                            className={`model-picker-option-wrap ${isFav ? "favorited" : ""}`}
                          >
                            <button
                              type="button"
                              role="option"
                              aria-selected={selected}
                              className={`model-picker-option ${selected ? "selected" : ""}`}
                              title={optionTitle}
                              onClick={() => {
                                onSelect(col.harness, chosen.id);
                                setModelOpen(false);
                              }}
                            >
                              <span className="model-option-row">
                                <span className="model-option-label">{grp.baseLabel}</span>
                                {optionEffortCount > 1 && (
                                  <span className="model-effort-count">
                                    {optionEffortCount} levels
                                  </span>
                                )}
                              </span>
                              {grp.variants.length === 1 && grp.baseLabel !== chosen.id && (
                                <span className="model-option-id">{chosen.id}</span>
                              )}
                            </button>
                            <button
                              type="button"
                              className={`model-fav-btn ${isFav ? "active" : ""}`}
                              title={isFav ? "Remove from favorites" : "Favorite (pins to bottom)"}
                              aria-label={isFav ? `Unfavorite ${grp.baseLabel}` : `Favorite ${grp.baseLabel}`}
                              aria-pressed={isFav}
                              onClick={(e) => {
                                e.stopPropagation();
                                toggleFavorite(col.harness, grp.key);
                              }}
                            >
                              {isFav ? "★" : "☆"}
                            </button>
                          </div>
                        );
                      })}
                    </div>
                    <div
                      className={`model-picker-col-header family-${col.harness}`}
                      title={col.fullLabel}
                    >
                      <span className="col-family-dot" />
                      <span>{col.label}</span>
                    </div>
                  </div>
                ))}
              </div>
            )}

            <div className="model-picker-footer">
              {columns.length > 1 && (
                <select
                  className="custom-model-harness"
                  aria-label="Custom model family"
                  value={targetCustomHarness}
                  onChange={(e) => setCustomHarness(e.target.value as HarnessKind)}
                >
                  {columns.map((col) => (
                    <option key={col.harness} value={col.harness}>
                      {col.label}
                    </option>
                  ))}
                </select>
              )}
              <input
                type="text"
                className="custom-model-input"
                placeholder="Custom model ID..."
                value={customModel}
                onChange={(e) => setCustomModel(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    handleApplyCustom();
                  }
                }}
              />
              <button
                type="button"
                className="model-picker-btn"
                disabled={!customModel.trim()}
                onClick={handleApplyCustom}
              >
                Use
              </button>
              <button
                type="button"
                className="model-picker-refresh"
                title="Refresh detected CLIs and model lists"
                disabled={modelsLoading}
                onClick={onRefresh}
              >
                {modelsLoading ? "…" : "↻"}
              </button>
            </div>
          </div>
        )}
      </div>

      {activeEffortVariants && (
        <div
          className="effort-inline"
          title={activeEffortVariants[currentEffortIndex]?.id ?? ""}
        >
          <input
            type="range"
            className="effort-inline-slider"
            min={0}
            max={activeEffortVariants.length - 1}
            step={1}
            value={currentEffortIndex}
            aria-label={roleLabel ? `${roleLabel} effort level` : "Effort level"}
            aria-valuetext={activeEffortVariants[currentEffortIndex]?.effortLabel}
            disabled={disabled}
            onChange={(e) => {
              const nextIdx = Number(e.target.value);
              const nextVariant = activeEffortVariants[nextIdx];
              if (nextVariant) {
                onSelect(harness, nextVariant.id);
              }
            }}
          />
          <span className="effort-inline-label">
            {activeEffortVariants[currentEffortIndex]?.effortLabel}
          </span>
        </div>
      )}

      {activeExplicitEfforts && (
        <div
          className="effort-inline"
          title={`${model} (${formatEffortLabel(activeExplicitEfforts[explicitEffortIndex] ?? "")})`}
        >
          <input
            type="range"
            className="effort-inline-slider"
            min={0}
            max={activeExplicitEfforts.length - 1}
            step={1}
            value={explicitEffortIndex}
            aria-label={roleLabel ? `${roleLabel} effort level` : "Effort level"}
            aria-valuetext={formatEffortLabel(activeExplicitEfforts[explicitEffortIndex] ?? "")}
            disabled={disabled}
            onChange={(e) => {
              const nextIdx = Number(e.target.value);
              const nextEffort = activeExplicitEfforts[nextIdx];
              if (nextEffort && onChangeEffort) {
                onChangeEffort(nextEffort);
              }
            }}
          />
          <span className="effort-inline-label">
            {formatEffortLabel(activeExplicitEfforts[explicitEffortIndex] ?? "")}
          </span>
        </div>
      )}
    </div>
  );
}
