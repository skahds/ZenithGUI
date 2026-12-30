import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { fetchHarnessAccountUsage } from "../cliAdapter";
import {
  parseAgyQuota,
  parseClaudeQuota,
  parseCodexQuota,
  parseKenariQuota,
} from "../utils/quota";

export function useKenariQuota() {
  const [quota, setQuota] = useState<ReturnType<typeof parseKenariQuota>>(null);
  const [loading, setLoading] = useState(false);
  const inFlight = useRef(false);
  const refresh = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setLoading(true);
    try {
      setQuota(parseKenariQuota(await fetchHarnessAccountUsage("dsh")));
    } finally {
      inFlight.current = false;
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const poll = () => {
      if (!document.hidden) void refresh();
    };
    const initial = window.setTimeout(poll, 4000);
    const timer = window.setInterval(poll, 60_000);
    return () => {
      window.clearTimeout(initial);
      window.clearInterval(timer);
    };
  }, [refresh]);

  return { quota, loading, refresh };
}

export interface UseQuotaPollingOptions {
  agyAvailable: boolean;
  claudeAvailable: boolean;
  codexAvailable: boolean;
}

export function useQuotaPolling({
  agyAvailable,
  claudeAvailable,
  codexAvailable,
}: UseQuotaPollingOptions) {
  const [agyUsageRaw, setAgyUsageRaw] = useState<string | null>(null);
  const [agyUsageLoading, setAgyUsageLoading] = useState(false);
  const [claudeUsageRaw, setClaudeUsageRaw] = useState<string | null>(null);
  const [claudeUsageLoading, setClaudeUsageLoading] = useState(false);
  const [codexUsageRaw, setCodexUsageRaw] = useState<string | null>(null);
  const [codexUsageLoading, setCodexUsageLoading] = useState(false);
  const agyUsageInFlight = useRef(false);
  const claudeUsageInFlight = useRef(false);
  const codexUsageInFlight = useRef(false);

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

  function refreshCodexQuota() {
    if (codexUsageInFlight.current) return;
    codexUsageInFlight.current = true;
    setCodexUsageLoading(true);
    fetchHarnessAccountUsage("codex")
      .then((text) => {
        if (text) setCodexUsageRaw(text);
      })
      .finally(() => {
        codexUsageInFlight.current = false;
        setCodexUsageLoading(false);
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
    if (!codexAvailable) return;
    const initial = window.setTimeout(() => {
      if (!document.hidden) refreshCodexQuota();
    }, 3500);
    const timer = window.setInterval(() => {
      if (!document.hidden) refreshCodexQuota();
    }, 60_000);
    return () => {
      window.clearTimeout(initial);
      window.clearInterval(timer);
    };
  }, [codexAvailable]);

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
  const claudeQuotaTooltip = useMemo(() => {
    if (!claudeQuota) return "Click to refresh Claude quota";
    return `${claudeQuota.summaryLines.join("\n")}\n\nShown as % remaining. Auto-refreshes every 60s and after Claude runs. Click to refresh now.`;
  }, [claudeQuota]);

  const codexQuota = useMemo(
    () => parseCodexQuota(codexUsageRaw),
    [codexUsageRaw]
  );
  const codexQuotaLevel = useMemo<"ok" | "warn" | "danger">(() => {
    if (!codexQuota) return "ok";
    if (codexQuota.ordinaryUsageAllowed === false) return "danger";
    const minPct = Math.min(...codexQuota.windows.map((w) => w.remaining));
    return minPct < 15 ? "danger" : minPct < 30 ? "warn" : "ok";
  }, [codexQuota]);
  const codexQuotaTooltip = useMemo(() => {
    if (!codexQuota) return "Click to refresh ChatGPT/Codex quota";
    const header = codexQuota.planType
      ? `ChatGPT (Codex · ${codexQuota.planType})\n`
      : "ChatGPT (Codex)\n";
    return `${header}${codexQuota.summaryLines.join("\n")}\n\nShown as % remaining. Auto-refreshes every 60s and after Codex runs. Click to refresh now.`;
  }, [codexQuota]);

  return {
    agyUsageLoading,
    claudeUsageLoading,
    codexUsageLoading,
    refreshAgyQuota,
    refreshClaudeQuota,
    refreshCodexQuota,
    agyQuotaRows,
    geminiQuotaRows,
    headerQuotaLevel,
    quotaTooltip,
    claudeQuota,
    claudeQuotaLevel,
    claudeQuotaTooltip,
    codexQuota,
    codexQuotaLevel,
    codexQuotaTooltip,
  };
}
