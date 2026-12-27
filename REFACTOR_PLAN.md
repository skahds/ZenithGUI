# UI Refactor Plan (Stages 2–4)

Goal: Break up the largest frontend monoliths so editing or inspecting UI code doesn't blow up session context windows (~25k–80k+ tokens per session). Each stage is designed to be completed and verified in **one separate session / commit**.

## Completed

- **Stage 1 (`src/styles.css`)** — Split 4,945-line stylesheet into 11 contiguous modules under `src/styles/`, with `src/styles.css` acting as an ordered `@import` barrel so cascade order is identical.
- **Stage 2 (`src/App.tsx`)** — Reduced from 3,312 lines to 2,230 lines by extracting:
  - `src/utils/quota.ts` (202 lines)
  - `src/utils/stateMerge.ts` (107 lines)
  - `src/utils/domHelpers.ts` (62 lines)
  - `src/hooks/useStreamingDeltas.ts` (129 lines)
  - `src/hooks/useQuotaPolling.ts` (162 lines)
  - `src/hooks/useRemoteSync.ts` (526 lines)
  - `src/components/HeaderQuotaBadges.tsx` (82 lines)
  - `src/components/AppContextMenus.tsx` (171 lines)
- **Stage 3 (`src/components/ChatView.tsx`)** — Reduced from 1,547 lines to 240 lines by extracting:
  - `src/hooks/useChatFind.ts` (129 lines)
  - `src/components/ChatMessageList.tsx` (735 lines)
  - `src/components/ChatComposer.tsx` (645 lines)
- **Stage 4 (`src/mobile/MobileApp.tsx`)** — Reduced from 2,188 lines to 1,300 lines by deduplicating state merge helpers into `src/utils/stateMerge.ts` (107 → 253 lines) and extracting:
  - `src/mobile/utils.ts` (40 lines)
  - `src/mobile/useMobileSync.ts` (405 lines)
  - `src/mobile/components/MobileTabsBar.tsx` (76 lines)
  - `src/mobile/components/MobileChatStream.tsx` (299 lines)
  - `src/mobile/components/MobileComposer.tsx` (104 lines)

---

## Stage 2 (Done) — Split `src/App.tsx`

### Targets to extract

1. **`src/utils/quota.ts`** (pure functions, ~165 lines)
   - Move from `src/App.tsx` (~lines 137–303):
     - `parseAgyQuota`
     - `extractClaudeReset`
     - `formatCountdownFromDate`
     - `formatResetCountdown`
     - `parseClaudeResetToDate`
     - `formatClaudeResetCountdown`
     - `parseClaudeQuota`
   - Move the related quota types (`QuotaRow`, `ClaudeQuotaParsed`, etc.) if local to `App.tsx`.

2. **`src/utils/stateMerge.ts`** (pure functions, shared with Stage 4 / `MobileApp.tsx`)
   - Move permission reconciliation and tab-merge helpers out of `App.tsx` (~lines 2347–2460):
     - `collectResolvedPerms`
     - `applyResolvedPermsToTab`
     - `mergeAuthoritativeState` (check differences with `MobileApp.tsx` lines 132–240 before unifying in Stage 4)

3. **`src/utils/domHelpers.ts` (or keep small helpers in existing `src/utils/`)**
   - `isImageFilePath`, `clampNumber`, `loadSavedWidth`, `defaultModelsMap` (~lines 105–136, 304–314).

4. **`src/hooks/useStreamingDeltas.ts`**
   - Extract `appendMessageDelta`, `appendMessageBlockRef`, `flushPendingDeltas`, and `queueStreamingDelta` (~lines 692–802).
   - Keep `tabsRef` / batching behavior identical; avoid changing rAF/timer scheduling during extraction.

5. **`src/hooks/useQuotaPolling.ts`**
   - Extract `refreshAgyQuota`, `refreshClaudeQuota`, their `useEffect` polling timers (~lines 535–650), and the derived `useMemo` values (`agyQuotaRows`, `headerQuotaLevel`, `quotaTooltip`, `claudeQuota`, `claudeQuotaLevel`, `claudeQuotaSegments`, `claudeQuotaTooltip`, ~lines 2227–2295).

