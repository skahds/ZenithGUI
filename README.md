# ZenithGUI

A lightweight **Tauri v2** desktop GUI that wraps local AI coding CLIs (**Antigravity (`agy`)**, **Claude Code (`claude`)**, and future adapters) in a single multi-tab workspace.

Instead of running multiple heavy IDE or desktop apps, ZenithGUI spawns each CLI as a lightweight subprocess bound to its own project directory (`cwd = project.path`) and streams normalized JSONL events into a clean dashboard.

## Features

- **Multi-tab agent workspace:** Run multiple agents in parallel across different projects, harnesses, and models.
- **Explicit project binding:** Every tab is bound to a chosen folder via native folder picker, folder creation, or local project import (`~/.gemini/projects.json` and `~/.claude.json` project lists — no credentials or internal databases read).
- **Two-column project selector:** Quick-pick Recent projects alongside a searchable, scrollable All Projects column sorted by last session recency.
- **CLI adapters:**
  - **Antigravity (`agy`):** Streaming `step_update` responses, tool calls/results, thinking traces, dynamic model listing (`agy models`), quota display (`agy usage`), and remote control.
  - **Claude Code (`claude`):** Bidirectional `stream-json` with partial streaming, interactive permission prompts, tool activity, compaction (`/compact`), quota display, and remote control.
  - **Mock adapter:** Offline simulated stream for UI preview and testing in a regular browser.
- **Controls & monitoring:**
  - Per-tab approval mode (`Ask`, `Plan`, `Auto-Edit`, `Auto`, `Bypass`) and allowed tools list.
  - Compact agents sidebar with customizable icon/color/frame badges, per-agent quick **Stop**, context meter, **Compact** button, and token rollup.
  - Header popover for phone **Remote Control** (`agy` and `claude`).
  - Automatic local persistence of projects, tabs, and decorations in Tauri app data.

## Prerequisites

- **Node.js** 18+ and npm
- **Rust** toolchain (`rustup`, `cargo`)
- **Windows:** MSVC C++ Build Tools and WebView2 Runtime (already included on Windows 11)
- At least one supported CLI installed and authenticated via its own login flow:
  - `agy` (Antigravity CLI)
  - `claude` (Claude Code CLI)

No API keys are stored or hardcoded by ZenithGUI.

## Development

```bash
npm install
npm run tauri dev
```

Frontend-only preview (uses the built-in mock adapter):

```bash
npm run dev
```

## Build & Test

```bash
# Run Rust adapter & backend unit tests
cargo test --manifest-path src-tauri/Cargo.toml

# Type-check and build the frontend
npm run build

# Build the desktop app / installer
npm run tauri build
```

On Windows, helper scripts are available at `scripts/dev.bat` and `scripts/update.bat`.

## Security Notes

- Every subprocess is spawned with explicit argument arrays (no shell string concatenation) and `cwd = project.path`.
- Local project discovery reads only folder keys from `~/.gemini/projects.json` and `~/.claude.json` (plus session directory modification times from `~/.claude/projects`).
- `src-tauri/tauri.conf.json` currently sets `"csp": null` for local development. Before distributing prebuilt binaries broadly, consider configuring a strict Content Security Policy.

## License

[MIT](LICENSE)
