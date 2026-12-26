# SPECS.md — ZenithGUI Specifications & Roadmap

## Goals

- Replace running multiple heavy IDE/desktop apps at once by spawning lightweight CLI subprocesses per project.
- Support multiple parallel conversations (tabs), each bound to its own project directory, harness, and model.
- Provide a unified dashboard with:
  - **Header:** App controls, new tab button, active harness/usage summary bar.
  - **Center:** Chat stream, tool-call activity, input composer, **project selector** when starting a new chat (with option to create/pick a local project folder).
  - **Right sidebar:** Running agents list with custom icons/decorations, context usage meter, **Compact** button, and per-session token/cost tracking.

## Project Selection & Working Directory

- Every chat tab is bound to a **Project**: `{ id, name, path, icon?, defaultHarness?, defaultModel? }`.
- Starting a new chat lets the user choose an existing project or **add/create a project folder** via native folder picker so the CLI subprocess always runs with `cwd = project.path`.

## Architecture

- **Frontend:** React + TypeScript + Vite (`src/`).
- **Desktop shell & backend:** Tauri v2 + Rust (`src-tauri/`).
  - Spawns CLI subprocesses with `cwd = project.path`.
  - Reads newline-delimited JSON (`--output-format stream-json`) from stdout and emits events to the frontend.
  - Persists projects, tabs/sessions, agent presets, and custom icon selections locally.
- **CLI Adapter Pattern** (keep each harness isolated so adding new ones is simple):
  - `agy` — `agy -p <prompt> --output-format stream-json` (also supports two-way `--input-format stream-json`)
  - `claude` — `claude -p <prompt> --output-format stream-json`
  - `codex` (future) — pluggable adapter using the same event interface.
  - Normalized event types: `init`, `message_delta`, `message_done`, `tool_use`, `tool_result`, `usage`, `error`, `done`.

## Milestones

### Session 1 — Prerequisites & UI Shell
1. **Prerequisites & Scaffold**
   - Install Rust toolchain (`rustup`, `cargo`).
   - Ensure MSVC C++ Build Tools and WebView2 are present (Windows).
   - Install target CLIs (`agy`, `@anthropic-ai/claude-code`).
   - Initialize Tauri v2 + React + TypeScript.
2. **Core UI Shell**
   - Three-region layout: header usage bar, tabbed center chat pane, right-side agent sidebar.
   - Project registry + native folder picker ("New Project" / "Choose Directory") wired to new chat creation.
   - Custom agent icons/decorations selector.
   - Mock/echo adapter for testing streaming and UI before real CLIs are authenticated.

### Session 2 — Real CLI Adapters & Compaction
3. **Harness Adapter Layer (Rust Backend)**
   - Subprocess manager keyed by tab ID, always setting `cwd = project.path`.
   - Real `agy` and `claude` JSONL stream parsers + session resume IDs + cancel/stop support.
4. **Context, Compaction & Usage**
   - Per-tab context meter, token counter, and cost estimate from CLI `usage`/`stats` events.
   - **Compact** button triggering `/compact` (or adapter-specific compaction/summary flow).
   - Header rollup of active/total session usage (plus optional account limit display where CLIs expose it).

### Session 3 — Polish & Packaging
5. **Polish & Permissions**
   - Per-tab approval mode selector (e.g., plan / auto-edit / ask / allowed tools).
   - **Remote Control toggle** — launch/stop native phone remote control (`agy remote-control start` / `agy --remote-control`, `claude remote-control` / `claude --rc`) from the GUI so sessions stay reachable from the official mobile apps.
   - Persist & restore tabs, projects, and decorations across app restarts.
   - Packaging & build verification (`npm run tauri build`).
