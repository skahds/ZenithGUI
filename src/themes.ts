import { invoke } from "@tauri-apps/api/core";
import { isTauriRuntime } from "./platform";

export interface ThemePalette {
  id: string;
  label: string;
  mode: string;
  path: string;
  variables: Record<string, string>;
}

export interface ThemeAsset {
  id: string;
  label: string;
  path: string;
  ext: string;
}

export interface ThemeCharacter {
  id: string;
  label: string;
  dir: string;
  states: Record<string, string[]>;
  frameMs: number;
  doneHoldMs: number;
  sleepAfterMs: number;
}

export interface ThemeCatalog {
  root: string;
  exists: boolean;
  palettes: ThemePalette[];
  backgrounds: ThemeAsset[];
  icons: ThemeAsset[];
  characters: ThemeCharacter[];
}

export type BackgroundFit = "cover" | "contain" | "tile";
export type CursorEffectKind = "none" | "spotlight" | "bokeh" | "grid";

export interface ThemeSettings {
  folder: string;
  paletteId: string | null;
  backgroundPath: string | null;
  backgroundOpacity: number;
  backgroundBlur: number;
  backgroundDim: number;
  backgroundFit: BackgroundFit;
  cursorEffect: CursorEffectKind;
  characterId: string | null;
  characterScale: number;
}

export const DEFAULT_THEME_FOLDER = "D:\\ZenithThemes";
const STORAGE_KEY = "zenith.themeSettings.v1";

export const DEFAULT_THEME_SETTINGS: ThemeSettings = {
  folder: DEFAULT_THEME_FOLDER,
  paletteId: "monokai-dark",
  backgroundPath: null,
  backgroundOpacity: 0.45,
  backgroundBlur: 0,
  backgroundDim: 0.25,
  backgroundFit: "cover",
  cursorEffect: "none",
  characterId: "whale-chan",
  characterScale: 1,
};

export const MANAGED_CSS_VARS = [
  "--bg-root",
  "--bg-panel",
  "--bg-elevated",
  "--bg-hover",
  "--bg-input",
  "--border",
  "--border-strong",
  "--text-primary",
  "--text-secondary",
  "--text-muted",
  "--accent",
  "--accent-strong",
  "--accent-soft",
  "--indigo",
  "--warn",
  "--danger",
];

export function loadThemeSettings(): ThemeSettings {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_THEME_SETTINGS };
    const parsed = JSON.parse(raw) as Partial<ThemeSettings>;
    return {
      ...DEFAULT_THEME_SETTINGS,
      ...parsed,
      folder:
        typeof parsed.folder === "string" && parsed.folder.trim()
          ? parsed.folder.trim()
          : DEFAULT_THEME_FOLDER,
    };
  } catch {
    return { ...DEFAULT_THEME_SETTINGS };
  }
}

export function saveThemeSettings(settings: ThemeSettings): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // ignore storage quota errors
  }
}

export function applyPaletteToDocument(palette: ThemePalette | null): void {
  const root = document.documentElement;
  for (const key of MANAGED_CSS_VARS) {
    root.style.removeProperty(key);
  }
  if (!palette) {
    root.style.removeProperty("color-scheme");
    return;
  }
  root.style.setProperty(
    "color-scheme",
    palette.mode === "light" ? "light" : "dark"
  );
  for (const [key, value] of Object.entries(palette.variables)) {
    if (key.startsWith("--") && typeof value === "string") {
      root.style.setProperty(key, value);
    }
  }
}

export async function scanThemeFolder(folder: string): Promise<ThemeCatalog> {
  if (!isTauriRuntime()) {
    return {
      root: folder,
      exists: false,
      palettes: [],
      backgrounds: [],
      icons: [],
      characters: [],
    };
  }
  return invoke<ThemeCatalog>("scan_theme_folder", { folder });
}

export async function ensureThemeFolder(folder: string): Promise<string> {
  if (!isTauriRuntime()) return folder;
  return invoke<string>("ensure_theme_folder", { folder });
}

export async function openThemeFolder(folder: string): Promise<void> {
  if (!isTauriRuntime()) return;
  await invoke("open_theme_folder", { folder });
}
