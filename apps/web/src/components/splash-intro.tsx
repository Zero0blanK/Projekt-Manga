'use client';

import { useEffect, useRef, useState } from 'react';
import { SPLASH_SKIP_ATTR } from '@/lib/splash';

const LATIN = 'PROJEKT MANGA';
const JP = 'プロジェクト・マンガ';
const POOL =
  'アイウエオカキクケコサシスセソタチツテトナニヌネノハヒフヘホマミムメモヤユヨラリルレロワヲン0123456789#%&@$/\\<>[]{}';

const SLOTS = Math.max(LATIN.length, JP.length);
const LATIN_OFFSET = Math.floor((SLOTS - LATIN.length) / 2);
const JP_OFFSET = Math.floor((SLOTS - JP.length) / 2);

const latinAt = (slot: number) => LATIN[slot - LATIN_OFFSET];
const jpAt = (slot: number) => JP[slot - JP_OFFSET];

const centeringShift = (length: number, offset: number) => SLOTS / 2 - (offset + length / 2);
const LATIN_SHIFT = centeringShift(LATIN.length, LATIN_OFFSET);
const JP_SHIFT = centeringShift(JP.length, JP_OFFSET);

type Phase = 'boot' | 'glitch' | 'resolve' | 'hold' | 'out' | 'done';
type Cell = { char: string; locked: boolean; hot: boolean };

const BOOT_MS = 420;
const GLITCH_MS = 1650;
const TAIL_AFTER_READY_MS = 650;
const MAX_HOLD_MS = 6000;
const OUT_MS = 620;

function randChar() {
  return POOL[Math.floor(Math.random() * POOL.length)]!;
}

function buildSchedule() {
  const order = Array.from({ length: SLOTS }, (_, i) => i).sort(
    (a, b) => Math.abs(a - (SLOTS - 1) / 2) - Math.abs(b - (SLOTS - 1) / 2) || Math.random() - 0.5,
  );
  const lockAt: number[] = [];
  order.forEach((slot, rank) => {
    lockAt[slot] = 0.16 + (rank / SLOTS) * 0.7 + (Math.random() - 0.5) * 0.08;
  });
  return lockAt;
}

const latinCells = (): Cell[] =>
  Array.from({ length: SLOTS }, (_, i) => ({
    char: latinAt(i) ?? ' ',
    locked: true,
    hot: false,
  }));

const jpCells = (): Cell[] =>
  Array.from({ length: SLOTS }, (_, i) => ({ char: jpAt(i) ?? ' ', locked: true, hot: false }));

