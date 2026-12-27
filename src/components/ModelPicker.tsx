import { useEffect, useMemo, useRef, useState } from "react";
import { isTauriRuntime } from "../platform";
import {
  HARNESS_META,
  type HarnessAvailability,
  type HarnessKind,
  type ModelOption,
} from "../types";
import { UiIcons } from "../icons";

interface ModelPickerProps {
  harness: HarnessKind;
  model: string;
  effort?: string;
  availability: Record<HarnessKind, HarnessAvailability>;
  modelsByHarness: Record<HarnessKind, ModelOption[]>;
  modelsLoading: boolean;
  onSelect: (harness: HarnessKind, model: string) => void;
  onChangeEffort?: (effort: string) => void;
  onRefresh: () => void;
}

const HARNESS_ORDER: HarnessKind[] = ["agy", "claude", "codex", "mock"];

const EFFORT_ORDER = ["none", "low", "medium", "high", "xhigh", "max"] as const;
type EffortKey = (typeof EFFORT_ORDER)[number];

const EFFORT_DISPLAY: Record<EffortKey, string> = {
  none: "None",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "XHigh",
  max: "Max",
};

interface EffortVariant {
  id: string;
  rawLabel: string;
  effort: EffortKey | null;
  effortLabel: string;
  rank: number;
  efforts?: string[];
}

interface GroupedModel {
  key: string;
  baseLabel: string;
  variants: EffortVariant[];
}

function parseEffortFromModel(opt: ModelOption): {
  baseLabel: string;
  effort: EffortKey | null;
  effortLabel: string;
  rank: number;
} {
  const labelMatch = opt.label.match(/^(.*?)\s*\((none|low|medium|high|xhigh|max)\)\s*$/i);
  if (labelMatch) {
    const baseLabel = labelMatch[1].trim();
    const effort = labelMatch[2].toLowerCase() as EffortKey;
    return {
      baseLabel: baseLabel || opt.label,
      effort,
      effortLabel: EFFORT_DISPLAY[effort],
      rank: EFFORT_ORDER.indexOf(effort),
    };
  }

  const idMatch = opt.id.match(/^(.*?)-(none|low|medium|high|xhigh|max)$/i);
  if (idMatch) {
    const effort = idMatch[2].toLowerCase() as EffortKey;
    const baseLabel = opt.label === opt.id ? idMatch[1] : opt.label;
    return {
      baseLabel,
      effort,
      effortLabel: EFFORT_DISPLAY[effort],
      rank: EFFORT_ORDER.indexOf(effort),
    };
  }

  return {
    baseLabel: opt.label,
    effort: null,
    effortLabel: "",
    rank: -1,
  };
}

function formatEffortLabel(level: string): string {
  const key = level.trim().toLowerCase();
  if (key in EFFORT_DISPLAY) return EFFORT_DISPLAY[key as EffortKey];
  return key ? key.charAt(0).toUpperCase() + key.slice(1) : "";
}

function groupModels(options: ModelOption[]): GroupedModel[] {
  const byKey = new Map<string, GroupedModel>();

  for (const opt of options) {
    const parsed = parseEffortFromModel(opt);
    const key = parsed.baseLabel.toLowerCase();
    const existing = byKey.get(key);
    const variant: EffortVariant = {
      id: opt.id,
      rawLabel: opt.label,
      effort: parsed.effort,
      effortLabel: parsed.effortLabel,
      rank: parsed.rank,
      efforts: opt.efforts,
    };
    if (existing) {
      if (!existing.variants.some((v) => v.id === opt.id)) {
        existing.variants.push(variant);
      }
    } else {
      byKey.set(key, {
        key,
        baseLabel: parsed.baseLabel,
        variants: [variant],
      });
    }
  }

  const result = Array.from(byKey.values());
  for (const group of result) {
    if (group.variants.length > 1) {
      group.variants.sort((a, b) => a.rank - b.rank);
    }
  }
  return result;
}

function pickBestVariant(
  variants: EffortVariant[],
  preferredEffort: EffortKey | null
): EffortVariant {
  if (variants.length === 1) return variants[0];
  if (preferredEffort) {
    const exact = variants.find((v) => v.effort === preferredEffort);
    if (exact) return exact;
    const prefRank = EFFORT_ORDER.indexOf(preferredEffort);
    let best = variants[0];
    let bestDist = Math.abs(variants[0].rank - prefRank);
    for (const v of variants) {
      const dist = Math.abs(v.rank - prefRank);
      if (dist < bestDist) {
        best = v;
        bestDist = dist;
      }
    }
    return best;
  }
  const med = variants.find((v) => v.effort === "medium");
  return med ?? variants[Math.floor(variants.length / 2)];
}

export function ModelPicker({
  harness,
  model,
  effort,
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
  const rootRef = useRef<HTMLDivElement | null>(null);
  const inTauri = isTauriRuntime();

  useEffect(() => {
    setCustomHarness(harness);
  }, [harness]);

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
    }).map((h) => ({
      harness: h,
      label: HARNESS_META[h].shortLabel,
      fullLabel: HARNESS_META[h].label,
      groups: groupModels(modelsByHarness[h]),
    }));
  }, [availability, harness, inTauri, modelsByHarness]);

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

  const explicitEffortIndex = useMemo(() => {
    if (!activeExplicitEfforts) return 0;
    if (effort) {
      const idx = activeExplicitEfforts.findIndex(
        (lvl) => lvl.toLowerCase() === effort.toLowerCase()
      );
      if (idx !== -1) return idx;
    }
    const medIdx = activeExplicitEfforts.findIndex(
      (lvl) => lvl.toLowerCase() === "medium"
    );
    return medIdx !== -1 ? medIdx : Math.floor(activeExplicitEfforts.length / 2);
  }, [activeExplicitEfforts, effort]);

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
          aria-haspopup="listbox"
          aria-expanded={modelOpen}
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

        {modelOpen && (
          <div className="model-picker-popover" role="dialog" aria-label="Select model">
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
                        return (
                          <button
                            key={grp.key}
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
            aria-label="Effort level"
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
            aria-label="Effort level"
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
