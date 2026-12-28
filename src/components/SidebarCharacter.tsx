import { useEffect, useRef, useState } from "react";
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
  scale = 1,
}: SidebarCharacterProps) {
  const slotRef = useRef<HTMLDivElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const posXRef = useRef(0.5); // 0..1 normalized along floor
  const facingRightRef = useRef(true);
  const slotSizeRef = useRef({ width: 0, height: 0 });
  const scaleRef = useRef(scale);
  scaleRef.current = scale;

  const [slotSize, setSlotSize] = useState({ width: 0, height: 0 });
  const [isWalking, setIsWalking] = useState(false);
  const [frameIdx, setFrameIdx] = useState(0);

  const hasCharacter = Boolean(character && isTauriRuntime());

  const applyTransform = () => {
    const img = imgRef.current;
    if (!img) return;
    const { width, height } = slotSizeRef.current;
    const heightPx = Math.round(
      Math.min(104, Math.max(52, height - 10)) * scaleRef.current
    );
    const approxSpriteWidth = heightPx * 0.72;
    const travelRange = Math.max(0, width - approxSpriteWidth - 12);
    const translateX = 6 + posXRef.current * travelRange;
    const flip = facingRightRef.current ? 1 : -1;
    img.style.transform = `translateX(${translateX.toFixed(1)}px) scaleX(${flip})`;
  };

  useEffect(() => {
    const el = slotRef.current;
    if (!el || !hasCharacter) return;
    const rect = el.getBoundingClientRect();
    slotSizeRef.current = { width: rect.width, height: rect.height };
    setSlotSize({ width: rect.width, height: rect.height });
    const ro = new ResizeObserver((entries) => {
      const cr = entries[0]?.contentRect;
      if (cr) {
        slotSizeRef.current = { width: cr.width, height: cr.height };
        setSlotSize({ width: cr.width, height: cr.height });
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [hasCharacter]);

  const walkFrames = character?.states.walk?.length
    ? character.states.walk
    : character?.states.idle ?? [];
  const idleFrames = character?.states.idle?.length
    ? character.states.idle
    : walkFrames;

  // Walk <-> stand patrol along the line above "All tabs"
  useEffect(() => {
    if (!hasCharacter || walkFrames.length === 0) return;

    let cancelled = false;
    let timer = 0;
    let raf = 0;
    let currentX = posXRef.current;

    const scheduleNext = () => {
      if (cancelled) return;
      const shouldWalk = Math.random() < 0.65;
      if (!shouldWalk) {
        setIsWalking(false);
        const pauseMs = 1600 + Math.random() * 2400;
        timer = window.setTimeout(scheduleNext, pauseMs);
        return;
      }

      // Pick a new horizontal target between 10% and 90% of the sidebar width
      let targetX = 0.1 + Math.random() * 0.8;
      if (Math.abs(targetX - currentX) < 0.18) {
        targetX = currentX > 0.5 ? 0.14 : 0.86;
      }
      facingRightRef.current = targetX > currentX;
      applyTransform();
      setIsWalking(true);

      const startX = currentX;
      const dist = Math.abs(targetX - startX);
      const durationMs = Math.max(1200, dist * 5200);
      const startTime = performance.now();

      const step = (now: number) => {
        if (cancelled) return;
        if (document.hidden) {
          currentX = targetX;
          posXRef.current = targetX;
          applyTransform();
          setIsWalking(false);
          timer = window.setTimeout(scheduleNext, 1200);
          return;
        }
        const t = Math.min(1, (now - startTime) / durationMs);
        currentX = startX + (targetX - startX) * t;
        posXRef.current = currentX;
        applyTransform();
        if (t < 1) {
          raf = window.requestAnimationFrame(step);
        } else {
          setIsWalking(false);
          timer = window.setTimeout(scheduleNext, 1400 + Math.random() * 2000);
        }
      };
      raf = window.requestAnimationFrame(step);
    };

    timer = window.setTimeout(scheduleNext, 900);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      window.cancelAnimationFrame(raf);
    };
  }, [hasCharacter, walkFrames.length]);

  const activeFrames = isWalking ? walkFrames : idleFrames;

  useEffect(() => {
    setFrameIdx(0);
    if (!isWalking || activeFrames.length <= 1) return;
    const interval = window.setInterval(
      () => setFrameIdx((i) => (i + 1) % activeFrames.length),
      Math.max(180, character?.frameMs ?? 280)
    );
    return () => window.clearInterval(interval);
  }, [isWalking, activeFrames.length, character?.frameMs]);

  const enoughSpace = slotSize.height >= 64;

  useEffect(() => {
    if (enoughSpace) {
      applyTransform();
    }
  }, [enoughSpace, slotSize.width, slotSize.height, scale]);

  if (!character || !isTauriRuntime() || activeFrames.length === 0) {
    return null;
  }

  const activePath = activeFrames[frameIdx % activeFrames.length];
  const src = convertFileSrc(activePath);

  // Crisp half-size height (well below native 240px so no resolution crunch)
  const heightPx = Math.round(
    Math.min(104, Math.max(52, slotSize.height - 10)) * scale
  );
  const approxSpriteWidth = heightPx * 0.72;
  const travelRange = Math.max(0, slotSize.width - approxSpriteWidth - 12);
  const initialTranslateX = 6 + posXRef.current * travelRange;
  const initialFlip = facingRightRef.current ? 1 : -1;

  return (
    <div
      ref={slotRef}
      className={`sidebar-character-slot ${enoughSpace ? "visible" : "hidden"}`}
      aria-hidden={!enoughSpace}
    >
      {enoughSpace && (
        <img
          ref={imgRef}
          src={src}
          alt={character.label}
          title={character.label}
          className="sidebar-character-img"
          style={{
            height: `${heightPx}px`,
            left: 0,
            transform: `translateX(${initialTranslateX.toFixed(1)}px) scaleX(${initialFlip})`,
            willChange: "transform",
          }}
          draggable={false}
        />
      )}
    </div>
  );
}
