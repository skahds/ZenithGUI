import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export async function pickProjectFolder(): Promise<string | null> {
  if (!isTauriRuntime()) {
    // Graceful fallback when previewing the UI in a regular browser tab
    const manual = window.prompt(
      "Enter an absolute project directory path (browser preview fallback):"
    );
    return manual && manual.trim() ? manual.trim() : null;
  }

  const selected = await open({
    directory: true,
    multiple: false,
    title: "Select Project Folder",
  });

  if (typeof selected === "string" && selected.trim()) {
    return selected.trim();
  }
  return null;
}

export async function ensureProjectDirectory(path: string): Promise<string> {
  if (!isTauriRuntime()) {
    return path.trim();
  }
  return invoke<string>("ensure_project_dir", { path });
}

export function basenameFromPath(path: string): string {
  const cleaned = path.replace(/[\\/]+$/, "");
  const parts = cleaned.split(/[\\/]/);
  return parts[parts.length - 1] || cleaned || "project";
}
