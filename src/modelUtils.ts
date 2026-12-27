import type { ModelOption } from "./types";

export const EFFORT_ORDER = ["none", "low", "medium", "high", "xhigh", "max"] as const;
export type EffortKey = (typeof EFFORT_ORDER)[number];

export const EFFORT_DISPLAY: Record<EffortKey, string> = {
  none: "None",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "XHigh",
  max: "Max",
};

export interface EffortVariant {
  id: string;
  rawLabel: string;
  effort: EffortKey | null;
  effortLabel: string;
  rank: number;
  efforts?: string[];
}

export interface GroupedModel {
  key: string;
  baseLabel: string;
  variants: EffortVariant[];
}

export function parseEffortFromModel(opt: ModelOption): {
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

export function formatEffortLabel(level: string): string {
  const key = level.trim().toLowerCase();
  if (key in EFFORT_DISPLAY) return EFFORT_DISPLAY[key as EffortKey];
  return key ? key.charAt(0).toUpperCase() + key.slice(1) : "";
}

export function groupModels(options: ModelOption[]): GroupedModel[] {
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

export function pickBestVariant(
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
