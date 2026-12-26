import { useEffect, useMemo, useRef, useState } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import type { SessionStatus } from "../types";
import type { ThemeCharacter } from "../themes";
import { isTauriRuntime } from "../platform";

interface SidebarCharacterProps {
  character: ThemeCharacter | null;
  status: SessionStatus;
  scale?: number;
}

export function SidebarCharacter({
  character,
  status,
  scale = 1,
}: SidebarCharacterProps) {
  const slotRef = useRef<HTMLDivElement | null>(null);
  const [slotHeight, setSlotHeight] = useState(0);
  const [frameIdx, setFrameIdx] = useState(0);
  const [showDone, setShowDone] = useState(false);
  const [sleeping, setSleeping] = useState(false);
  const prevStatusRef = useRef<SessionStatus>(status);
  const idleSinceRef = useRef<number>(Date.now());

  const hasCharacter = Boolean(character && isTauriRuntime());

  useEffect(() => {
    const el = slotRef.current;
    if (!el || !hasCharacter) return;
    setSlotHeight(el.getBoundingClientRect().height);
    const ro = new ResizeObserver((entries) => {
      const h = entries[0]?.contentRect.height ?? 0;
      setSlotHeight(h);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [hasCharacter]);

  useEffect(() => {
    const prev = prevStatusRef.current;
    prevStatusRef.current = status;

    if (status === "running" || status === "compacting") {
      setSleeping(false);
      setShowDone(false);
      return;
    }

    idleSinceRef.current = Date.now();
    if ((prev === "running" || prev === "compacting") && status === "idle") {
      setSleeping(false);
      setShowDone(true);
      const hold = character?.doneHoldMs ?? 3200;
      const timer = window.setTimeout(() => setShowDone(false), hold);
      return () => window.clearTimeout(timer);
    }
  }, [status, character?.doneHoldMs]);

  useEffect(() => {
    if (!character || status !== "idle" || showDone) return;
    const sleepAfter = character.sleepAfterMs ?? 180_000;
    const remaining = Math.max(1000, sleepAfter - (Date.now() - idleSinceRef.current));
    const timer = window.setTimeout(() => setSleeping(true), remaining);
    return () => window.clearTimeout(timer);
  }, [character, status, showDone]);

  const effectiveState = useMemo(() => {
    if (!character) return "idle";
    if (status === "error" && character.states.error?.length) return "error";
    if (status === "compacting" && character.states.compacting?.length) return "compacting";
    if (status === "running" && character.states.running?.length) return "running";
    if (showDone && character.states.done?.length) return "done";
    if (sleeping && character.states.sleep?.length) return "sleep";
    return character.states.idle?.length ? "idle" : Object.keys(character.states)[0] ?? "idle";
  }, [character, status, showDone, sleeping]);

  const frames = character?.states[effectiveState] ?? [];

  useEffect(() => {
    setFrameIdx(0);
    if (frames.length <= 1) return;
    const interval = window.setInterval(
      () => setFrameIdx((i) => (i + 1) % frames.length),
      Math.max(220, character?.frameMs ?? 420)
    );
    return () => window.clearInterval(interval);
  }, [effectiveState, frames.length, character?.frameMs]);

  if (!character || !isTauriRuntime() || frames.length === 0) {
    return null;
  }

  const enoughSpace = slotHeight >= 86;
  const activePath = frames[frameIdx % frames.length];
  const src = convertFileSrc(activePath);
  const maxPx = Math.min(220, Math.max(72, slotHeight - 16)) * scale;

  return (
    <div
      ref={slotRef}
      className={`sidebar-character-slot ${enoughSpace ? "visible" : "hidden"}`}
      aria-hidden={!enoughSpace}
    >
      {enoughSpace && (
        <img
          src={src}
          alt={character.label}
          title={`${character.label} (${effectiveState})`}
          className={`sidebar-character-img state-${effectiveState}`}
          style={{ maxHeight: `${Math.round(maxPx)}px` }}
          draggable={false}
        />
      )}
    </div>
  );
}
