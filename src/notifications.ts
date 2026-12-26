import { getCurrentWindow, UserAttentionType } from "@tauri-apps/api/window";
import { isTauriRuntime } from "./platform";

export type AgentNotificationKind = "permission" | "done" | "error";

export function isWindowAttentionNeeded(isActiveTab: boolean): boolean {
  if (!isActiveTab) return true;
  if (typeof document === "undefined") return false;
  return document.hidden || !document.hasFocus();
}

export function requestNotificationPermissionIfNeeded(): void {
  if (typeof window === "undefined" || !("Notification" in window)) return;
  if (Notification.permission === "default") {
    void Notification.requestPermission().catch(() => {});
  }
}

export function notifyAgentEvent(opts: {
  title: string;
  body: string;
  kind: AgentNotificationKind;
  onClick?: () => void;
}): void {
  const { title, body, kind, onClick } = opts;

  if (isTauriRuntime()) {
    try {
      const win = getCurrentWindow();
      const attentionType =
        kind === "permission" || kind === "error"
          ? UserAttentionType.Critical
          : UserAttentionType.Informational;
      void win.requestUserAttention(attentionType).catch(() => {});
    } catch {
      // ignore if window API unavailable
    }
  }

  if (typeof window === "undefined" || !("Notification" in window)) return;

  const fire = () => {
    try {
      const n = new Notification(title, {
        body: body.length > 180 ? `${body.slice(0, 179)}…` : body,
        silent: kind === "done",
      });
      n.onclick = () => {
        if (isTauriRuntime()) {
          try {
            const win = getCurrentWindow();
            void win.unminimize().catch(() => {});
            void win.setFocus().catch(() => {});
          } catch {
            // ignore
          }
        } else {
          window.focus();
        }
        onClick?.();
        n.close();
      };
    } catch {
      // ignore notification failures on restricted webviews
    }
  };

  if (Notification.permission === "granted") {
    fire();
  } else if (Notification.permission === "default") {
    void Notification.requestPermission()
      .then((perm) => {
        if (perm === "granted") fire();
      })
      .catch(() => {});
  }
}
