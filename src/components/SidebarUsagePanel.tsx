import { useEffect, useMemo, useState, type ReactNode } from "react";
import { UiIcons } from "../icons";
import { useKenariQuota } from "../hooks/useQuotaPolling";
import {
  formatClaudeResetCountdown,
  formatResetCountdown,
  type ClaudeQuotaParsed,
  type CodexQuotaParsed,
  type QuotaRow,
} from "../utils/quota";

const STORAGE_KEY = "zenith.usagePanelOpen";

function loadInitialOpen(): boolean {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw === "false" || raw === "0") return false;
    if (raw === "true" || raw === "1") return true;
  } catch {
    // ignore storage errors
  }
  return true;
}

function GeminiLogo() {
  return (
    <svg
      className="usage-logo"
      width="12"
      height="12"
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
    >
      <path d="M12 1.5c.45 5.6 4.9 10.05 10.5 10.5-5.6.45-10.05 4.9-10.5 10.5-.45-5.6-4.9-10.05-10.5-10.5 5.6-.45 10.05-4.9 10.5-10.5Z" />
    </svg>
  );
}

function ClaudeLogo() {
  return (
    <svg
      className="usage-logo"
      width="12"
      height="12"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.4"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path d="M12 2.5v19" />
      <path d="M2.5 12h19" />
      <path d="M5.2 5.2l13.6 13.6" />
      <path d="M18.8 5.2L5.2 18.8" />
    </svg>
  );
}

function OpenAiLogo() {
  return (
    <svg
      className="usage-logo"
      width="12"
      height="12"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M12 3.2a4.3 4.3 0 0 1 3.7 2.1l2.6 4.5a4.3 4.3 0 0 1-1.6 5.9" />
      <path d="M18.8 14.5a4.3 4.3 0 0 1-3.7 2.1H9.9a4.3 4.3 0 0 1-3.7-2.1" />
      <path d="M7.3 18.7A4.3 4.3 0 0 1 5.7 12.8l2.6-4.5a4.3 4.3 0 0 1 5.9-1.6" />
      <path d="M12 20.8a4.3 4.3 0 0 1-3.7-2.1L5.7 14.2a4.3 4.3 0 0 1 1.6-5.9" />
      <path d="M5.2 9.5a4.3 4.3 0 0 1 3.7-2.1h5.2a4.3 4.3 0 0 1 3.7 2.1" />
      <path d="M16.7 5.3a4.3 4.3 0 0 1 1.6 5.9l-2.6 4.5a4.3 4.3 0 0 1-5.9 1.6" />
    </svg>
  );
}

function RefreshIcon() {
  return (
    <svg
      width="11"
      height="11"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.1"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <polyline points="23 4 23 10 17 10" />
      <path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10" />
    </svg>
  );
}

type QuotaLevel = "ok" | "warn" | "danger";

interface UsageWindowRow {
  key: string;
  label: string;
  pct: number;
  reset: string | null;
  level: QuotaLevel;
}

interface UsageProviderGroup {
  id: "agy" | "claude" | "codex" | "kenari";
  name: string;
  plan?: string | null;
  logo: ReactNode;
  level: QuotaLevel;
  minPct: number;
  tooltip: string;
  loading: boolean;
  onRefresh: () => void;
  rows: UsageWindowRow[];
}

function levelFromPct(pct: number): QuotaLevel {
  if (pct < 15) return "danger";
  if (pct < 30) return "warn";
  return "ok";
}

function formatReadableGeminiLabel(windowLabel: string, shortWindow: string): string {
  const lower = windowLabel.toLowerCase();
  if (shortWindow === "5h" || lower.includes("five") || lower.includes("5")) {
    return "5-hour window";
  }
  if (shortWindow === "wk" || lower.includes("week")) {
    return "Weekly limit";
  }
  return windowLabel;
}

