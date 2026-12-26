import type {
  HarnessAvailability,
  HarnessKind,
  ModelOption,
  Project,
  TabSession,
} from "./types";
import { HARNESS_META } from "./types";
import { collectTabFileTouches } from "./sessionAwareness";

function clipText(raw: string, maxChars: number): string {
  const cleaned = raw.trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, maxChars - 1).trimEnd()}…`;
}

export function pickAlternateHarness(
  current: HarnessKind,
  availability: Record<HarnessKind, HarnessAvailability>,
  modelsByHarness: Record<HarnessKind, ModelOption[]>
): { harness: HarnessKind; model: string } {
  const candidates: HarnessKind[] =
    current === "claude"
      ? ["agy", "claude"]
      : current === "agy"
        ? ["claude", "agy"]
        : ["agy", "claude", current];

  const chosen =
    candidates.find((h) => availability[h]?.available) ?? current;
  const models = modelsByHarness[chosen] ?? [];
  const defaultModel =
    models[0]?.id ?? HARNESS_META[chosen].models[0] ?? `${chosen}-default`;
  return { harness: chosen, model: defaultModel };
}

function getTabSummaryParts(tab: TabSession, project: Project) {
  const userGoals = tab.messages
    .filter((m) => m.role === "user" && m.content.trim())
    .map((m) => m.content.replace(/\[Attached (?:image|file):[^\]]+\]/g, "").trim())
    .filter(Boolean);

  const firstGoal = userGoals[0] ?? tab.title;
  const latestGoal = userGoals.length > 1 ? userGoals[userGoals.length - 1] : null;

  const lastAssistant = [...tab.messages]
    .reverse()
    .find((m) => m.role === "assistant" && m.content.trim() && !m.isError);

  const touches = Array.from(collectTabFileTouches(tab, project.path).values());
  const writtenFiles = touches
    .filter((t) => t.mode === "write")
    .map((t) => t.relPath);
  const readFiles = touches
    .filter((t) => t.mode === "read")
    .map((t) => t.relPath)
    .slice(0, 8);

  return {
    firstGoal: clipText(firstGoal, 500),
    latestGoal: latestGoal ? clipText(latestGoal, 500) : null,
    lastAssistant: lastAssistant ? clipText(lastAssistant.content, 900) : null,
    writtenFiles,
    readFiles,
  };
}

export function buildHandoffPrompt(tab: TabSession, project: Project): string {
  const parts = getTabSummaryParts(tab, project);
  const lines: string[] = [
    `Continuing work handed off from session "${tab.title}" (${HARNESS_META[tab.harness].shortLabel}).`,
    "",
    `Original goal: ${parts.firstGoal}`,
  ];
  if (parts.latestGoal) {
    lines.push(`Latest request: ${parts.latestGoal}`);
  }
  if (parts.writtenFiles.length > 0) {
    lines.push(`Files modified: ${parts.writtenFiles.join(", ")}`);
  } else if (parts.readFiles.length > 0) {
    lines.push(`Files inspected: ${parts.readFiles.join(", ")}`);
  }
  if (parts.lastAssistant) {
    lines.push("", "Last summary:", parts.lastAssistant);
  }
  lines.push(
    "",
    "Please review the current workspace state as needed and continue from here."
  );
  return lines.join("\n");
}

export function buildReviewPrompt(
  tab: TabSession,
  project: Project,
  gitDiffSummary: string
): string {
  const parts = getTabSummaryParts(tab, project);
  const lines: string[] = [
    `Review the work done in session "${tab.title}" (${HARNESS_META[tab.harness].shortLabel}) in read-only mode.`,
    "Focus on bugs, regressions, edge cases, missing validation, and simpler alternatives. Do not modify files.",
    "",
    `Task: ${parts.firstGoal}`,
  ];
  if (parts.latestGoal) {
    lines.push(`Latest request: ${parts.latestGoal}`);
  }
  if (parts.writtenFiles.length > 0) {
    lines.push(`Files modified by session: ${parts.writtenFiles.join(", ")}`);
  }
  if (parts.lastAssistant) {
    lines.push("", "Agent's summary:", parts.lastAssistant);
  }
  if (gitDiffSummary.trim()) {
    lines.push("", "Current git diff:", "```diff", gitDiffSummary.trim(), "```");
  }
  lines.push("", "Return concise, actionable findings ordered by severity.");
  return lines.join("\n");
}
