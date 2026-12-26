import { useMemo, useState } from "react";
import type { Project } from "../types";
import { AgentIconSvg, UiIcons } from "../icons";
import { basenameFromPath, ensureProjectDirectory, pickProjectFolder } from "../platform";
import { getDefaultHarness, getDefaultModel } from "../store";

interface ProjectSelectorProps {
  projects: Project[];
  importing: boolean;
  onSelectProject: (project: Project) => void;
  onAddProject: (project: Project) => void;
  onRemoveProject: (projectId: string) => void;
  onImportProjects: () => Promise<number>;
}

function formatRelativeTime(ts: number): string {
  if (!ts || ts <= 0) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return "just now";
  const min = Math.floor(diffSec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const day = Math.floor(hr / 24);
  if (day < 30) return `${day}d ago`;
  const mo = Math.floor(day / 30);
  return `${mo}mo ago`;
}

export function ProjectSelector({
  projects,
  importing,
  onSelectProject,
  onAddProject,
  onRemoveProject,
  onImportProjects,
}: ProjectSelectorProps) {
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");
  const [parentDir, setParentDir] = useState("");
  const [query, setQuery] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [importNote, setImportNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const sorted = useMemo(
    () => [...projects].sort((a, b) => b.lastUsedAt - a.lastUsedAt),
    [projects]
  );

  const recent = useMemo(() => sorted.slice(0, 5), [sorted]);

  const filteredAll = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return sorted;
    return sorted.filter(
      (p) =>
        p.name.toLowerCase().includes(q) || p.path.toLowerCase().includes(q)
    );
  }, [sorted, query]);

  async function handleChooseExistingFolder() {
    setError(null);
    try {
      const picked = await pickProjectFolder();
      if (!picked) return;
      const existing = projects.find(
        (p) => p.path.toLowerCase() === picked.toLowerCase()
      );
      if (existing) {
        onSelectProject(existing);
        return;
      }
      const created: Project = {
        id: `proj-${Date.now().toString(36)}`,
        name: basenameFromPath(picked),
        path: picked,
        icon: "terminal",
        color: "#38bdf8",
        defaultHarness: getDefaultHarness(),
        defaultModel: getDefaultModel(),
        lastUsedAt: Date.now(),
      };
      onAddProject(created);
      onSelectProject(created);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function handlePickParentDir() {
    setError(null);
    try {
      const picked = await pickProjectFolder();
      if (picked) setParentDir(picked);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function handleImport() {
    setError(null);
    setImportNote(null);
    try {
      const added = await onImportProjects();
      setImportNote(
        added > 0
          ? `Imported ${added} project${added === 1 ? "" : "s"}.`
          : "No new projects found."
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function handleCreateProject(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    const trimmedName = newName.trim();
    const trimmedParent = parentDir.trim().replace(/[\\/]+$/, "");
    if (!trimmedName) {
      setError("Enter a project folder name.");
      return;
    }
    if (!trimmedParent) {
      setError("Pick a parent directory first.");
      return;
    }
    const sep = trimmedParent.includes("/") && !trimmedParent.includes("\\") ? "/" : "\\";
    const fullPath = `${trimmedParent}${sep}${trimmedName}`;

    setBusy(true);
    try {
      const normalized = await ensureProjectDirectory(fullPath);
      const existing = projects.find(
        (p) => p.path.toLowerCase() === normalized.toLowerCase()
      );
      if (existing) {
        onSelectProject(existing);
        return;
      }
      const created: Project = {
        id: `proj-${Date.now().toString(36)}`,
        name: trimmedName,
        path: normalized,
        icon: "spark",
        color: "#2dd4bf",
        defaultHarness: getDefaultHarness(),
        defaultModel: getDefaultModel(),
        lastUsedAt: Date.now(),
      };
      onAddProject(created);
      onSelectProject(created);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  function renderProjectCard(project: Project, compact = false) {
    const rel = formatRelativeTime(project.lastUsedAt);
    return (
      <div
        key={project.id}
        className={`project-card ${compact ? "compact" : ""}`}
        onClick={() => onSelectProject(project)}
        role="button"
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onSelectProject(project);
          }
        }}
      >
        <div
          className="project-card-icon"
          style={{ color: project.color ?? "#2dd4bf" }}
        >
          <AgentIconSvg icon={project.icon ?? "terminal"} size={compact ? 15 : 17} />
        </div>
        <div className="project-card-body">
          <div className="project-card-top">
            <span className="project-card-name">{project.name}</span>
            {rel && <span className="project-card-time">{rel}</span>}
          </div>
          <div className="project-card-path" title={project.path}>
            {project.path}
          </div>
        </div>
        <button
          type="button"
          className="project-remove-btn"
          title="Remove from list"
          onClick={(e) => {
            e.stopPropagation();
            onRemoveProject(project.id);
          }}
        >
          <UiIcons.Close />
        </button>
      </div>
    );
  }

  return (
    <div className="project-selector">
      <div className="project-selector-grid">
        <div className="project-selector-main">
          <h2>Choose a project</h2>

          <div className="selector-actions">
            <button
              type="button"
              className="btn btn-primary"
              onClick={handleChooseExistingFolder}
            >
              <UiIcons.Folder size={15} />
              <span>Choose Folder</span>
            </button>
            <button
              type="button"
              className={`btn ${creating ? "btn-subtle-active" : "btn-secondary"}`}
              onClick={() => {
                setCreating((v) => !v);
                setError(null);
              }}
            >
              <UiIcons.FolderPlus size={15} />
              <span>New Folder</span>
            </button>
            <button
              type="button"
              className="btn btn-ghost"
              disabled={importing}
              title="Import local project lists from ~/.gemini/projects.json and ~/.claude.json"
              onClick={() => void handleImport()}
            >
              <span>{importing ? "Importing..." : "Import Local"}</span>
            </button>
          </div>

          <div className={`collapsible ${creating ? "is-open" : ""}`}>
            <div className="collapsible-inner">
              <form className="new-project-form" onSubmit={handleCreateProject}>
                <div className="form-row">
                  <label>
                    <span>Project Name</span>
                    <input
                      type="text"
                      placeholder="my-new-app"
                      value={newName}
                      onChange={(e) => setNewName(e.target.value)}
                    />
                  </label>
                  <label>
                    <span>Parent Directory</span>
                    <div className="input-with-btn">
                      <input
                        type="text"
                        placeholder="/path/to/projects"
                        value={parentDir}
                        onChange={(e) => setParentDir(e.target.value)}
                      />
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={handlePickParentDir}
                      >
                        Browse
                      </button>
                    </div>
                  </label>
                </div>
                <div className="form-footer">
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => setCreating(false)}
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="btn btn-primary btn-sm"
                    disabled={busy}
                  >
                    {busy ? "Creating..." : "Create"}
                  </button>
                </div>
              </form>
            </div>
          </div>

          {error && <div className="inline-error">{error}</div>}
          {importNote && <div className="inline-note">{importNote}</div>}

          <div className="project-list-section">
            <div className="section-label">
              <span>Recent</span>
              <span>{recent.length}</span>
            </div>
            <div className="project-grid">
              {recent.map((p) => renderProjectCard(p, false))}
            </div>
          </div>
        </div>

        <aside className="projects-column">
          <div className="projects-column-header">
            <div className="section-label" style={{ margin: 0 }}>
              <span>All Projects</span>
              <span>{filteredAll.length}</span>
            </div>
            <input
              type="search"
              className="projects-search"
              placeholder="Search projects..."
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
          <div className="projects-column-list">
            {filteredAll.length === 0 ? (
              <div className="projects-empty">No matching projects.</div>
            ) : (
              filteredAll.map((p) => renderProjectCard(p, true))
            )}
          </div>
        </aside>
      </div>
    </div>
  );
}
