import type { Project, TabSession } from "./types";

export type FileTouchMode = "read" | "write";

export interface FileTouchInfo {
  relPath: string;
  mode: FileTouchMode;
  lastAt: number;
}

export interface PeerFileBadge {
  tabId: string;
  tabTitle: string;
  color: string;
  mode: FileTouchMode;
  isRunning: boolean;
  lastAt: number;
}

export interface CollisionNotice {
  id: string;
  relPaths: string[];
  otherTabId: string;
  otherTabTitle: string;
  otherColor: string;
  otherMode: FileTouchMode;
  createdAt: number;
}

const WRITE_TOOL_NAMES = new Set([
  "write_file",
  "write",
  "edit_file",
  "edit",
  "multiedit",
  "multi_edit",
  "replace_file_content",
  "write_to_file",
  "create_file",
  "delete_file",
  "notebook_edit",
  "notebookedit",
]);

const READ_TOOL_NAMES = new Set([
  "read_file",
  "read",
  "view_file",
  "view_file_outline",
  "view_code_item",
]);

const RECENT_WINDOW_MS = 20 * 60 * 1000;
const COLLISION_WINDOW_MS = 10 * 60 * 1000;

export function normalizePathKey(rawPath: string): string {
  return rawPath.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

export function toProjectRelativePath(rawPath: string, projectPath: string): string {
  const cleanRaw = rawPath.replace(/\\/g, "/").trim();
  const cleanProj = projectPath.replace(/\\/g, "/").replace(/\/+$/, "").trim();
  if (!cleanProj) return cleanRaw;

  const lowerRaw = cleanRaw.toLowerCase();
  const lowerProj = cleanProj.toLowerCase();
  if (lowerRaw.startsWith(`${lowerProj}/`)) {
    return cleanRaw.slice(cleanProj.length + 1);
  }
  return cleanRaw;
}

export function extractFileTouches(
  toolName: string,
  input: Record<string, unknown>,
  projectPath: string
): Array<{ relPath: string; mode: FileTouchMode }> {
  if (toolName === "FileChange" && Array.isArray(input.changes)) {
    return input.changes.flatMap((change) => {
      if (typeof change?.path !== "string" || !change.path.trim()) return [];
      return [{ relPath: toProjectRelativePath(change.path, projectPath), mode: "write" as const }];
    });
  }
  const single = extractFileTouchFromToolUse(toolName, input, projectPath);
  return single ? [single] : [];
}

function extractFileTouchFromToolUse(
  toolName: string,
  input: Record<string, unknown>,
  projectPath: string
): { relPath: string; mode: FileTouchMode } | null {
  const normTool = toolName.trim().toLowerCase();
  const mode: FileTouchMode | null = WRITE_TOOL_NAMES.has(normTool)
    ? "write"
    : READ_TOOL_NAMES.has(normTool)
      ? "read"
      : null;
  if (!mode) return null;

  let rawPath: string | null = null;
  for (const key of [
    "file_path",
    "path",
    "Path",
    "target_file",
    "TargetFile",
    "filename",
    "notebook_path",
  ]) {
    const val = input[key];
    if (typeof val === "string" && val.trim()) {
      rawPath = val.trim();
      break;
    }
  }
  if (!rawPath) return null;

  const relPath = toProjectRelativePath(rawPath, projectPath);
  if (!relPath) return null;
  return { relPath, mode };
}

export function summarizeTabActivity(tab: TabSession): string {
  const lastUser = [...tab.messages]
    .reverse()
    .find((m) => m.role === "user" && m.content.trim().length > 0);
  if (!lastUser) return tab.title;
  const firstLine = lastUser.content
    .replace(/\[Attached (?:image|file):[^\]]+\]/g, "")
    .trim()
    .split(/\r?\n/)[0]
    .trim();
  if (!firstLine) return tab.title;
  return firstLine.length > 56 ? `${firstLine.slice(0, 55)}…` : firstLine;
}

