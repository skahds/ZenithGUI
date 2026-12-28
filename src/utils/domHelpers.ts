import {
  HARNESS_META,
  type HarnessKind,
  type ModelOption,
} from "../types";
import { kenariModel } from "../modelUtils";

const IMAGE_EXTS = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "svg",
  "bmp",
  "ico",
  "avif",
]);

export function isImageFilePath(filePath: string): boolean {
  const clean = filePath.split(/[?#]/)[0];
  const dot = clean.lastIndexOf(".");
  if (dot < 0) return false;
  return IMAGE_EXTS.has(clean.slice(dot + 1).toLowerCase());
}

export function clampNumber(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

export function loadSavedWidth(
  key: string,
  fallback: number,
  min: number,
  max: number
): number {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return fallback;
    const n = Number(raw);
    if (Number.isFinite(n)) return clampNumber(n, min, max);
  } catch {
    // ignore
  }
  return fallback;
}

const CLAUDE_ALIAS_LABELS: Record<string, string> = {
  opus: "Opus",
  sonnet: "Sonnet",
  haiku: "Haiku",
};

export function defaultModelsMap(): Record<HarnessKind, ModelOption[]> {
  const map = {} as Record<HarnessKind, ModelOption[]>;
  for (const h of Object.keys(HARNESS_META) as HarnessKind[]) {
    map[h] = HARNESS_META[h].models.map((id) => {
      if (h === "dsh") return kenariModel(id);
      return { id, label: h === "claude" ? (CLAUDE_ALIAS_LABELS[id] ?? id) : id };
    });
  }
  return map;
}
