import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import {
  APPROVAL_MODE_META,
  HARNESS_META,
  type ApprovalMode,
  type DraftAttachment,
  type FilePreviewTarget,
  type HarnessAvailability,
  type HarnessKind,
  type ModelOption,
  type Project,
  type TabSession,
} from "../types";
import { UiIcons } from "../icons";
import { makeId } from "../store";
import { isTauriRuntime } from "../platform";
import { saveClipboardAttachment } from "../cliAdapter";
import {
  VoiceRecorder,
  buildWhisperContextPrompt,
  getWhisperStatus,
  transcribeAudio,
  type WhisperStatus,
} from "../whisper";
import { ModelPicker } from "./ModelPicker";

function readFileAsBase64(file: File): Promise<{ base64: string; dataUrl: string }> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = typeof reader.result === "string" ? reader.result : "";
      const commaIdx = dataUrl.indexOf(",");
      const base64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : "";
      resolve({ base64, dataUrl });
    };
    reader.onerror = () => reject(reader.error ?? new Error("Failed to read file"));
    reader.readAsDataURL(file);
  });
}

interface ChatComposerProps {
  tab: TabSession;
  project: Project;
  availability: Record<HarnessKind, HarnessAvailability>;
  modelsByHarness: Record<HarnessKind, ModelOption[]>;
  modelsLoading: boolean;
  showScrollBottom: boolean;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  onScrollToBottom: () => void;
  onRefreshModels: () => void;
  onSend: (prompt: string, attachments?: DraftAttachment[]) => void;
  onSteer: (prompt: string, attachments?: DraftAttachment[]) => void;
  onQueue: (prompt: string, attachments?: DraftAttachment[]) => void;
  onRemoveQueued: (queueId: string) => void;
  onSendQueuedNow: (queueId: string) => void;
  onStop: () => void;
  onChangeDraft: (draft: string) => void;
  onChangeDraftAttachments: (attachments: DraftAttachment[]) => void;
  onChangeHarness: (harness: HarnessKind, model: string) => void;
  onChangeEffort: (effort: string) => void;
  onChangeApprovalMode: (mode: ApprovalMode) => void;
  onChangeAllowedTools: (tools: string) => void;
  onOpenFile?: (target: FilePreviewTarget) => void;
}

