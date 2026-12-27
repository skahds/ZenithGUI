import { useEffect, useMemo, useRef, useState } from "react";
import { fetchHarnessAccountUsage } from "../cliAdapter";
import {
  formatClaudeResetCountdown,
  parseAgyQuota,
  parseClaudeQuota,
} from "../utils/quota";

export interface UseQuotaPollingOptions {
  agyAvailable: boolean;
  claudeAvailable: boolean;
}

export function useQuotaPolling({
  agyAvailable,
  claudeAvailable,
}: UseQuotaPollingOptions) {
  const [quotaNowMs, setQuotaNowMs] = useState(() => Date.now());
  const [agyUsageRaw, setAgyUsageRaw] = useState<string | null>(null);
  const [agyUsageLoading, setAgyUsageLoading] = useState(false);
  const [claudeUsageRaw, setClaudeUsageRaw] = useState<string | null>(null);
  const [claudeUsageLoading, setClaudeUsageLoading] = useState(false);
  const agyUsageInFlight = useRef(false);
  const claudeUsageInFlight = useRef(false);

  function refreshAgyQuota() {
    if (agyUsageInFlight.current) return;
    agyUsageInFlight.current = true;
    setAgyUsageLoading(true);
    fetchHarnessAccountUsage("agy")
      .then((text) => {
        if (text) setAgyUsageRaw(text);
      })
      .finally(() => {
        agyUsageInFlight.current = false;
        setAgyUsageLoading(false);
      });
  }

  function refreshClaudeQuota() {
    if (claudeUsageInFlight.current) return;
    claudeUsageInFlight.current = true;
    setClaudeUsageLoading(true);
    fetchHarnessAccountUsage("claude")
      .then((text) => {
        if (text) setClaudeUsageRaw(text);
      })
      .finally(() => {
        claudeUsageInFlight.current = false;
        setClaudeUsageLoading(false);
      });
  }

  useEffect(() => {
    if (!agyAvailable) return;
    const initial = window.setTimeout(() => {
      if (!document.hidden) refreshAgyQuota();
    }, 2500);
    const timer = window.setInterval(() => {
      if (!document.hidden) refreshAgyQuota();
    }, 60_000);
    return () => {
      window.clearTimeout(initial);
      window.clearInterval(timer);
    };
  }, [agyAvailable]);

  useEffect(() => {
    if (!claudeAvailable) return;
    const initial = window.setTimeout(() => {
      if (!document.hidden) refreshClaudeQuota();
    }, 3000);
    const timer = window.setInterval(() => {
      if (!document.hidden) refreshClaudeQuota();
    }, 60_000);
    return () => {
      window.clearTimeout(initial);
      window.clearInterval(timer);
    };
  }, [claudeAvailable]);

  useEffect(() => {
    if (!agyUsageRaw && !claudeUsageRaw) return;
    setQuotaNowMs(Date.now());
    const timer = window.setInterval(() => {
      if (!document.hidden) setQuotaNowMs(Date.now());
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [agyUsageRaw, claudeUsageRaw]);

  const agyQuotaRows = useMemo(() => parseAgyQuota(agyUsageRaw), [agyUsageRaw]);
  const geminiQuotaRows = useMemo(
    () => agyQuotaRows.filter((r) => r.family.toLowerCase().includes("gemini")),
    [agyQuotaRows]
  );
  const headerQuotaLevel = useMemo<"ok" | "warn" | "danger">(() => {
    if (geminiQuotaRows.length === 0) return "ok";
    const minPct = Math.min(...geminiQuotaRows.map((r) => r.pct));
    return minPct < 15 ? "danger" : minPct < 30 ? "warn" : "ok";
  }, [geminiQuotaRows]);
  const quotaTooltip = useMemo(() => {
    if (agyQuotaRows.length === 0) return "Click to refresh agy quota";
    const lines = agyQuotaRows.map((r) => {
      const reset = r.resetAt
        ? ` (resets ${new Date(r.resetAt).toLocaleString()})`
        : "";
      return `${r.family} · ${r.windowLabel}: ${r.pctText}${reset}`;
    });
    return `${lines.join("\n")}\n\nAuto-refreshes every 60s and after agy runs. Click to refresh now.`;
  }, [agyQuotaRows]);

  const claudeQuota = useMemo(
    () => parseClaudeQuota(claudeUsageRaw),
    [claudeUsageRaw]
  );
  const claudeQuotaLevel = useMemo<"ok" | "warn" | "danger">(() => {
    if (!claudeQuota) return "ok";
    const vals = [claudeQuota.sessionRemaining, claudeQuota.weekRemaining].filter(
      (v): v is number => v !== null
    );
    if (vals.length === 0) return "ok";
    const minPct = Math.min(...vals);
    return minPct < 15 ? "danger" : minPct < 30 ? "warn" : "ok";
  }, [claudeQuota]);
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
  const claudeQuotaTooltip = useMemo(() => {
    if (!claudeQuota) return "Click to refresh Claude quota";
    return `${claudeQuota.summaryLines.join("\n")}\n\nShown as % remaining. Auto-refreshes every 60s and after Claude runs. Click to refresh now.`;
  }, [claudeQuota]);

  return {
    quotaNowMs,
    agyUsageLoading,
    claudeUsageLoading,
    refreshAgyQuota,
    refreshClaudeQuota,
    agyQuotaRows,
    geminiQuotaRows,
    headerQuotaLevel,
    quotaTooltip,
    claudeQuota,
    claudeQuotaLevel,
    claudeQuotaSegments,
    claudeQuotaTooltip,
  };
}
