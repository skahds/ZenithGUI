import { formatResetCountdown, type ClaudeQuotaParsed, type QuotaRow } from "../utils/quota";

export interface HeaderQuotaBadgesProps {
  geminiQuotaRows: QuotaRow[];
  headerQuotaLevel: "ok" | "warn" | "danger";
  quotaTooltip: string;
  agyUsageLoading: boolean;
  onRefreshAgy: () => void;
  claudeQuota: ClaudeQuotaParsed | null;
  claudeQuotaSegments: { label: string; reset: string | null }[];
  claudeQuotaLevel: "ok" | "warn" | "danger";
  claudeQuotaTooltip: string;
  claudeUsageLoading: boolean;
  onRefreshClaude: () => void;
  quotaNowMs: number;
}

export function HeaderQuotaBadges({
  geminiQuotaRows,
  headerQuotaLevel,
  quotaTooltip,
  agyUsageLoading,
  onRefreshAgy,
  claudeQuota,
  claudeQuotaSegments,
  claudeQuotaLevel,
  claudeQuotaTooltip,
  claudeUsageLoading,
  onRefreshClaude,
  quotaNowMs,
}: HeaderQuotaBadgesProps) {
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
    </>
  );
}
