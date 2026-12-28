export interface ThemePalette {
  id: string;
  label: string;
  mode: string;
  path: string;
  variables: Record<string, string>;
}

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
