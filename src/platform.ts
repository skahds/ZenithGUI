import { invoke } from "@tauri-apps/api/core";
import { listen, type EventCallback } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

// React can clean up an effect before Tauri finishes registering its listener.
export function listenWhileMounted<T>(name: string, handler: EventCallback<T>) {
  let disposed = false;
  const subscription = listen<T>(name, (event) => {
    if (!disposed) handler(event);
  }).catch((error) => {
    console.error(`Failed to subscribe to ${name}`, error);
  });
  return () => {
    disposed = true;
    void subscription.then((unlisten) => unlisten?.());
  };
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
