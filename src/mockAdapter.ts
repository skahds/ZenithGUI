import type { HarnessKind, NormalizedEvent, Project, UsageStats } from "./types";

export interface AdapterRequest {
  tabId: string;
  project: Project;
  harness: HarnessKind;
  model: string;
  prompt: string;
  currentUsage: UsageStats;
  signal: AbortSignal;
  onEvent: (event: NormalizedEvent) => void;
}

export interface CliAdapter {
  id: HarnessKind;
  run: (req: AdapterRequest) => Promise<void>;
  compact: (req: Omit<AdapterRequest, "prompt">) => Promise<void>;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    const timer = window.setTimeout(resolve, ms);
    const onAbort = () => {
      window.clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function estimateTokens(text: string): number {
  return Math.max(12, Math.round(text.length / 3.8));
}

function buildMockResponse(prompt: string, project: Project, harness: HarnessKind): {
  toolCalls: Array<{ name: string; input: Record<string, unknown>; output: string }>;
  reply: string;
} {
  const lower = prompt.toLowerCase();

  if (lower.includes("error") || lower.includes("fail")) {
    return {
      toolCalls: [
        {
          name: "run_command",
          input: { cwd: project.path, cmd: "mock-check --strict" },
          output: "Simulated check completed with 0 fatal errors (mock mode).",
        },
      ],
      reply: `Received your prompt in **${project.name}** (\`${project.path}\`).\n\nI simulated a diagnostic check via the **${harness}** mock adapter. In Session 2, this stream will come directly from \`${harness} -p <prompt> --output-format stream-json\` with real tool execution.`,
    };
  }

  return {
    toolCalls: [
      {
        name: "list_dir",
        input: { path: project.path },
        output: "AGENTS.md\nSPECS.md\npackage.json\nsrc/\nsrc-tauri/",
      },
      {
        name: "read_file",
        input: { path: `${project.path}\\AGENTS.md` },
        output: "Project rules loaded: keep dependencies minimal, bind cwd = project.path, use safe subprocess arg arrays.",
      },
    ],
    reply: `Echo from **${harness}** mock adapter bound to **${project.name}** (\`${project.path}\`):\n\n> ${prompt}\n\nEverything in the Session 1 UI shell is wired to normalized \`stream-json\` events (\`init\`, \`tool_use\`, \`tool_result\`, \`message_delta\`, \`usage\`, \`done\`). Try sending \`/compact\` or clicking **Compact** in the right sidebar to test context compaction.`,
  };
}

export const mockAdapter: CliAdapter = {
  id: "mock",

  async run({ tabId, project, harness, model, prompt, currentUsage, signal, onEvent }) {
    const fast = model.includes("fast");
    const stepMs = fast ? 90 : 180;
    const chunkMs = fast ? 22 : 42;

    onEvent({
      type: "init",
      sessionId: `mock-${tabId.slice(0, 6)}-${Date.now().toString(36)}`,
      harness,
      model,
      cwd: project.path,
    });

    await sleep(stepMs, signal);

    const { toolCalls, reply } = buildMockResponse(prompt, project, harness);

    for (let i = 0; i < toolCalls.length; i++) {
      const tc = toolCalls[i];
      const id = `tc-${Date.now().toString(36)}-${i}`;
      onEvent({
        type: "tool_use",
        id,
        name: tc.name,
        input: tc.input,
      });
      await sleep(stepMs + 140, signal);
      onEvent({
        type: "tool_result",
        id,
        name: tc.name,
        output: tc.output,
      });
      await sleep(stepMs, signal);
    }

    const words = reply.split(" ");
    let assembled = "";
    for (let i = 0; i < words.length; i++) {
      const delta = (i === 0 ? "" : " ") + words[i];
      assembled += delta;
      onEvent({ type: "message_delta", text: delta });
      await sleep(chunkMs, signal);
    }

    onEvent({ type: "message_done", text: assembled });

    const addedIn = estimateTokens(prompt) + 640;
    const addedOut = estimateTokens(assembled) + 180;
    const nextIn = currentUsage.inputTokens + addedIn;
    const nextOut = currentUsage.outputTokens + addedOut;
    const nextContext = Math.min(
      currentUsage.contextLimit,
      currentUsage.contextUsed + addedIn + addedOut + 4200
    );
    const addedCost = (addedIn * 0.000003) + (addedOut * 0.000015);

    onEvent({
      type: "usage",
      stats: {
        inputTokens: nextIn,
        outputTokens: nextOut,
        contextUsed: nextContext,
        costUsd: Number((currentUsage.costUsd + addedCost).toFixed(5)),
      },
    });

    onEvent({ type: "done" });
  },

  async compact({ project, currentUsage, signal, onEvent }) {
    await sleep(380, signal);
    const before = currentUsage.contextUsed;
    const after = Math.max(1200, Math.round(before * 0.28));
    onEvent({
      type: "message_done",
      text: `Compacted session context for **${project.name}**: ${before.toLocaleString()} -> ${after.toLocaleString()} tokens (simulated summary).`,
    });
    onEvent({
      type: "usage",
      stats: {
        contextUsed: after,
        outputTokens: currentUsage.outputTokens + 160,
        costUsd: Number((currentUsage.costUsd + 0.0024).toFixed(5)),
      },
    });
    onEvent({ type: "done" });
  },
};