export function ChatComposer({
  tab,
  project,
  availability,
  modelsByHarness,
  modelsLoading,
  showScrollBottom,
  textareaRef,
  onScrollToBottom,
  onRefreshModels,
  onSend,
  onSteer,
  onQueue,
  onRemoveQueued,
  onSendQueuedNow,
  onStop,
  onChangeDraft,
  onChangeDraftAttachments,
  onChangeHarness,
  onChangeEffort,
  onChangeApprovalMode,
  onChangeAllowedTools,
  onOpenFile,
}: ChatComposerProps) {
  const draft = tab.draft ?? "";
  const attachments = tab.draftAttachments ?? [];
  const [toolsOpen, setToolsOpen] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [attachError, setAttachError] = useState<string | null>(null);
  const [whisperStatus, setWhisperStatus] = useState<WhisperStatus | null>(null);
  const [voiceState, setVoiceState] = useState<"idle" | "recording" | "transcribing">("idle");
  const [voicePreview, setVoicePreview] = useState("");
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const recorderRef = useRef<VoiceRecorder | null>(null);
  const previewTimerRef = useRef<number | null>(null);
  const previewInFlightRef = useRef(false);
  const draftRef = useRef(draft);
  const isBusy = tab.status === "running" || tab.status === "compacting";

  useEffect(() => {
    draftRef.current = draft;
  }, [draft]);

  useEffect(() => {
    let cancelled = false;
    void getWhisperStatus()
      .then((status) => {
        if (!cancelled) setWhisperStatus(status);
      })
      .catch(() => {
        if (!cancelled) {
          setWhisperStatus({
            available: false,
            binaryPath: null,
            modelPath: null,
            modelName: null,
            note: "Failed to check local Whisper status.",
          });
        }
      });
    return () => {
      cancelled = true;
      if (previewTimerRef.current !== null) {
        window.clearInterval(previewTimerRef.current);
        previewTimerRef.current = null;
      }
      if (recorderRef.current) {
        void recorderRef.current.stop();
        recorderRef.current = null;
      }
    };
  }, []);

  const stopPreviewLoop = () => {
    if (previewTimerRef.current !== null) {
      window.clearInterval(previewTimerRef.current);
      previewTimerRef.current = null;
    }
  };

  const toggleVoiceRecording = async () => {
    setVoiceError(null);

    if (voiceState === "transcribing") return;

    if (voiceState === "recording") {
      stopPreviewLoop();
      const recorder = recorderRef.current;
      recorderRef.current = null;
      setVoiceState("transcribing");
      try {
        const wav = recorder ? await recorder.stop() : null;
        if (wav) {
          const contextPrompt = buildWhisperContextPrompt(
            tab.messages,
            project.name,
            draftRef.current
          );
          const text = await transcribeAudio(wav, contextPrompt);
          if (text) {
            const current = draftRef.current;
            const sep = current.trim().length === 0 ? "" : current.endsWith(" ") ? "" : " ";
            onChangeDraft(`${current}${sep}${text}`);
            requestAnimationFrame(() => textareaRef.current?.focus());
          }
        }
      } catch (err) {
        setVoiceError(err instanceof Error ? err.message : String(err));
      } finally {
        setVoicePreview("");
        setVoiceState("idle");
      }
      return;
    }

    // Start recording
    const status = whisperStatus ?? (await getWhisperStatus().catch(() => null));
    if (status) setWhisperStatus(status);
    if (!status?.available) {
      setVoiceError(
        status?.note ?? "Local whisper.cpp is not installed. Run scripts/download-whisper.ps1."
      );
      return;
    }

    const recorder = new VoiceRecorder();
    try {
      await recorder.start();
    } catch (err) {
      setVoiceError(
        err instanceof Error ? `Mic access failed: ${err.message}` : "Mic access failed."
      );
      return;
    }

    recorderRef.current = recorder;
    setVoicePreview("");
    setVoiceState("recording");

    // Live transparent preview: transcribe the rolling audio window every ~1.8s
    previewTimerRef.current = window.setInterval(() => {
      if (!recorderRef.current || previewInFlightRef.current) return;
      const wav = recorderRef.current.snapshotWavBase64(12);
      if (!wav) return;
      previewInFlightRef.current = true;
      const contextPrompt = buildWhisperContextPrompt(
        tab.messages,
        project.name,
        draftRef.current
      );
      void transcribeAudio(wav, contextPrompt)
        .then((partial) => {
          if (recorderRef.current && partial) {
            setVoicePreview(partial);
          }
        })
        .catch(() => {
          // Keep recording even if a transient preview chunk fails
        })
        .finally(() => {
          previewInFlightRef.current = false;
        });
    }, 1800);
  };

  // Auto-expand textarea vertically as draft text grows.
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    const nextHeight = Math.min(Math.max(el.scrollHeight, 44), 240);
    el.style.height = `${nextHeight}px`;
  }, [draft, tab.id, textareaRef]);

  async function ingestFiles(files: File[]) {
    if (files.length === 0) return;
    setAttachError(null);
    const added: DraftAttachment[] = [];
    for (const file of files) {
      try {
        const { base64, dataUrl } = await readFileAsBase64(file);
        const ext = file.type.split("/")[1]?.split(";")[0] || "bin";
        const fallbackName = `pasted-${Date.now()}.${ext}`;
        const name = file.name && file.name !== "image.png" ? file.name : fallbackName;
        const savedPath = await saveClipboardAttachment(name, base64);
        const path = savedPath ?? name;
        const previewDataUrl = file.type.startsWith("image/")
          ? isTauriRuntime() && savedPath
            ? convertFileSrc(savedPath)
            : dataUrl
          : undefined;
        added.push({
          id: makeId(),
          name,
          path,
          mimeType: file.type || "application/octet-stream",
          size: file.size,
          previewDataUrl,
        });
      } catch (err) {
        setAttachError(err instanceof Error ? err.message : String(err));
      }
    }
    if (added.length > 0) {
      onChangeDraftAttachments([...attachments, ...added]);
    }
  }

  function handlePaste(e: React.ClipboardEvent<HTMLTextAreaElement>) {
    const dt = e.clipboardData;
    if (!dt) return;
    const files: File[] = [];
    if (dt.files && dt.files.length > 0) {
      for (let i = 0; i < dt.files.length; i++) {
        const f = dt.files[i];
        if (f) files.push(f);
      }
    } else if (dt.items) {
      for (let i = 0; i < dt.items.length; i++) {
        const item = dt.items[i];
        if (item.kind === "file") {
          const f = item.getAsFile();
          if (f) files.push(f);
        }
      }
    }
    if (files.length > 0) {
      e.preventDefault();
      void ingestFiles(files);
    }
  }

  function submit() {
    const trimmed = draft.trim();
    if (!trimmed && attachments.length === 0) return;
    if (tab.status === "compacting") return;
    if (tab.status === "running") {
      onSteer(trimmed, attachments);
    } else {
      onSend(trimmed, attachments);
    }
    textareaRef.current?.focus();
  }

  function queueDraft() {
    const trimmed = draft.trim();
    if (!trimmed && attachments.length === 0) return;
    if (tab.status !== "running") return;
    onQueue(trimmed, attachments);
    textareaRef.current?.focus();
  }

  const queuedPrompts = tab.queuedPrompts ?? [];
  const meta = HARNESS_META[tab.harness];
  const harnessAvail = availability[tab.harness];
  const isAvailable = harnessAvail?.available ?? meta.available;

  return (
    <div className="composer-wrap">
      {showScrollBottom && (
        <button
          type="button"
          className={`scroll-bottom-btn ${isBusy ? "is-streaming" : ""}`}
          onClick={onScrollToBottom}
          title="Scroll to latest message"
          aria-label="Scroll to latest message"
        >
          <UiIcons.ChevronDown />
          <span>{isBusy ? "New output" : "Jump to bottom"}</span>
        </button>
      )}
      {queuedPrompts.length > 0 && (
        <div className="queued-prompts-bar" aria-label="Queued prompts">
          <div className="queued-prompts-header">
            <span>Queued ({queuedPrompts.length})</span>
            <span className="queued-prompts-hint">Auto-sends when current run finishes</span>
          </div>
          <div className="queued-prompts-list">
            {queuedPrompts.map((q, idx) => (
              <div key={q.id} className="queued-prompt-item">
                <span className="queued-prompt-idx">#{idx + 1}</span>
                <span className="queued-prompt-text" title={q.text}>
                  {q.text || `${q.attachments?.length ?? 0} attachment(s)`}
                </span>
                {q.attachments && q.attachments.length > 0 && (
                  <span className="queued-prompt-att">+{q.attachments.length} file</span>
                )}
                <button
                  type="button"
                  className="queued-prompt-btn"
                  title="Interrupt and send now (Steer)"
                  onClick={() => onSendQueuedNow(q.id)}
                >
                  Steer
                </button>
                <button
                  type="button"
                  className="queued-prompt-remove"
                  title="Remove from queue"
                  onClick={() => onRemoveQueued(q.id)}
                >
                  <UiIcons.Close />
                </button>
              </div>
            ))}
          </div>
        </div>
      )}
      <div
        className={`composer ${dragOver ? "drag-over" : ""}`}
        onDragOver={(e) => {
          e.preventDefault();
          setDragOver(true);
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragOver(false);
          const dropped = Array.from(e.dataTransfer.files ?? []);
          if (dropped.length > 0) {
            void ingestFiles(dropped);
          }
        }}
      >
        {attachments.length > 0 && (
          <div className="composer-attachments">
            {attachments.map((att) =>
              att.previewDataUrl ? (
                <div key={att.id} className="attachment-tile" title={`Preview ${att.path}`}>
                  <button
                    type="button"
                    className="attachment-tile-preview"
                    onClick={() => onOpenFile?.({ path: att.path })}
                  >
                    <img
                      src={att.previewDataUrl}
                      alt={att.name}
                      className="attachment-tile-img"
                    />
                  </button>
                  <button
                    type="button"
                    className="attachment-tile-remove"
                    title="Remove attachment"
                    onClick={() =>
                      onChangeDraftAttachments(
                        attachments.filter((a) => a.id !== att.id)
                      )
                    }
                  >
                    <UiIcons.Close />
                  </button>
                </div>
              ) : (
                <div key={att.id} className="attachment-chip" title={att.path}>
                  <button
                    type="button"
                    className="attachment-chip-open"
                    onClick={() => onOpenFile?.({ path: att.path })}
                  >
                    <svg width={13} height={13} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                      <polyline points="14 2 14 8 20 8" />
                    </svg>
                    <span className="attachment-name">{att.name}</span>
                  </button>
                  <button
                    type="button"
                    className="attachment-remove"
                    title="Remove attachment"
                    onClick={() =>
                      onChangeDraftAttachments(
                        attachments.filter((a) => a.id !== att.id)
                      )
                    }
                  >
                    <UiIcons.Close />
                  </button>
                </div>
              )
            )}
          </div>
        )}
        {attachError && (
          <div className="attachment-error">{attachError}</div>
        )}
        {voiceError && (
          <div className="attachment-error">{voiceError}</div>
        )}
        <div className="composer-input-row">
          <textarea
            ref={textareaRef}
            rows={1}
            placeholder={
              tab.status === "compacting"
                ? "Compacting conversation... press Esc or click Stop"
                : tab.status === "running"
                  ? "Running... Enter to steer, Ctrl+Enter or Queue to wait, Esc to stop"
                  : `Message ${meta.label} in ${project.name}... (paste or drop files/images)`
            }
            value={draft}
            onChange={(e) => onChangeDraft(e.target.value)}
            onPaste={handlePaste}
            onKeyDown={(e) => {
              if (e.key === "Escape" && isBusy) {
                e.preventDefault();
                onStop();
                return;
              }
              if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && tab.status === "running") {
                e.preventDefault();
                queueDraft();
                return;
              }
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                submit();
              }
            }}
          />
          <button
            type="button"
            className={`mic-btn composer-mic-inline ${voiceState === "recording" ? "is-recording" : ""}`}
            disabled={voiceState === "transcribing"}
            aria-label={
              voiceState === "recording"
                ? "Stop recording and transcribe"
                : voiceState === "transcribing"
                  ? "Transcribing audio"
                  : "Voice input (local Whisper)"
            }
            title={
              voiceState === "recording"
                ? "Stop recording and insert transcript"
                : voiceState === "transcribing"
                  ? "Transcribing..."
                  : whisperStatus?.available
                    ? `Dictate with local Whisper (${whisperStatus.modelName ?? "ready"})`
                    : whisperStatus?.note ?? "Dictate with local Whisper"
            }
            onClick={() => void toggleVoiceRecording()}
          >
            {voiceState === "recording" ? <UiIcons.Stop /> : <UiIcons.Mic />}
          </button>
        </div>
        {voiceState !== "idle" && (
          <div className="voice-preview-bar" aria-live="polite">
            <span
              className={`voice-preview-dot ${voiceState === "transcribing" ? "is-processing" : ""}`}
            />
            <span className="voice-preview-text">
              {voiceState === "transcribing"
                ? voicePreview || "Finishing transcription..."
                : voicePreview || "Listening..."}
            </span>
          </div>
        )}
        {toolsOpen && (
          <div className="allowed-tools-bar">
            <label htmlFor={`tools-${tab.id}`}>Allowed tools</label>
            <input
              id={`tools-${tab.id}`}
              type="text"
              value={tab.allowedTools}
              placeholder="e.g. Read, Edit, Bash(git status)"
              onChange={(e) => onChangeAllowedTools(e.target.value)}
            />
            {tab.allowedTools.trim() && (
              <button
                type="button"
                className="btn-clear-tools"
                onClick={() => onChangeAllowedTools("")}
              >
                Clear
              </button>
            )}
          </div>
        )}
        <div className="composer-toolbar">
          <div className="composer-selectors">
            <ModelPicker
              harness={tab.harness}
              model={tab.model}
              effort={tab.effort}
              availability={availability}
              modelsByHarness={modelsByHarness}
              modelsLoading={modelsLoading}
              onSelect={onChangeHarness}
              onChangeEffort={onChangeEffort}
              onRefresh={onRefreshModels}
            />
            <select
              className={`approval-select mode-${tab.approvalMode}`}
              value={tab.approvalMode}
              aria-label="Select approval mode"
              title={APPROVAL_MODE_META[tab.approvalMode].description}
              onChange={(e) =>
                onChangeApprovalMode(e.target.value as ApprovalMode)
              }
            >
              {(Object.keys(APPROVAL_MODE_META) as ApprovalMode[]).map(
                (mode) => (
                  <option key={mode} value={mode}>
                    {APPROVAL_MODE_META[mode].label}
                  </option>
                )
              )}
            </select>
            <button
              type="button"
              className={`tools-toggle-btn ${toolsOpen || tab.allowedTools.trim() ? "active" : ""}`}
              title="Configure allowed tools for this tab"
              onClick={() => setToolsOpen((v) => !v)}
            >
              <UiIcons.Shield />
              <span>
                {tab.allowedTools.trim() ? "Tools*" : "Tools"}
              </span>
            </button>
            {!isAvailable && (
              <span className="adapter-note" title={harnessAvail?.note}>
                {tab.harness === "codex"
                  ? "Planned adapter"
                  : "CLI not detected"}
              </span>
            )}
          </div>
          <div className="composer-actions">
            {isBusy ? (
              <>
                {tab.status === "running" && (
                  <>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={!draft.trim() && attachments.length === 0}
                      title="Queue this message to auto-send when the current run finishes (Ctrl+Enter)"
                      onClick={queueDraft}
                    >
                      <span>Queue</span>
                    </button>
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={!draft.trim() && attachments.length === 0}
                      title="Interrupt current run and immediately send this prompt (Enter)"
                      onClick={submit}
                    >
                      <UiIcons.Send />
                      <span>Steer</span>
                    </button>
                  </>
                )}
                <button
                  type="button"
                  className="btn btn-danger btn-sm"
                  onClick={onStop}
                >
                  <UiIcons.Stop />
                  <span>Stop</span>
                </button>
              </>
            ) : (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={!draft.trim() && attachments.length === 0}
                onClick={submit}
              >
                <UiIcons.Send />
                <span>Send</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
