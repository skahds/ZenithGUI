import { useRef, useState } from "react";
import type {
  ApprovalMode,
  DelegationMode,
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
import { ChatMessageList, type ChatMessageListHandle, type ChatReadingPosition } from "./ChatMessageList";
import { ChatComposer } from "./ChatComposer";

interface ChatViewProps {
  readingPositions: Map<string, ChatReadingPosition>;
  tab: TabSession;
  project: Project;
  availability: Record<HarnessKind, HarnessAvailability>;
  modelsByHarness: Record<HarnessKind, ModelOption[]>;
  modelsLoading: boolean;
  onRefreshModels: () => void;
  onSend: (prompt: string, attachments?: DraftAttachment[], mode?: DelegationMode) => void;
  onSteer: (prompt: string, attachments?: DraftAttachment[], mode?: DelegationMode) => void;
  onQueue: (prompt: string, attachments?: DraftAttachment[], mode?: DelegationMode) => void;
  onRemoveQueued: (queueId: string) => void;
  onSendQueuedNow: (queueId: string) => void;
  onStop: () => void;
  onChangeDraft: (draft: string) => void;
  onChangeDraftAttachments: (attachments: DraftAttachment[]) => void;
  onChangeHarness: (harness: HarnessKind, model: string) => void;
  onChangeEffort: (effort: string) => void;
  onToggleDelegated: () => void;
  onChangeDiscussor: (harness: HarnessKind, model: string, effort?: string) => void;
  onChangeApprovalMode: (mode: ApprovalMode) => void;
  onRespondPermission: (
    messageId: string,
    requestId: string,
    decision: "allow" | "always_allow" | "deny"
  ) => void;
  onOpenFile?: (target: FilePreviewTarget) => void;
  customIconSrc?: string | null;
}

export function ChatView({
  readingPositions,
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
  onToggleDelegated,
  onChangeDiscussor,
  onChangeApprovalMode,
  onRespondPermission,
  onOpenFile,
  customIconSrc = null,
}: ChatViewProps) {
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
        tabId={tab.id}
        readingPositions={readingPositions}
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
        key={tab.id}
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
        onToggleDelegated={onToggleDelegated}
        onChangeDiscussor={onChangeDiscussor}
        onChangeApprovalMode={onChangeApprovalMode}
        onOpenFile={onOpenFile}
      />
    </div>
  );
}
