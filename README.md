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

## Delegated Mode

Choose a project and select your Executor in the desktop composer. Click **Delegate** to the left of the model picker. The first picker now selects the Discussor and the second selects the Executor. Each has its own reasoning effort and session, even with identical models. You can try DeepSeek V4.1 Flash as Discussor and Codex with Astra as Executor when both are installed and authenticated.

Each role sends the effort shown on its slider, even if you leave it untouched. Models with Medium start there. Kenari DeepSeek V4.1 Flash 1214 starts at High and offers Off, Low, High, and Max. ZenithGUI enables these levels for the matching single-model DSH headless profile through a launch-time patch. It leaves your CLI files and custom provider settings untouched.

| Message mode | Behavior |
| --- | --- |
| Auto | The Discussor answers, asks for clarification, requests a read-only investigation or hands work to the Executor. |
| Discuss only | Only the Discussor responds. A proposed handoff is blocked. |
| Investigate | The Executor is limited to read-only access. The Discussor can ask a clarifying question first. |
| Execute directly | This message skips the Discussor and goes to the Executor with the tab's permissions. |

The mode resets to Auto after each send. Queued messages keep their selected mode. Steer interrupts the current role and sends a replacement message. Click **View delegation** to inspect the original request, inferred intent, assumptions, constraints and acceptance criteria. Malformed decisions stop the turn. The desktop also handles Auto messages from a paired phone in a delegated tab.

Both providers can receive conversation content, attachment references and results. The Discussor receives recent dialogue including prior executor reports on the next request. Each CLI keeps its own local session and authentication. DSH starts a fresh read-only session after a restart or when changing permission modes because its permissions are tied to the session.

### Codex controls

- **Plan** is read-only. Legacy Ask selections use Plan. **Auto** permits workspace edits and uses automated approval review. Legacy Auto-Edit selections use Auto. **Bypass** disables approvals and sandboxing.
- New and resumed runs use the selected project and current sandbox. Switching projects from an existing conversation opens a fresh chat. Changing providers clears the affected role's session.
- Codex receives images through native image arguments. Compact uses the Codex app server on the Executor thread and checks the project before resuming.
- Chat titles are generated locally. AI commit messages use only the selected provider and report an error for unsupported providers.

## Prerequisites

- **Node.js** 18+ and npm
- **Rust** toolchain (`rustup`, `cargo`)
- **Native dictation build** requires CMake, Ninja and libclang. On Windows use an x64 Visual Studio Developer Prompt for direct Cargo commands.
- **Windows:** MSVC C++ Build Tools and WebView2 Runtime (already included on Windows 11)
- At least one supported CLI installed and authenticated via its own login flow:
  - `agy` (Antigravity CLI)
  - `claude` (Claude Code CLI)
  - `codex` (Codex CLI with exec and app-server support)
  - `dsh` or `opencode` (ACP clients for configured models)

No API keys are stored or hardcoded by ZenithGUI.

## Development

Run `scripts/download-whisper.ps1` in PowerShell before the first desktop build. It verifies and installs two local English models. Base handles rolling previews and Small Q5 transcribes the full recording when you stop. Audio stays on the device. The app releases each model after 45 seconds without use.

On Windows the Tauri npm command enables GPU acceleration when it finds the Vulkan SDK in `VULKAN_SDK` or `src-tauri/target/vk/Library`. Vulkan builds require the Vulkan runtime on the destination machine. Set `ZENITH_CPU_ONLY=1` before building for machines without it.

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

# Run delegation and project-isolation tests with Node 22.6+
node --experimental-strip-types --test scripts/delegation.test.mjs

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
