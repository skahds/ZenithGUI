import { useEffect, useRef } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import type { ThemeSettings } from "../themes";
import { isTauriRuntime } from "../platform";

interface ChatBackdropProps {
  settings: ThemeSettings;
  containerRef: React.RefObject<HTMLElement | null>;
}

const VIDEO_EXTS = new Set(["webm", "mp4"]);

function isVideoPath(path: string): boolean {
  const dot = path.lastIndexOf(".");
  if (dot < 0) return false;
  return VIDEO_EXTS.has(path.slice(dot + 1).toLowerCase());
}

export function ChatBackdrop({ settings, containerRef }: ChatBackdropProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const cursorRef = useRef<{ x: number; y: number; active: boolean }>({
    x: 0.5,
    y: 0.5,
    active: false,
  });

  useEffect(() => {
    const el = containerRef.current;
    if (!el || settings.cursorEffect === "none") return;

    const onMove = (e: PointerEvent) => {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const x = (e.clientX - rect.left) / rect.width;
      const y = (e.clientY - rect.top) / rect.height;
      cursorRef.current = { x, y, active: true };
      if (settings.cursorEffect === "spotlight") {
        el.style.setProperty("--cursor-x", `${(x * 100).toFixed(2)}%`);
        el.style.setProperty("--cursor-y", `${(y * 100).toFixed(2)}%`);
      }
    };

    const onLeave = () => {
      cursorRef.current.active = false;
    };

    el.addEventListener("pointermove", onMove, { passive: true });
    el.addEventListener("pointerleave", onLeave, { passive: true });
    return () => {
      el.removeEventListener("pointermove", onMove);
      el.removeEventListener("pointerleave", onLeave);
    };
  }, [containerRef, settings.cursorEffect]);

  useEffect(() => {
    const effect = settings.cursorEffect;
    if (effect !== "bokeh" && effect !== "grid") return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (reducedMotion) return;

    let raf = 0;
    let width = 0;
    let height = 0;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);

    const resize = () => {
      const parent = canvas.parentElement;
      if (!parent) return;
      width = parent.clientWidth;
      height = parent.clientHeight;
      canvas.width = Math.max(1, Math.floor(width * dpr));
      canvas.height = Math.max(1, Math.floor(height * dpr));
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };

    resize();
    const ro = new ResizeObserver(resize);
    if (canvas.parentElement) ro.observe(canvas.parentElement);

    const parseAccentRgb = () => {
      const accent = getComputedStyle(document.documentElement)
        .getPropertyValue("--accent")
        .trim();
      const hex = accent.replace("#", "");
      if (hex.length === 6) {
        const r = Number.parseInt(hex.slice(0, 2), 16);
        const g = Number.parseInt(hex.slice(2, 4), 16);
        const b = Number.parseInt(hex.slice(4, 6), 16);
        if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) {
          return `${r}, ${g}, ${b}`;
        }
      }
      return "255, 216, 102";
    };

    let accentRgb = parseAccentRgb();
    const mo = new MutationObserver(() => {
      accentRgb = parseAccentRgb();
    });
    mo.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["style", "class"],
    });

    const orbs = Array.from({ length: 16 }, (_, i) => ({
      x: ((i * 73) % 100) / 100,
      y: ((i * 41 + 19) % 100) / 100,
      r: 22 + (i % 5) * 18,
      vx: ((i % 2 === 0 ? 1 : -1) * (0.00018 + (i % 3) * 0.00008)),
      vy: ((i % 3 === 0 ? 1 : -1) * (0.00014 + (i % 4) * 0.00006)),
      alpha: 0.04 + (i % 4) * 0.018,
    }));

    let disposed = false;

    const schedule = () => {
      if (disposed || document.hidden || raf !== 0) return;
      raf = window.requestAnimationFrame(draw);
    };

    const stop = () => {
      if (raf !== 0) {
        window.cancelAnimationFrame(raf);
        raf = 0;
      }
    };

    const draw = () => {
      raf = 0;
      if (disposed || document.hidden) return;
      ctx.clearRect(0, 0, width, height);
      const cur = cursorRef.current;
      const cx = cur.x * width;
      const cy = cur.y * height;

      if (effect === "bokeh") {
        for (const orb of orbs) {
          orb.x += orb.vx;
          orb.y += orb.vy;
          if (orb.x < -0.1) orb.x = 1.1;
          if (orb.x > 1.1) orb.x = -0.1;
          if (orb.y < -0.1) orb.y = 1.1;
          if (orb.y > 1.1) orb.y = -0.1;

          let ox = orb.x * width;
          let oy = orb.y * height;
          if (cur.active) {
            const dx = ox - cx;
            const dy = oy - cy;
            const dist = Math.hypot(dx, dy);
            if (dist < 220 && dist > 1) {
              const push = ((220 - dist) / 220) * 26;
              ox += (dx / dist) * push;
              oy += (dy / dist) * push;
            }
          }
          const grad = ctx.createRadialGradient(ox, oy, 0, ox, oy, orb.r);
          grad.addColorStop(0, `rgba(${accentRgb}, ${orb.alpha})`);
          grad.addColorStop(1, `rgba(${accentRgb}, 0)`);
          ctx.fillStyle = grad;
          ctx.beginPath();
          ctx.arc(ox, oy, orb.r, 0, Math.PI * 2);
          ctx.fill();
        }
      } else if (effect === "grid") {
        const spacing = 28;
        for (let x = spacing / 2; x < width; x += spacing) {
          for (let y = spacing / 2; y < height; y += spacing) {
            let alpha = 0.08;
            let radius = 1;
            if (cur.active) {
              const dist = Math.hypot(x - cx, y - cy);
              if (dist < 170) {
                const factor = 1 - dist / 170;
                alpha += factor * 0.42;
                radius += factor * 1.4;
              }
            }
            ctx.fillStyle = `rgba(${accentRgb}, ${alpha.toFixed(3)})`;
            ctx.beginPath();
            ctx.arc(x, y, radius, 0, Math.PI * 2);
            ctx.fill();
          }
        }
      }

      schedule();
    };

    const onVisibilityChange = () => {
      if (document.hidden) {
        stop();
      } else {
        accentRgb = parseAccentRgb();
        schedule();
      }
    };

    document.addEventListener("visibilitychange", onVisibilityChange);
    schedule();
    return () => {
      disposed = true;
      stop();
      document.removeEventListener("visibilitychange", onVisibilityChange);
      mo.disconnect();
      ro.disconnect();
    };
  }, [settings.cursorEffect]);

  const bgPath = settings.backgroundPath;
  const hasBg = Boolean(bgPath && isTauriRuntime());
  const bgSrc = hasBg && bgPath ? convertFileSrc(bgPath) : null;
  const isVideo = Boolean(bgPath && isVideoPath(bgPath));

  if (!bgSrc && settings.cursorEffect === "none") {
    return null;
  }

  return (
    <div className="chat-backdrop" aria-hidden="true">
      {bgSrc && isVideo && (
        <video
          className="chat-backdrop-media"
          src={bgSrc}
          autoPlay
          loop
          muted
          playsInline
          style={{
            opacity: settings.backgroundOpacity,
            filter: settings.backgroundBlur > 0 ? `blur(${settings.backgroundBlur}px)` : undefined,
            objectFit: settings.backgroundFit === "contain" ? "contain" : "cover",
          }}
        />
      )}
      {bgSrc && !isVideo && (
        <div
          className={`chat-backdrop-image fit-${settings.backgroundFit}`}
          style={{
            backgroundImage: `url("${bgSrc}")`,
            opacity: settings.backgroundOpacity,
            filter: settings.backgroundBlur > 0 ? `blur(${settings.backgroundBlur}px)` : undefined,
          }}
        />
      )}
      {bgSrc && settings.backgroundDim > 0 && (
        <div
          className="chat-backdrop-dim"
          style={{ opacity: settings.backgroundDim }}
        />
      )}
      {settings.cursorEffect === "spotlight" && (
        <div className="chat-backdrop-spotlight" />
      )}
      {(settings.cursorEffect === "bokeh" || settings.cursorEffect === "grid") && (
        <canvas ref={canvasRef} className="chat-backdrop-canvas" />
      )}
    </div>
  );
}
