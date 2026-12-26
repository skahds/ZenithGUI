# AGENTS.md — ZenithGUI

Lightweight **Tauri v2** desktop app wrapping local AI coding CLIs (**Antigravity CLI (`agy`)**, **Claude Code CLI (`claude`)**, and future adapters) in one multi-tab GUI.

## Core Rules

- Keep dependencies minimal for low RAM usage and fast builds.
- Every chat tab must be explicitly bound to a selected **Project** folder (`cwd = project.path`); no silent global fallback.
- Use safe subprocess argument arrays (no shell string concatenation).
- Never hardcode API keys or secrets; rely on each CLI's own authentication.
- Read [SPECS.md](./SPECS.md) only when working on architecture details, milestones, or adapter implementation.
