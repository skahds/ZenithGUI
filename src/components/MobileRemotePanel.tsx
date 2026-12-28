import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { isTauriRuntime } from "../platform";

interface MobileServerStatus {
  running: boolean;
  port: number;
  token: string;
  urls: string[];
  lanIp: string | null;
  tailscaleIp: string | null;
  clientCount: number;
  error: string | null;
}

export function MobileRemotePanel() {
  const [status, setStatus] = useState<MobileServerStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = async () => {
    if (!isTauriRuntime()) return;
    try {
      const st = await invoke<MobileServerStatus>("get_mobile_server_status");
      setStatus(st);
      setError(st.error);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  useEffect(() => {
    void refresh();
  }, []);

  useEffect(() => {
    if (!status?.running || !isTauriRuntime()) return;
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      void refresh();
    }, 3000);
    return () => window.clearInterval(timer);
  }, [status?.running]);

  const toggle = async () => {
    if (!isTauriRuntime() || busy) return;
    setBusy(true);
    setError(null);
    try {
      const cmd = status?.running ? "stop_mobile_server" : "start_mobile_server";
      const st = await invoke<MobileServerStatus>(cmd, cmd === "start_mobile_server" ? { port: 4177 } : {});
      setStatus(st);
      setError(st.error);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const regenerate = async () => {
    if (!isTauriRuntime() || busy) return;
    setBusy(true);
    setError(null);
    try {
      const st = await invoke<MobileServerStatus>("regenerate_mobile_token");
      setStatus(st);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const copyText = (key: string, text: string) => {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 1500);
    });
  };

  const running = status?.running ?? false;

  return (
    <div className="rc-item" style={{ marginTop: 8, paddingTop: 8, borderTop: "1px solid var(--border)" }}>
      <div className="rc-item-row">
        <div className="rc-label">
          <span className={`rc-dot ${running ? "live" : ""}`} />
          <span>Mobile Web Remote</span>
        </div>
        <button
          type="button"
          className={`rc-toggle ${running ? "active" : ""}`}
          disabled={busy}
          onClick={() => void toggle()}
        >
          {running ? "Stop" : "Start"}
        </button>
      </div>

      {running && status && (
        <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 6 }}>
          <div className="rc-note">
            Port {status.port} · {status.clientCount} phone{status.clientCount === 1 ? "" : "s"} connected
          </div>

          {status.tailscaleIp && (
            <button
              type="button"
              className="rc-toggle"
              style={{ width: "100%", textAlign: "left", justifyContent: "space-between", display: "flex" }}
              onClick={() =>
                copyText(
                  "ts",
                  `http://${status.tailscaleIp}:${status.port}/?mobile=1&token=${status.token}`
                )
              }
              title={`http://${status.tailscaleIp}:${status.port}/?mobile=1&token=${status.token}`}
            >
              <span>Tailscale: {status.tailscaleIp}:{status.port}</span>
              <span>{copiedKey === "ts" ? "Copied!" : "Copy"}</span>
            </button>
          )}

          {status.lanIp && (
            <button
              type="button"
              className="rc-toggle"
              style={{ width: "100%", textAlign: "left", justifyContent: "space-between", display: "flex" }}
              onClick={() =>
                copyText(
                  "lan",
                  `http://${status.lanIp}:${status.port}/?mobile=1&token=${status.token}`
                )
              }
              title={`http://${status.lanIp}:${status.port}/?mobile=1&token=${status.token}`}
            >
              <span>LAN: {status.lanIp}:{status.port}</span>
              <span>{copiedKey === "lan" ? "Copied!" : "Copy"}</span>
            </button>
          )}

          <div style={{ display: "flex", gap: 6 }}>
            <button
              type="button"
              className="rc-toggle"
              style={{ flex: 1 }}
              onClick={() => copyText("tok", status.token)}
            >
              {copiedKey === "tok" ? "Token Copied" : "Copy Token"}
            </button>
            <button
              type="button"
              className="rc-toggle"
              disabled={busy}
              onClick={() => void regenerate()}
            >
              New Token
            </button>
          </div>
        </div>
      )}

      {error && (
        <div className="rc-error" title={error}>
          {error}
        </div>
      )}
    </div>
  );
}
