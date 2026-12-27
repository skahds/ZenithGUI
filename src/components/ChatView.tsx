import { useRef, useState } from "react";
import type {
  ApprovalMode,
  DraftAttachment,
  FilePreviewTarget,
  HarnessAvailability,
  HarnessKind,
  ModelOption,
  Project,
  TabSession,
} from "../types";
import { UiIcons } from "../icons";
import { useChatFind } from "../hooks/useChatFind";
import { GitActions } from "./GitActions";
import { ChatMessageList, type ChatMessageListHandle } from "./ChatMessageList";
import { ChatComposer } from "./ChatComposer";

interface ChatViewProps {
  tab: TabSession;
  project: Project;
  availability: Record<HarnessKind, HarnessAvailability>;
  modelsByHarness: Record<HarnessKind, ModelOption[]>;
  modelsLoading: boolean;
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
  onRespondPermission: (
    messageId: string,
    requestId: string,
    decision: "allow" | "always_allow" | "deny"
  ) => void;
  onRebindProject: () => void;
  onOpenFile?: (target: FilePreviewTarget) => void;
  customIconSrc?: string | null;
}

export function ChatView({
  tab,
  project,
  availability,
  modelsByHarness,
  modelsLoading,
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
  onRespondPermission,
  onRebindProject,
  onOpenFile,
  customIconSrc = null,
}: ChatViewProps) {
  const [sessionIdExpanded, setSessionIdExpanded] = useState(false);
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const streamRef = useRef<HTMLDivElement | null>(null);
  const messageListRef = useRef<ChatMessageListHandle | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const {
    findOpen,
    setFindOpen,
    findQuery,
    setFindQuery,
    findMatchIdx,
    setFindMatchIdx,
    findMatchCount,
    findInputRef,
    stepFindMatch,
  } = useChatFind({ streamRef, messages: tab.messages });

  return (
    <div className="chat-view">
      <div className="chat-subbar">
        <button
          type="button"
          className="cwd-chip"
          onClick={onRebindProject}
          title="Change bound project directory"
        >
          <UiIcons.Folder size={13} />
          <span className="cwd-name">{project.name}</span>
          <span className="cwd-sep">/</span>
          <span className="cwd-path">{project.path}</span>
        </button>
        <div className="subbar-meta">
          <GitActions
            projectPath={project.path}
            sessionStatus={tab.status}
            harness={tab.harness}
            taskHint={tab.title}
          />
          <span className={`status-pill status-${tab.status}`}>
            <span className="status-dot" />
            {tab.status === "running"
              ? "Streaming"
              : tab.status === "compacting"
                ? "Compacting"
                : tab.status === "error"
                  ? "Error"
                  : "Ready"}
          </span>
          {tab.cliSessionId && (
            <button
              type="button"
              className={`session-id-chip ${sessionIdExpanded ? "is-expanded" : "is-collapsed"}`}
              title={
                sessionIdExpanded
                  ? `CLI Session ID: ${tab.cliSessionId} (click to collapse)`
                  : `CLI Session ID: ${tab.cliSessionId} (click to expand)`
              }
              onClick={() => setSessionIdExpanded((v) => !v)}
            >
              {sessionIdExpanded
                ? tab.cliSessionId
                : `${tab.cliSessionId.slice(0, 8)}…`}
            </button>
          )}
        </div>
      </div>

      {findOpen && (
        <div className="chat-find-bar">
          <input
            ref={findInputRef}
            type="text"
            className="chat-find-input"
            placeholder="Find in chat..."
            value={findQuery}
            onChange={(e) => {
              setFindQuery(e.target.value);
              setFindMatchIdx(0);
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                setFindOpen(false);
                textareaRef.current?.focus();
              } else if (e.key === "Enter") {
                e.preventDefault();
                stepFindMatch(e.shiftKey ? -1 : 1);
              }
            }}
          />
          <span className="chat-find-count">
            {findQuery.trim()
              ? findMatchCount > 0
                ? `${findMatchIdx + 1} / ${findMatchCount}`
                : "0 / 0"
              : ""}
          </span>
          <button
            type="button"
            className="chat-find-btn"
            title="Previous match (Shift+Enter)"
            disabled={findMatchCount === 0}
            onClick={() => stepFindMatch(-1)}
          >
            ▲
          </button>
          <button
            type="button"
            className="chat-find-btn"
            title="Next match (Enter)"
            disabled={findMatchCount === 0}
            onClick={() => stepFindMatch(1)}
          >
            ▼
          </button>
          <button
            type="button"
            className="chat-find-btn"
            title="Close (Esc)"
            onClick={() => {
              setFindOpen(false);
              textareaRef.current?.focus();
            }}
          >
            <UiIcons.Close />
          </button>
        </div>
      )}

      <ChatMessageList
        ref={messageListRef}
        streamRef={streamRef}
        messages={tab.messages}
        decoration={tab.decoration}
        project={project}
        onSend={onSend}
        onRespondPermission={onRespondPermission}
        onOpenFile={onOpenFile}
        onShowScrollBottomChange={setShowScrollBottom}
        customIconSrc={customIconSrc}
      />

      <ChatComposer
        tab={tab}
        project={project}
        availability={availability}
        modelsByHarness={modelsByHarness}
        modelsLoading={modelsLoading}
        showScrollBottom={showScrollBottom}
        textareaRef={textareaRef}
        onScrollToBottom={() => messageListRef.current?.scrollToBottom()}
        onRefreshModels={onRefreshModels}
        onSend={onSend}
        onSteer={onSteer}
        onQueue={onQueue}
        onRemoveQueued={onRemoveQueued}
        onSendQueuedNow={onSendQueuedNow}
        onStop={onStop}
        onChangeDraft={onChangeDraft}
        onChangeDraftAttachments={onChangeDraftAttachments}
        onChangeHarness={onChangeHarness}
        onChangeEffort={onChangeEffort}
        onChangeApprovalMode={onChangeApprovalMode}
        onChangeAllowedTools={onChangeAllowedTools}
        onOpenFile={onOpenFile}
      />
    </div>
  );
}