6. **`src/hooks/useRemoteSync.ts`**
   - Extract remote status polling (`anyRemoteRunning`, timer ~lines 668–690) and live state push/sync handlers (~lines 892–970, 2340–2570).

7. **Optional UI subcomponents (if `App.tsx` is still >1,200 lines)**
   - Header quota badge/popover component
   - Tab context menu component (~lines 3120+)

### Verification checklist
- `npm run build` (`tsc --noEmit && vite build`) passes cleanly.
- Smoke test:
  - Send a prompt and confirm streaming deltas + tool call cards render smoothly.
  - Trigger a permission request and allow/deny it (confirm no stale pending status).
  - Verify AGY/Claude quota meters populate in the header.
  - Verify tabs, resizing, context menu, and handoff still work.

---

## Stage 3 (Done) — Split `src/components/ChatView.tsx`

### Targets to extract

1. **`src/hooks/useChatFind.ts`**
   - Extract custom Ctrl+F DOM range scanning, match clamping, `scrollToFindMatch`, and `stepFindMatch` (~lines 895–960).

2. **`src/components/ChatComposer.tsx`**
   - Extract the composer area: auto-resizing `<textarea>`, paste/drop file attachment handling (~lines 985–1043, 1280+), submit/queue actions, model/effort/approval controls, and the queued prompts bar.

3. **`src/components/ChatMessageList.tsx`** (or `ChatMessageItem.tsx`)
   - Extract the scrolling message stream (`handleStreamScroll`, `scrollToBottom`, message list rendering, empty states).

### Verification checklist
- `npm run build` passes cleanly.
- Smoke test:
  - Streaming keeps pinned-to-bottom when at bottom, and stops auto-scrolling when scrolled up.
  - Ctrl+F find bar highlights, counts, and steps across matches.
  - Pasting/dropping an image creates an attachment preview and sends properly.
  - Queuing a prompt during an active run and sending it immediately works.

---

## Stage 4 (Done) — Split `src/mobile/MobileApp.tsx`

### Targets to extract

1. **Deduplicate shared helpers**
   - Replace local `collectResolvedPerms`, `applyResolvedPermsToTab`, and `mergeAuthoritativeState` (~lines 132–250) with the shared `src/utils/stateMerge.ts` created in Stage 2.
   - Move/share pure helpers if also useful on desktop: `extractImagePaths`, `formatTokens`, `basename` (~lines 44–85).

2. **Extract mobile subcomponents**
   - `src/mobile/components/MobileChatStream.tsx` — message rendering & scroll-to-bottom.
   - `src/mobile/components/MobileComposer.tsx` — mobile input, file picker, send/stop controls.
   - `src/mobile/components/MobileTabsBar.tsx` / drawer — session/project switching (if inline in `MobileApp.tsx`).

3. **Extract sync hook**
   - `src/mobile/useMobileSync.ts` — catch-up timer, `activeRunIdByTab` / `assistantMsgIdByTab` refs, and remote client event handling.

### Verification checklist
- `npm run build` passes cleanly.
- Smoke test on mobile client / remote view:
  - Authoritative state merge doesn't overwrite newer local streaming chunks.
  - Permission decisions made on mobile reflect on desktop and vice versa.
  - Sending messages, attaching images, and switching tabs work.

---

## Optional Stage 5 — Rust backend (only if needed later)

If backend sessions also feel heavy, consider splitting:
- `src-tauri/src/mobile_server.rs` (1,357 lines / ~14.0k tokens) — split HTTP routes, WebSocket/event broadcast, and auth/QR helpers into `mobile_server/` submodules.
- `src-tauri/src/lib.rs` (1,028 lines / ~8.5k tokens) — group `#[tauri::command]` handlers by domain into dedicated modules.