function capitalize(text: string): string {
  if (!text) return text;
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export interface SidebarUsagePanelProps {
  geminiQuotaRows: QuotaRow[];
  headerQuotaLevel: QuotaLevel;
  quotaTooltip: string;
  agyUsageLoading: boolean;
  onRefreshAgy: () => void;
  claudeQuota: ClaudeQuotaParsed | null;
  claudeQuotaLevel: QuotaLevel;
  claudeQuotaTooltip: string;
  claudeUsageLoading: boolean;
  onRefreshClaude: () => void;
  codexQuota: CodexQuotaParsed | null;
  codexQuotaLevel: QuotaLevel;
  codexQuotaTooltip: string;
  codexUsageLoading: boolean;
  onRefreshCodex: () => void;
}

export function SidebarUsagePanel({
  geminiQuotaRows,
  headerQuotaLevel,
  quotaTooltip,
  agyUsageLoading,
  onRefreshAgy,
  claudeQuota,
  claudeQuotaLevel,
  claudeQuotaTooltip,
  claudeUsageLoading,
  onRefreshClaude,
  codexQuota,
  codexQuotaLevel,
  codexQuotaTooltip,
  codexUsageLoading,
  onRefreshCodex,
}: SidebarUsagePanelProps) {
  const [open, setOpen] = useState<boolean>(loadInitialOpen);
  const [quotaNowMs, setQuotaNowMs] = useState(() => Date.now());

  const { quota: kenariQuota, loading: kenariLoading, refresh: refreshKenari } = useKenariQuota();
  const hasAnyQuota =
    geminiQuotaRows.length > 0 || claudeQuota !== null || codexQuota !== null || kenariQuota !== null;

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, open ? "1" : "0");
    } catch {
      // ignore storage errors
    }
  }, [open]);

  useEffect(() => {
    if (!hasAnyQuota) return;
    setQuotaNowMs(Date.now());
    const timer = window.setInterval(() => {
      if (!document.hidden) setQuotaNowMs(Date.now());
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [hasAnyQuota]);

  const providers = useMemo<UsageProviderGroup[]>(() => {
    const groups: UsageProviderGroup[] = [];

    if (geminiQuotaRows.length > 0) {
      const sorted = geminiQuotaRows
        .slice()
        .sort((a, b) =>
          a.shortWindow === "5h" ? -1 : b.shortWindow === "5h" ? 1 : 0
        );
      const rows: UsageWindowRow[] = sorted.map((r) => {
        const pct = Math.max(0, Math.min(100, Math.round(r.pct)));
        return {
          key: `${r.family}-${r.windowLabel}`,
          label: formatReadableGeminiLabel(r.windowLabel, r.shortWindow),
          pct,
          reset: formatResetCountdown(r.resetAt, quotaNowMs),
          level: levelFromPct(pct),
        };
      });
      groups.push({
        id: "agy",
        name: "Gemini",
        logo: <GeminiLogo />,
        level: headerQuotaLevel,
        minPct: Math.min(...rows.map((r) => r.pct)),
        tooltip: quotaTooltip,
        loading: agyUsageLoading,
        onRefresh: onRefreshAgy,
        rows,
      });
    }

    if (claudeQuota) {
      const rows: UsageWindowRow[] = [];
      if (claudeQuota.sessionRemaining !== null) {
        const pct = Math.max(0, Math.min(100, Math.round(claudeQuota.sessionRemaining)));
        rows.push({
          key: "session",
          label: "5-hour session",
          pct,
          reset: formatClaudeResetCountdown(claudeQuota.sessionReset, quotaNowMs),
          level: levelFromPct(pct),
        });
      }
      if (claudeQuota.weekRemaining !== null) {
        const pct = Math.max(0, Math.min(100, Math.round(claudeQuota.weekRemaining)));
        rows.push({
          key: "week",
          label: "Weekly limit",
          pct,
          reset: formatClaudeResetCountdown(claudeQuota.weekReset, quotaNowMs),
          level: levelFromPct(pct),
        });
      }
      if (rows.length > 0) {
        groups.push({
          id: "claude",
          name: "Claude",
          logo: <ClaudeLogo />,
          level: claudeQuotaLevel,
          minPct: Math.min(...rows.map((r) => r.pct)),
          tooltip: claudeQuotaTooltip,
          loading: claudeUsageLoading,
          onRefresh: onRefreshClaude,
          rows,
        });
      }
    }

    for (const provider of [
      {
        id: "codex", name: "Codex", quota: codexQuota, logo: <OpenAiLogo />,
        loading: codexUsageLoading, onRefresh: onRefreshCodex,
      },
      {
        id: "kenari", name: "Kenari", quota: kenariQuota,
        logo: <svg className="usage-logo" width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
          <path d="M2 1v10M10 1 2 7m4-3 4 7" stroke="currentColor" strokeWidth="2" fill="none" />
        </svg>,
        loading: kenariLoading, onRefresh: refreshKenari,
      },
    ] as const) {
      const { quota, ...card } = provider;
      if (!quota?.windows.length) continue;
      const rows: UsageWindowRow[] = quota.windows.map((win) => {
        const pct = Math.max(0, Math.min(100, Math.round(win.remaining)));
        return {
          key: win.windowLabel,
          label: win.windowLabel,
          pct,
          reset: formatResetCountdown(win.resetAt, quotaNowMs),
          level: levelFromPct(pct),
        };
      });
      const minPct = Math.min(...rows.map((r) => r.pct));
      groups.push({
        ...card,
        plan: quota.planType ? capitalize(quota.planType) : null,
        level: card.id === "codex" ? codexQuotaLevel : levelFromPct(minPct),
        minPct,
        tooltip: card.id === "codex" ? codexQuotaTooltip
          : "Kenari quota remaining. Refreshes every 60 seconds while visible.",
        rows,
      });
    }

    return groups;
  }, [
    geminiQuotaRows,
    headerQuotaLevel,
    quotaTooltip,
    agyUsageLoading,
    onRefreshAgy,
    claudeQuota,
    claudeQuotaLevel,
    claudeQuotaTooltip,
    claudeUsageLoading,
    onRefreshClaude,
    codexQuota,
    codexQuotaLevel,
    codexQuotaTooltip,
    codexUsageLoading,
    onRefreshCodex,
    kenariQuota,
    kenariLoading,
    refreshKenari,
    quotaNowMs,
  ]);

  if (providers.length === 0) return null;

  return (
    <section className={`sidebar-usage ${open ? "is-open" : "is-collapsed"}`} aria-label="Usage limits">
      <button
        type="button"
        className="sidebar-usage-toggle"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        title={open ? "Collapse usage panel" : "Expand usage panel"}
      >
        <span className="sidebar-usage-heading">Usage</span>
        {!open && (
          <span className="sidebar-usage-summary">
            {providers.map((p) => (
              <span
                key={p.id}
                className={`usage-summary-item usage-provider-${p.id} level-${p.level}`}
                title={p.tooltip}
              >
                {p.logo}
                <span>{p.minPct}%</span>
              </span>
            ))}
          </span>
        )}
        <span className={`sidebar-usage-chevron ${open ? "open" : ""}`}>
          <UiIcons.ChevronDown />
        </span>
      </button>

      <div className={`collapsible ${open ? "is-open" : ""}`}>
        <div className="collapsible-inner">
          <div className="sidebar-usage-body">
            {providers.map((p) => (
              <div
                key={p.id}
                className={`usage-provider-card usage-provider-${p.id} level-${p.level}`}
                title={p.tooltip}
              >
                <div className="usage-provider-head">
                  <span className="usage-provider-title">
                    {p.logo}
                    <span>{p.name}</span>
                    {p.plan && <span className="usage-provider-plan">{p.plan}</span>}
                  </span>
                  <button
                    type="button"
                    className={`usage-refresh-btn ${p.loading ? "is-loading" : ""}`}
                    disabled={p.loading}
                    title={`Refresh ${p.name} quota`}
                    aria-label={`Refresh ${p.name} quota`}
                    onClick={(e) => {
                      e.stopPropagation();
                      p.onRefresh();
                    }}
                  >
                    <RefreshIcon />
                  </button>
                </div>

                <div className="usage-window-list">
                  {p.rows.map((row) => (
                    <div key={row.key} className="usage-window-row">
                      <div className="usage-window-meta">
                        <span className="usage-window-label">{row.label}</span>
                        <span className="usage-window-right">
                          {row.reset && (
                            <span className="usage-window-reset">
                              {row.reset === "now" ? "resets now" : row.reset}
                            </span>
                          )}
                          <span className={`usage-window-pct level-${row.level}`}>
                            {row.pct}%
                          </span>
                        </span>
                      </div>
                      <div className="usage-bar-track" aria-hidden="true">
                        <div
                          className={`usage-bar-fill level-${row.level}`}
                          style={{ width: `${row.pct}%` }}
                        />
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}
