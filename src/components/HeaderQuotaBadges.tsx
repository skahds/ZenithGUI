import { useEffect, useMemo, useState } from "react";
import {
  formatClaudeResetCountdown,
  formatResetCountdown,
  type ClaudeQuotaParsed,
  type CodexQuotaParsed,
  type QuotaRow,
} from "../utils/quota";

export interface HeaderQuotaBadgesProps {
  geminiQuotaRows: QuotaRow[];
  headerQuotaLevel: "ok" | "warn" | "danger";
  quotaTooltip: string;
  agyUsageLoading: boolean;
  onRefreshAgy: () => void;
  claudeQuota: ClaudeQuotaParsed | null;
  claudeQuotaLevel: "ok" | "warn" | "danger";
  claudeQuotaTooltip: string;
  claudeUsageLoading: boolean;
  onRefreshClaude: () => void;
  codexQuota: CodexQuotaParsed | null;
  codexQuotaLevel: "ok" | "warn" | "danger";
  codexQuotaTooltip: string;
  codexUsageLoading: boolean;
  onRefreshCodex: () => void;
}

export function HeaderQuotaBadges({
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
}: HeaderQuotaBadgesProps) {
  const [quotaNowMs, setQuotaNowMs] = useState(() => Date.now());
  const hasAnyQuota =
    geminiQuotaRows.length > 0 || claudeQuota !== null || codexQuota !== null;

  useEffect(() => {
    if (!hasAnyQuota) return;
    setQuotaNowMs(Date.now());
    const timer = window.setInterval(() => {
      if (!document.hidden) setQuotaNowMs(Date.now());
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [hasAnyQuota]);

  const claudeQuotaSegments = useMemo(() => {
    if (!claudeQuota) return [];
    const segs: { label: string; reset: string | null }[] = [];
    if (claudeQuota.sessionRemaining !== null) {
      segs.push({
        label: `5h ${claudeQuota.sessionRemaining}%`,
        reset: formatClaudeResetCountdown(claudeQuota.sessionReset, quotaNowMs),
      });
    }
    if (claudeQuota.weekRemaining !== null) {
      segs.push({
        label: `wk ${claudeQuota.weekRemaining}%`,
        reset: formatClaudeResetCountdown(claudeQuota.weekReset, quotaNowMs),
      });
    }
    return segs;
  }, [claudeQuota, quotaNowMs]);

  return (
    <>
      {geminiQuotaRows.length > 0 && (
        <button
          type="button"
          className={`summary-chip quota-chip quota-agy level-${headerQuotaLevel}`}
          title={quotaTooltip}
          disabled={agyUsageLoading}
          onClick={onRefreshAgy}
        >
          <span>G</span>
          {geminiQuotaRows
            .slice()
            .sort((a, b) =>
              a.shortWindow === "5h" ? -1 : b.shortWindow === "5h" ? 1 : 0
            )
            .map((r, idx) => {
              const resetCountdown = formatResetCountdown(r.resetAt, quotaNowMs);
              return (
                <span key={`${r.family}-${r.windowLabel}`} className="quota-segment">
                  {idx > 0 && <span className="quota-sep">·</span>}
                  {r.shortWindow} {r.pctText}
                  {resetCountdown && (
                    <span className="quota-reset">({resetCountdown})</span>
                  )}
                </span>
              );
            })}
        </button>
      )}
      {claudeQuota && claudeQuotaSegments.length > 0 && (
        <button
          type="button"
          className={`summary-chip quota-chip quota-claude level-${claudeQuotaLevel}`}
          title={claudeQuotaTooltip}
          disabled={claudeUsageLoading}
          onClick={onRefreshClaude}
        >
          <span>C</span>
          {claudeQuotaSegments.map((seg, idx) => (
            <span key={seg.label} className="quota-segment">
              {idx > 0 && <span className="quota-sep">·</span>}
              {seg.label}
              {seg.reset && <span className="quota-reset">({seg.reset})</span>}
            </span>
          ))}
        </button>
      )}
      {codexQuota && codexQuota.windows.length > 0 && (
        <button
          type="button"
          className={`summary-chip quota-chip quota-codex level-${codexQuotaLevel}`}
          title={codexQuotaTooltip}
          disabled={codexUsageLoading}
          onClick={onRefreshCodex}
        >
          <span>O</span>
          {codexQuota.windows.map((win, idx) => {
            const resetCountdown = formatResetCountdown(win.resetAt, quotaNowMs);
            return (
              <span key={win.windowLabel} className="quota-segment">
                {idx > 0 && <span className="quota-sep">·</span>}
                {win.label} {win.remaining}%
                {resetCountdown && (
                  <span className="quota-reset">({resetCountdown})</span>
                )}
              </span>
            );
          })}
        </button>
      )}
    </>
  );
}
