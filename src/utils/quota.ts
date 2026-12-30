export interface QuotaRow {
  family: string;
  windowLabel: string;
  shortWindow: string;
  pct: number;
  pctText: string;
  resetAt: string | null;
}

export function parseAgyQuota(raw: string | null): QuotaRow[] {
  if (!raw) return [];
  const rows: QuotaRow[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split("\t");
    if (parts.length < 3) continue;
    const family = parts[0].trim();
    const windowLabel = parts[1].trim();
    const pctText = parts[2].trim();
    const pct = Number.parseFloat(pctText.replace("%", ""));
    if (Number.isNaN(pct)) continue;
    const lowerWin = windowLabel.toLowerCase();
    const shortWindow =
      lowerWin.includes("five") || lowerWin.includes("5")
        ? "5h"
        : lowerWin.includes("week")
          ? "wk"
          : windowLabel;
    rows.push({
      family,
      windowLabel,
      shortWindow,
      pct,
      pctText: `${Math.round(pct)}%`,
      resetAt: parts[3]?.trim() || null,
    });
  }
  return rows;
}

export interface ClaudeQuotaParsed {
  sessionRemaining: number | null;
  sessionReset: string | null;
  weekRemaining: number | null;
  weekReset: string | null;
  summaryLines: string[];
}

export function extractClaudeReset(line: string | undefined): string | null {
  if (!line) return null;
  const idx = line.search(/resets?\s+/i);
  if (idx === -1) return null;
  let text = line.slice(idx).replace(/^resets?\s+/i, "");
  text = text.replace(/\s*\([^)]*\)/g, "");
  text = text.replace(/[)\s·,]+$/, "").trim();
  return text || null;
}

export function formatCountdownFromDate(date: Date, nowMs: number): string {
  const diffMs = date.getTime() - nowMs;
  if (diffMs <= 0) return "now";
  const totalMins = Math.ceil(diffMs / 60_000);
  if (totalMins < 60) return `${totalMins}m`;
  if (totalMins < 24 * 60) {
    const hours = Math.floor(totalMins / 60);
    const mins = totalMins % 60;
    return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  }
  const days = Math.floor(totalMins / (24 * 60));
  const hours = Math.floor((totalMins % (24 * 60)) / 60);
  return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
}

export function formatResetCountdown(
  resetAt: string | null,
  nowMs: number
): string | null {
  if (!resetAt) return null;
  const date = new Date(resetAt);
  if (Number.isNaN(date.getTime())) return null;
  return formatCountdownFromDate(date, nowMs);
}

const MONTH_INDEX: Record<string, number> = {
  jan: 0,
  feb: 1,
  mar: 2,
  apr: 3,
  may: 4,
  jun: 5,
  jul: 6,
  aug: 7,
  sep: 8,
  oct: 9,
  nov: 10,
  dec: 11,
};

export function parseClaudeResetToDate(
  rawReset: string | null,
  nowMs: number
): Date | null {
  if (!rawReset) return null;
  const trimmed = rawReset.trim();

  // Direct ISO or JS-parseable timestamp with year
  if (/\d{4}-\d{2}-\d{2}/.test(trimmed)) {
    const parsed = new Date(trimmed);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }

  // Time only: "4pm", "4:30pm", "16:30"
  const timeOnly = trimmed.match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i);
  if (timeOnly) {
    let hour = Number(timeOnly[1]);
    const min = timeOnly[2] ? Number(timeOnly[2]) : 0;
    const ampm = timeOnly[3]?.toLowerCase();
    if (ampm === "pm" && hour < 12) hour += 12;
    if (ampm === "am" && hour === 12) hour = 0;
    if (hour > 23 || min > 59) return null;
    const now = new Date(nowMs);
    const target = new Date(now);
    target.setHours(hour, min, 0, 0);
    if (target.getTime() <= nowMs - 60_000) {
      target.setDate(target.getDate() + 1);
    }
    return target;
  }

  // Month + Day (+ optional year) (+ optional time):
  // "Jan 1, 2027, 8am", "Dec 30, 2:00pm", "Jan 2 at 10am", "Dec 30"
  const mdMatch = trimmed.match(
    /^([A-Za-z]{3,9})\s+(\d{1,2})(?:[,\s]+(\d{4}))?(?:[,\s]+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?)?$/i
  );
  if (mdMatch) {
    const mon = MONTH_INDEX[mdMatch[1].slice(0, 3).toLowerCase()];
    const day = Number(mdMatch[2]);
    if (mon === undefined || day < 1 || day > 31) return null;
    const explicitYear = mdMatch[3] ? Number(mdMatch[3]) : null;
    let hour = mdMatch[4] ? Number(mdMatch[4]) : 0;
    const min = mdMatch[5] ? Number(mdMatch[5]) : 0;
    const ampm = mdMatch[6]?.toLowerCase();
    if (ampm === "pm" && hour < 12) hour += 12;
    if (ampm === "am" && hour === 12) hour = 0;
    if (hour > 23 || min > 59) return null;
    const now = new Date(nowMs);
    const target = new Date(
      explicitYear ?? now.getFullYear(),
      mon,
      day,
      hour,
      min,
      0,
      0
    );
    // Handle Dec -> Jan year rollover when year is omitted
    if (
      explicitYear === null &&
      target.getTime() < nowMs - 24 * 60 * 60 * 1000
    ) {
      target.setFullYear(target.getFullYear() + 1);
    }
    return target;
  }

  return null;
}