export function collectTabFileTouches(
  tab: TabSession,
  projectPath: string,
  now = Date.now()
): Map<string, FileTouchInfo> {
  const map = new Map<string, FileTouchInfo>();
  const recentMessages = tab.messages.slice(-8);

  for (const msg of recentMessages) {
    if (now - msg.createdAt > RECENT_WINDOW_MS && tab.status !== "running") {
      continue;
    }
    for (const tc of msg.toolCalls ?? []) {
      for (const touch of extractFileTouches(tc.name, tc.input, projectPath)) {
        const key = normalizePathKey(touch.relPath);
        const prev = map.get(key);
        const nextMode: FileTouchMode =
          prev?.mode === "write" || touch.mode === "write" ? "write" : "read";
        map.set(key, {
          relPath: touch.relPath,
          mode: nextMode,
          lastAt: Math.max(prev?.lastAt ?? 0, msg.createdAt),
        });
      }
    }
  }

  return map;
}

export function buildPeerBadgesForProject(
  project: Project | null,
  tabs: TabSession[],
  activeTabId: string | null,
  now = Date.now()
): Record<string, PeerFileBadge[]> {
  const out: Record<string, PeerFileBadge[]> = {};
  if (!project) return out;

  for (const t of tabs) {
    if (t.projectId !== project.id || t.id === activeTabId) continue;
    const touches = collectTabFileTouches(t, project.path, now);
    for (const [normPath, info] of touches.entries()) {
      if (!out[normPath]) out[normPath] = [];
      out[normPath].push({
        tabId: t.id,
        tabTitle: t.title,
        color: t.decoration.color,
        mode: info.mode,
        isRunning: t.status === "running",
        lastAt: info.lastAt,
      });
    }
  }
  return out;
}

export function buildPeerContextHeader(
  currentTab: TabSession,
  allTabs: TabSession[],
  project: Project,
  now = Date.now()
): string | null {
  const peerLines: string[] = [];

  for (const peer of allTabs) {
    if (peer.id === currentTab.id || peer.projectId !== project.id) continue;

    const isRunning = peer.status === "running";
    const touches = collectTabFileTouches(peer, project.path, now);
    const sortedTouches = Array.from(touches.values())
      .sort((a, b) => {
        if (a.mode !== b.mode) return a.mode === "write" ? -1 : 1;
        return b.lastAt - a.lastAt;
      })
      .slice(0, 5);

    if (!isRunning && sortedTouches.length === 0) continue;

    const stateLabel = isRunning ? "running" : "recent";
    const task = summarizeTabActivity(peer);
    const filesPart =
      sortedTouches.length > 0
        ? ` | files: ${sortedTouches
            .map((f) => `${f.relPath} (${f.mode})`)
            .join(", ")}`
        : "";
    peerLines.push(`- "${task}" (${stateLabel})${filesPart}`);

    if (peerLines.length >= 4) break;
  }

  if (peerLines.length === 0) return null;

  return [
    "[Peer sessions in this project — avoid conflicting edits on active files:]",
    ...peerLines,
  ].join("\n");
}

export function findPeerCollision(
  currentTabId: string,
  relPath: string,
  mode: FileTouchMode,
  allTabs: TabSession[],
  project: Project,
  now = Date.now()
): CollisionNotice | null {
  if (mode !== "write") return null;
  const targetKey = normalizePathKey(relPath);

  for (const peer of allTabs) {
    if (peer.id === currentTabId || peer.projectId !== project.id) continue;
    const touches = collectTabFileTouches(peer, project.path, now);
    const hit = touches.get(targetKey);
    if (!hit) continue;

    const age = now - hit.lastAt;
    const isCollision = hit.mode === "write" && age <= COLLISION_WINDOW_MS;

    if (isCollision) {
      return {
        id: `${currentTabId}:${peer.id}`,
        relPaths: [relPath],
        otherTabId: peer.id,
        otherTabTitle: peer.title,
        otherColor: peer.decoration.color,
        otherMode: hit.mode,
        createdAt: now,
      };
    }
  }

  return null;
}
