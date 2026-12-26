import { memo, useCallback, useEffect, useRef, useState } from "react";
import {
  commitAllGit,
  fetchGitStatus,
  generateCommitMessage,
  pushGit,
} from "../cliAdapter";
import type { GitStatusSummary, HarnessKind, SessionStatus } from "../types";

interface GitActionsProps {
  projectPath: string;
  sessionStatus: SessionStatus;
  harness: HarnessKind;
  taskHint?: string;
}

export const GitActions = memo(function GitActions({
  projectPath,
  sessionStatus,
  harness,
  taskHint,
}: GitActionsProps) {
  const [status, setStatus] = useState<GitStatusSummary | null>(null);
  const [commitOpen, setCommitOpen] = useState(false);
  const [commitMsg, setCommitMsg] = useState("");
  const [busyAction, setBusyAction] = useState<"commit" | "push" | "generate" | null>(null);
  const [feedback, setFeedback] = useState<{
    kind: "ok" | "err";
    text: string;
  } | null>(null);

  const wrapRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const prevSessionStatus = useRef<SessionStatus>(sessionStatus);

  const refreshStatus = useCallback(async () => {
    const next = await fetchGitStatus(projectPath);
    setStatus(next);
  }, [projectPath]);

  useEffect(() => {
    setCommitOpen(false);
    setFeedback(null);
    void refreshStatus();
  }, [projectPath, refreshStatus]);

  useEffect(() => {
    if (
      prevSessionStatus.current === "running" &&
      sessionStatus !== "running"
    ) {
      void refreshStatus();
    }
    prevSessionStatus.current = sessionStatus;
  }, [sessionStatus, refreshStatus]);

  const lastFocusRefreshRef = useRef(0);
  useEffect(() => {
    const onFocus = () => {
      const now = Date.now();
      if (now - lastFocusRefreshRef.current < 2000) return;
      lastFocusRefreshRef.current = now;
      void refreshStatus();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [refreshStatus]);

  useEffect(() => {
    if (!commitOpen) return;
    window.setTimeout(() => inputRef.current?.focus(), 20);
    const onDocClick = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setCommitOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setCommitOpen(false);
    };
    document.addEventListener("mousedown", onDocClick);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onDocClick);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [commitOpen]);

  function showFeedback(kind: "ok" | "err", text: string) {
    setFeedback({ kind, text });
    window.setTimeout(() => {
      setFeedback((curr) => (curr?.text === text ? null : curr));
    }, 4500);
  }

  async function handleCommit(andPush = false) {
    const msg = commitMsg.trim();
    if (!msg || busyAction) return;
    setBusyAction("commit");
    try {
      const res = await commitAllGit(projectPath, msg);
      setCommitMsg("");
      setCommitOpen(false);
      if (andPush) {
        setBusyAction("push");
        const pushRes = await pushGit(projectPath);
        showFeedback("ok", pushRes.summary);
      } else {
        showFeedback("ok", res.summary);
      }
      await refreshStatus();
    } catch (err) {
      showFeedback("err", err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  }

  async function handlePush() {
    if (busyAction) return;
    setBusyAction("push");
    try {
      const res = await pushGit(projectPath);
      showFeedback("ok", res.summary);
      await refreshStatus();
    } catch (err) {
      showFeedback("err", err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleGenerateMsg() {
    if (busyAction) return;
    setBusyAction("generate");
    try {
      const generated = await generateCommitMessage(projectPath, harness, taskHint);
      setCommitMsg(generated);
      window.setTimeout(() => inputRef.current?.focus(), 20);
    } catch (err) {
      showFeedback("err", err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  }

  if (!status || !status.isRepo) return null;

  const canCommit = status.dirtyCount > 0 && busyAction === null;
  const canPush = status.hasRemote && status.aheadCount > 0 && busyAction === null;

  return (
    <div className="git-actions-wrap" ref={wrapRef}>
      {feedback && (
        <span
          className={`git-feedback-pill ${feedback.kind === "err" ? "is-error" : "is-ok"}`}
          title={feedback.text}
        >
          {feedback.text}
        </span>
      )}

      <button
        type="button"
        className={`git-action-btn ${status.dirtyCount > 0 ? "has-changes" : ""}`}
        disabled={!canCommit && !commitOpen}
        title={
          status.dirtyCount > 0
            ? `Commit ${status.dirtyCount} changed file(s) on ${status.branch}`
            : `Working tree clean (${status.branch})`
        }
        onClick={() => {
          void refreshStatus();
          setCommitOpen((v) => !v);
        }}
      >
        <svg
          width="12"
          height="12"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <circle cx="12" cy="12" r="4" />
          <line x1="1.05" y1="12" x2="7" y2="12" />
          <line x1="17.01" y1="12" x2="22.96" y2="12" />
        </svg>
        <span>
          {busyAction === "commit"
            ? "Committing…"
            : status.dirtyCount > 0
              ? `Commit · ${status.dirtyCount}`
              : "Commit"}
        </span>
      </button>

      <button
        type="button"
        className={`git-action-btn ${status.aheadCount > 0 ? "has-ahead" : ""}`}
        disabled={!canPush}
        title={
          !status.hasRemote
            ? "No git remote configured"
            : status.aheadCount > 0
              ? `Push ${status.aheadCount} commit(s) to remote`
              : `Up to date with remote (${status.branch})`
        }
        onClick={() => void handlePush()}
      >
        <svg
          width="12"
          height="12"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <line x1="12" y1="19" x2="12" y2="5" />
          <polyline points="5 12 12 5 19 12" />
        </svg>
        <span>
          {busyAction === "push"
            ? "Pushing…"
            : status.aheadCount > 0
              ? `Push · ${status.aheadCount}`
              : "Push"}
        </span>
      </button>

      {commitOpen && (
        <div className="git-commit-popover" role="dialog" aria-label="Commit changes">
          <div className="git-popover-head">
            <span className="git-branch-pill">{status.branch}</span>
            <span className="git-dirty-count">
              {status.dirtyCount} changed file{status.dirtyCount === 1 ? "" : "s"}
            </span>
          </div>

          {status.changedFiles.length > 0 && (
            <div className="git-changed-list">
              {status.changedFiles.map((file) => (
                <div key={file} className="git-changed-item" title={file}>
                  {file}
                </div>
              ))}
              {status.dirtyCount > status.changedFiles.length && (
                <div className="git-changed-more">
                  +{status.dirtyCount - status.changedFiles.length} more…
                </div>
              )}
            </div>
          )}

          <div className="git-input-wrap">
            <textarea
              ref={inputRef}
              rows={2}
              className="git-commit-input"
              placeholder="Commit message…"
              value={commitMsg}
              onChange={(e) => setCommitMsg(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void handleCommit(false);
                }
              }}
            />
            <button
              type="button"
              className={`git-ai-btn ${busyAction === "generate" ? "is-loading" : ""}`}
              disabled={status.dirtyCount === 0 || busyAction !== null}
              title="Generate quick AI commit summary"
              aria-label="Generate quick AI commit summary"
              onClick={() => void handleGenerateMsg()}
            >
              <svg
                width="13"
                height="13"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.9"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M12 2l2.2 6.2L20.5 10.5l-6.3 2.3L12 19l-2.2-6.2L3.5 10.5l6.3-2.3L12 2z" />
                <path d="M19 16v4M17 18h4" />
              </svg>
            </button>
          </div>

          <div className="git-popover-actions">
            <button
              type="button"
              className="git-submit-btn"
              disabled={!commitMsg.trim() || status.dirtyCount === 0 || busyAction !== null}
              onClick={() => void handleCommit(false)}
            >
              Commit
            </button>
            {status.hasRemote && (
              <button
                type="button"
                className="git-submit-btn primary"
                disabled={!commitMsg.trim() || status.dirtyCount === 0 || busyAction !== null}
                onClick={() => void handleCommit(true)}
              >
                Commit & Push
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
});