export function formatClaudeResetCountdown(
  rawReset: string | null,
  nowMs: number
): string | null {
  if (!rawReset) return null;
  const trimmed = rawReset.trim();
  // Already relative, e.g. "in 2h 15m"
  if (/^in\s+/i.test(trimmed)) {
    return trimmed.replace(/^in\s+/i, "").replace(/\s+/g, "");
  }
  const date = parseClaudeResetToDate(trimmed, nowMs);
  if (date) return formatCountdownFromDate(date, nowMs);
  return trimmed;
}

export function parseClaudeQuota(raw: string | null): ClaudeQuotaParsed | null {
  if (!raw) return null;
  const sessionMatch = raw.match(/Current session:\s*(\d+)%\s*used[^\n]*/i);
  const weekMatch = raw.match(/Current week[^:\n]*:\s*(\d+)%\s*used[^\n]*/i);
  if (!sessionMatch && !weekMatch) return null;
  const summaryLines: string[] = [];
  if (sessionMatch) summaryLines.push(sessionMatch[0].trim());
  if (weekMatch) summaryLines.push(weekMatch[0].trim());
  return {
    sessionRemaining: sessionMatch
      ? Math.max(0, 100 - Number(sessionMatch[1]))
      : null,
    sessionReset: extractClaudeReset(sessionMatch?.[0]),
    weekRemaining: weekMatch ? Math.max(0, 100 - Number(weekMatch[1])) : null,
    weekReset: extractClaudeReset(weekMatch?.[0]),
    summaryLines,
  };
}

export function parseKenariQuota(raw: string | null) {
  if (!raw) return null;
  try {
    const plan = JSON.parse(raw)?.plan;
    const windows = [];
    for (const [key, windowLabel] of [
      ["five_hour", "5-hour window"],
      ["week", "Weekly limit"],
      ["month", "Monthly limit"],
    ] as const) {
      const win = plan?.windows?.[key];
      const used = win?.used_frac;
      if (!Number.isFinite(used) || used < 0 || used > 1) continue;
      windows.push({
        windowLabel,
        remaining: Math.round((1 - used) * 10000) / 100,
        resetAt: typeof win.resets_at === "string" ? win.resets_at : null,
      });
    }
    if (!windows.length) return null;
    return { planType: typeof plan.name === "string" ? plan.name : null, windows };
  } catch {
    return null;
  }
}

export interface CodexQuotaWindow {
  label: string;
  windowLabel: string;
  remaining: number;
  resetAt: string | null;
}

export interface CodexQuotaParsed {
  planType: string | null;
  ordinaryUsageAllowed: boolean | null;
  windows: CodexQuotaWindow[];
  summaryLines: string[];
}

function formatCodexWindowLabel(
  mins: number | null | undefined,
  fallback: string
): { short: string; full: string } {
  if (!mins || !Number.isFinite(mins) || mins <= 0) {
    return { short: fallback, full: fallback };
  }
  if (mins === 300) return { short: "5h", full: "5-hour window" };
  if (mins === 10080) return { short: "wk", full: "Weekly window" };
  if (mins % 1440 === 0) {
    const d = mins / 1440;
    return { short: `${d}d`, full: `${d}-day window` };
  }
  if (mins % 60 === 0) {
    const h = mins / 60;
    return { short: `${h}h`, full: `${h}-hour window` };
  }
  return { short: `${mins}m`, full: `${mins}-min window` };
}

export function parseCodexQuota(raw: string | null): CodexQuotaParsed | null {
  if (!raw) return null;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;

  const byId = parsed.rateLimitsByLimitId as
    | Record<string, Record<string, unknown>>
    | undefined;
  const bucket =
    byId?.codex ??
    (parsed.rateLimits as Record<string, unknown> | undefined) ??
    null;
  if (!bucket || typeof bucket !== "object") return null;

  const planType =
    typeof bucket.planType === "string" && bucket.planType.trim()
      ? bucket.planType.trim()
      : null;
  const ordinaryUsageAllowed =
    typeof parsed.ordinaryUsageAllowed === "boolean"
      ? parsed.ordinaryUsageAllowed
      : null;

  const windows: CodexQuotaWindow[] = [];
  const summaryLines: string[] = [];

  const entries: Array<[string, string]> = [
    ["primary", "5h"],
    ["secondary", "wk"],
  ];
  for (const [key, fallbackShort] of entries) {
    const win = bucket[key] as Record<string, unknown> | null | undefined;
    if (!win || typeof win !== "object") continue;
    const used = Number(win.usedPercent);
    if (!Number.isFinite(used)) continue;
    const remaining = Math.max(0, Math.min(100, Math.round(100 - used)));
    const mins =
      typeof win.windowDurationMins === "number"
        ? win.windowDurationMins
        : null;
    const { short, full } = formatCodexWindowLabel(mins, fallbackShort);
    const resetAt =
      typeof win.resetsAt === "number" && Number.isFinite(win.resetsAt)
        ? new Date(win.resetsAt * 1000).toISOString()
        : null;
    windows.push({ label: short, windowLabel: full, remaining, resetAt });
    const resetNote = resetAt
      ? ` (resets ${new Date(resetAt).toLocaleString()})`
      : "";
    summaryLines.push(`${full}: ${remaining}% remaining${resetNote}`);
  }

  if (windows.length === 0) return null;
  return { planType, ordinaryUsageAllowed, windows, summaryLines };
}