/** Boot splash that glitches from `PROJEKT MANGA` to `プロジェクト・マンガ` and holds until `ready`. */
export function SplashIntro({ ready, onFinish }: { ready: boolean; onFinish?: () => void }) {
  const [phase, setPhase] = useState<Phase>('boot');
  const [cells, setCells] = useState<Cell[]>(latinCells);
  const raf = useRef<number | null>(null);
  const finished = useRef(false);

  // Skip immediately if the blocking <head> script already stamped SPLASH_SKIP_ATTR.
  useEffect(() => {
    if (document.documentElement.hasAttribute(SPLASH_SKIP_ATTR)) {
      finished.current = true;
      setPhase('done');
      onFinish?.();
      return;
    }

    const timers = [
      setTimeout(() => setPhase('glitch'), BOOT_MS),
      setTimeout(() => setPhase('resolve'), BOOT_MS + GLITCH_MS),
      setTimeout(() => setPhase('hold'), BOOT_MS + GLITCH_MS + 260),
    ];
    return () => timers.forEach(clearTimeout);
  }, [onFinish]);

  useEffect(() => {
    if (phase === 'done' || phase === 'out' || finished.current) return;
    const skip = () => {
      if (finished.current) return;
      finished.current = true;
      setPhase('out');
      setTimeout(() => {
        setPhase('done');
        onFinish?.();
      }, OUT_MS);
    };
    window.addEventListener('pointerdown', skip, { once: true });
    window.addEventListener('keydown', skip, { once: true });
    return () => {
      window.removeEventListener('pointerdown', skip);
      window.removeEventListener('keydown', skip);
    };
  }, [phase, onFinish]);

  useEffect(() => {
    if (phase !== 'hold' || finished.current) return;
    const leave = () => {
      if (finished.current) return;
      finished.current = true;
      setPhase('out');
      setTimeout(() => {
        setPhase('done');
        onFinish?.();
      }, OUT_MS);
    };
    const timer = setTimeout(leave, ready ? TAIL_AFTER_READY_MS : MAX_HOLD_MS);
    return () => clearTimeout(timer);
  }, [phase, ready, onFinish]);

  useEffect(() => {
    if (phase === 'boot') {
      setCells(latinCells());
      return;
    }
    if (phase !== 'glitch') {
      setCells(jpCells());
      return;
    }

    const lockAt = buildSchedule();
    const start = performance.now();
    const speed = Array.from({ length: SLOTS }, () => 45 + Math.random() * 85);
    const nextAt = new Array<number>(SLOTS).fill(0);
    const current = Array.from({ length: SLOTS }, (_, i) => latinAt(i) ?? ' ');

    const tick = (now: number) => {
      const elapsed = now - start;
      const p = Math.min(1, elapsed / GLITCH_MS);
      const out: Cell[] = [];

      for (let i = 0; i < SLOTS; i++) {
        const target = jpAt(i);
        const settled = p >= lockAt[i]!;

        // Keep unused slots in the grid until settled so the row width never reflows.
        if (target === undefined || target === ' ') {
          if (settled) {
            out.push({ char: ' ', locked: true, hot: false });
            continue;
          }
          if (elapsed >= nextAt[i]!) {
            current[i] = randChar();
            nextAt[i] = elapsed + speed[i]!;
          }
          out.push({ char: current[i]!, locked: false, hot: true });
          continue;
        }

        if (settled) {
          out.push({ char: target, locked: true, hot: p - lockAt[i]! < 0.06 });
          continue;
        }

        if (elapsed >= nextAt[i]!) {
          current[i] = p < 0.3 && Math.random() < 0.4 ? (latinAt(i) ?? randChar()) : randChar();
          nextAt[i] = elapsed + speed[i]!;
        }
        out.push({ char: current[i]!, locked: false, hot: false });
      }

      setCells(out);
      if (p < 1) raf.current = requestAnimationFrame(tick);
    };

    raf.current = requestAnimationFrame(tick);
    return () => {
      if (raf.current) cancelAnimationFrame(raf.current);
    };
  }, [phase]);

  if (phase === 'done') return null;

  const jpMode = phase !== 'boot' && phase !== 'glitch';

  const renderRow = (variant: 'main' | 'r' | 'b') => (
    <span className={`splash-layer splash-layer-${variant}`} key={variant}>
      {cells.map((cell, i) => (
        <span
          key={`${variant}-${i}`}
          className={`splash-char${cell.locked ? ' is-locked' : ' is-scrambling'}${
            cell.hot ? ' is-hot' : ''
          }`}
          style={{ animationDelay: `${(i % 5) * 37}ms` }}
        >
          {cell.char === ' ' ? ' ' : cell.char}
        </span>
      ))}
    </span>
  );

  return (
    <div
      className={`splash-root${phase === 'out' ? ' splash-out' : ''}`}
      role="presentation"
      aria-hidden="true"
      data-phase={phase}
    >
      <div className="splash-vignette" />
      <div className="splash-grid" />

      <div className={`splash-stage${phase === 'glitch' ? ' is-glitching' : ''}`}>
        <div
          className={`splash-title${jpMode ? ' is-jp' : ' is-latin'}`}
          style={{ ['--splash-shift' as string]: `${jpMode ? JP_SHIFT : LATIN_SHIFT}em` }}
        >
          {renderRow('r')}
          {renderRow('b')}
          {renderRow('main')}
        </div>
        <div className="splash-slice" />
      </div>

      <div className="splash-sub">
        <span>{jpMode ? 'SYSTEM READY' : '// INITIALIZING'}</span>
      </div>

      <div className="splash-scan" />
      <div className="splash-scanlines" />
      <div className="splash-noise" />
    </div>
  );
}

export default SplashIntro;
