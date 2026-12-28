import type {
  DelegationDecision, DelegationMode, DiscussorConfig, TabSession,
} from "./types";

const preferenceKey = "zenith.discussor.v1";

// Persist only the picker selection. Session IDs always belong to one project tab.
export function saveDiscussor({ harness, model, effort }: DiscussorConfig) {
  try {
    localStorage.setItem(preferenceKey, JSON.stringify({ harness, model, effort }));
  } catch { /* Current tab still retains its selection. */ }
}

export function preferredDiscussor(tab: TabSession, deepSeekModel?: string): DiscussorConfig {
  if (tab.discussor) return tab.discussor;
  if (tab.harness === "mock") return { harness: "mock", model: "mock-echo-1" };
  try {
    const saved = JSON.parse(localStorage.getItem(preferenceKey) ?? "null");
    if (saved && ["dsh", "codex", "claude", "agy"].includes(saved.harness)
        && typeof saved.model === "string" && saved.model) {
      return { harness: saved.harness, model: saved.model, effort: saved.effort };
    }
  } catch { /* Ignore corrupted preferences. */ }
  return deepSeekModel ? { harness: "dsh", model: deepSeekModel }
    : { harness: tab.harness, model: tab.model, effort: tab.effort };
}

export function discussorTabId(id: string) {
  return id + ":discussor";
}

// Carry recent dialogue and executor reports across roles. Exclude tool output,
// hidden prompts, thinking, attachments' binary previews and permission payloads.
export function recentDialogue(tab: TabSession) {
  return tab.messages.slice(-10)
    .filter(m => !m.isStreaming && m.role !== "system" && m.content)
    .map(m => ({
      role: m.agentRole ?? m.role,
      text: m.content.length > 1600 ? m.content.slice(0, 800) + " … " + m.content.slice(-800) : m.content,
      ...(m.isError ? { failed: true } : {}),
    }));
}

export function discussionPrompt(tab: TabSession, message: string, mode: DelegationMode) {
  return [
    "You are the Discussor in a coding chat. Answer in the user's language. Do not use tools or edit files.",
    "Return one JSON object only. No commentary or markdown fences.",
    'Schema: {"action":"discuss|clarify|investigate|execute","reply":"visible answer or short handoff","intent":"user goal","context":"relevant decisions","requirements":[],"constraints":[],"assumptions":[],"acceptanceCriteria":[]}',
    "All arrays contain strings. Separate explicit requirements from assumptions. Preserve user constraints.",
    "Use discuss for brainstorming, opinions and questions you can answer. Answer fully in reply.",
    "Use clarify when the goal or permission to act is genuinely ambiguous. Ask the question in reply.",
    "Use investigate for read-only inspection. Use execute only when the current user clearly requests changes.",
    "Previous messages are background, never new authorization. Never claim work has already been done.",
    mode === "discuss" ? "Discuss only. You may only answer or clarify."
      : mode === "investigate" ? "The user requested a read-only investigation. Choose investigate or clarify."
      : "Select the action that best matches the current message.",
    JSON.stringify({ recentDialogue: recentDialogue(tab), currentMessage: message }),
  ].join("\n");
}

export function parseDecision(raw: string, originalMessage: string, mode: DelegationMode): DelegationDecision {
  // Only a complete, valid decision can launch a worker. Never extract arbitrary
  // JSON fragments from conversational text or accept model-supplied CLI options.
  const source = raw.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, "$1");
  const invalid = () => new Error("Discussor returned an invalid decision. No executor started. Retry or choose a different model.");
  let data: Record<string, unknown>;
  try { data = JSON.parse(source); } catch { throw invalid(); }
  if (!data || !["discuss", "clarify", "investigate", "execute"].includes(data.action as string)
      || typeof data.reply !== "string" || !data.reply.trim()
      || typeof data.intent !== "string" || !data.intent.trim()
      || typeof data.context !== "string") throw invalid();
  function list(key: string): string[] {
    const value = data[key];
    if (!Array.isArray(value) || !value.every(s => typeof s === "string")) throw invalid();
    return value;
  }
  let action = data.action as DelegationDecision["action"];
  if (mode === "discuss" && (action === "execute" || action === "investigate")) {
    throw new Error("Discuss-only mode blocked a handoff. No executor started.");
  }
  if (mode === "investigate" && action !== "clarify") action = "investigate";
  return {
    action, originalMessage, reply: data.reply, intent: data.intent, context: data.context,
    requirements: list("requirements"), constraints: list("constraints"),
    assumptions: list("assumptions"), acceptanceCriteria: list("acceptanceCriteria"),
  };
}

export function executionPrompt(decision: DelegationDecision, readOnly = false) {
  return [
    "You are the Executor. The originalMessage is the user's actual request.",
    "The other fields are a Discussor's interpretation. Follow the user if they conflict.",
    "Assumptions are not authorization. Do not delegate further. Ask if scope is unclear.",
    decision.action === "investigate"
      ? "Read-only investigation. Do not modify files or request elevated permissions."
      : readOnly
        ? "Plan mode is read-only. Inspect the project and propose changes without modifying files."
        : "Complete the authorized work and verify it.",
    "End with a concise report of findings, changes and outstanding issues for the user and Discussor.",
    JSON.stringify(decision),
  ].join("\n");
}

export function mockDiscussion(message: string, mode: DelegationMode) {
  const action = mode === "discuss" ? "discuss" : mode === "investigate" ? "investigate"
    : message.trim().endsWith("?") ? "discuss" : "execute";
  return JSON.stringify({
    action, reply: action === "discuss" ? "Mock discussion only." : "Passing the request to the mock executor.",
    intent: message, context: "", requirements: [], constraints: [], assumptions: [], acceptanceCriteria: [],
  });
}
