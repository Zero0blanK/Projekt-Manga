'use client';

import { useEffect, useRef, useState } from 'react';
import { SPLASH_SKIP_ATTR } from '@/lib/splash';

type Phase = 'in' | 'hold' | 'out' | 'done';

const IN_MS = 1200;
const TAIL_AFTER_READY_MS = 320;
const MAX_HOLD_MS = 6000;
const OUT_MS = 420;

/**
 * Boot splash: an opening manga panel draws around Aya as she peeks over the sill,
 * paired with the Projekt Manga wordmark and a subtle ink progress filament.
 */
export function SplashIntro({ ready, onFinish }: { ready: boolean; onFinish?: () => void }) {
  const [phase, setPhase] = useState<Phase>('in');
  const finished = useRef(false);
  const exitTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const leave = useRef(() => {});
  leave.current = () => {
    if (finished.current) return;
    finished.current = true;
    setPhase('out');
    exitTimer.current = setTimeout(() => {
      setPhase('done');
      onFinish?.();
    }, OUT_MS);
  };

  useEffect(() => {
    if (document.documentElement.hasAttribute(SPLASH_SKIP_ATTR)) {
      finished.current = true;
      setPhase('done');
      onFinish?.();
      return;
    }
    const timer = setTimeout(() => !finished.current && setPhase('hold'), IN_MS);
    const skip = () => leave.current();
    window.addEventListener('pointerdown', skip, { once: true });
    window.addEventListener('keydown', skip, { once: true });
    return () => {
      clearTimeout(timer);
      if (exitTimer.current) clearTimeout(exitTimer.current);
      window.removeEventListener('pointerdown', skip);
      window.removeEventListener('keydown', skip);
    };
  }, [onFinish]);

  useEffect(() => {
    if (phase !== 'hold' || finished.current) return;
    const timer = setTimeout(() => leave.current(), ready ? TAIL_AFTER_READY_MS : MAX_HOLD_MS);
    return () => clearTimeout(timer);
  }, [phase, ready]);

  if (phase === 'done') return null;

  return (
    <div
      className="splash-root"
      role="presentation"
      aria-hidden="true"
      data-phase={phase}
      data-ready={ready ? 'true' : 'false'}
    >
      {/* Subtle radial manga screentone + ambient glow behind the opening panel. */}
      <div className="splash-backdrop" />
      <div className="splash-screentone" />

      <div className="splash-stage">
        {/* Print-sheet corner registration ticks framing the centered composition. */}
        <span className="splash-crop splash-crop-tl" />
        <span className="splash-crop splash-crop-tr" />
        <span className="splash-crop splash-crop-bl" />
        <span className="splash-crop splash-crop-br" />

        <div className="splash-hero">
          {/* Signature angled-top manga panel behind Aya; level bottom sill matches her hands. */}
          <svg
            className="splash-panel-svg"
            viewBox="0 0 328 204"
            fill="none"
            xmlns="http://www.w3.org/2000/svg"
          >
            <defs>
              <radialGradient id="splash-panel-aura" cx="50%" cy="62%" r="58%">
                <stop offset="0%" stopColor="var(--splash-accent)" stopOpacity="0.26" />
                <stop offset="60%" stopColor="var(--splash-accent)" stopOpacity="0.06" />
                <stop offset="100%" stopColor="var(--splash-accent)" stopOpacity="0" />
              </radialGradient>
              <linearGradient id="splash-panel-sheen" x1="0%" y1="0%" x2="100%" y2="100%">
                <stop offset="0%" stopColor="var(--splash-accent)" stopOpacity="0.12" />
                <stop offset="48%" stopColor="var(--splash-accent)" stopOpacity="0" />
                <stop offset="100%" stopColor="var(--splash-accent)" stopOpacity="0.05" />
              </linearGradient>
              <clipPath id="splash-panel-clip">
                <polygon points="22,36 306,20 306,202 22,202" />
              </clipPath>
            </defs>

            {/* Offset print-plate ghost frame tucked cleanly above the sill for editorial depth. */}
            <polyline
              className="splash-panel-shadow"
              points="28,31 312,15 312,201"
              stroke="var(--splash-accent)"
              strokeOpacity="0.24"
              strokeWidth="1.25"
            />

            {/* Interior panel surface + rim-light aura separating Aya's navy hair. */}
            <g className="splash-panel-interior" clipPath="url(#splash-panel-clip)">
              <rect x="20" y="18" width="288" height="186" fill="var(--splash-panel-fill)" />
              <rect x="20" y="18" width="288" height="186" fill="url(#splash-panel-sheen)" />
              <ellipse cx="164" cy="128" rx="136" ry="96" fill="url(#splash-panel-aura)" />
              {/* Faint manga speed-accent diagonals in the upper-left corner of the panel. */}
              <path
                d="M22 68 L74 33 M22 86 L98 31 M22 102 L58 76"
                stroke="var(--splash-accent)"
                strokeOpacity="0.16"
                strokeWidth="1"
              />
            </g>

            {/* Main cyan manga panel border — bottom edge fuses seamlessly into the sill rail. */}
            <polygon
              className="splash-panel-border"
              points="22,36 306,20 306,202.5 22,202.5"
              stroke="var(--splash-accent)"
              strokeWidth="3"
              strokeLinejoin="miter"
              pathLength={1}
            />
          </svg>

          {/* Two crisp 4-point manga sparkles tucked beside the upper-right corner. */}
          <svg
            className="splash-sparkles"
            viewBox="0 0 48 48"
            fill="none"
            xmlns="http://www.w3.org/2000/svg"
          >
            <path
              className="splash-sparkle splash-sparkle-lg"
              d="M28 4 C28.8 13.5 32.5 17.2 42 18 C32.5 18.8 28.8 22.5 28 32 C27.2 22.5 23.5 18.8 14 18 C23.5 17.2 27.2 13.5 28 4 Z"
              fill="var(--splash-accent)"
            />
            <path
              className="splash-sparkle splash-sparkle-sm"
              d="M11 28 C11.5 33 13.2 34.7 18 35.2 C13.2 35.7 11.5 37.4 11 42.4 C10.5 37.4 8.8 35.7 4 35.2 C8.8 34.7 10.5 33 11 28 Z"
              fill="var(--splash-ink)"
              fillOpacity="0.82"
            />
          </svg>

          {/* Aya peeks up over the horizontal bottom sill and hooks her fingers over it. */}
          <div className="splash-chibi-mask">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              className="splash-chibi-img"
              src="/assets/peek-chibi.webp"
              alt=""
              width={256}
              height={256}
              decoding="async"
              fetchPriority="high"
              draggable={false}
            />
          </div>

          {/* Extended horizontal sill line grounding the panel and catching Aya's hands. */}
          <div className="splash-rail" />
        </div>

        {/* Brand wordmark echoing ProjektManga's banner geometry. */}
        <div className="splash-brand">
          <div className="splash-kicker">
            <span className="splash-kicker-rule splash-kicker-rule-left" />
            <span className="splash-kicker-text">PROJEKT</span>
            <span className="splash-kicker-rule splash-kicker-rule-right" />
          </div>
          <div className="splash-wordmark-clip">
            <div className="splash-wordmark">MANGA</div>
          </div>
        </div>

        {/* Subtle ink loading filament + delayed skip cue on slower boots. */}
        <div className="splash-footer">
          <div className="splash-progress">
            <div className="splash-progress-fill" />
          </div>
          <p className="splash-skip-hint">Click or press any key to skip</p>
        </div>
      </div>
    </div>
  );
}

export default SplashIntro;
