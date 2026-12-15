'use client';

import { useEffect, useRef, useState } from 'react';
import { SPLASH_SKIP_ATTR } from '@/lib/splash';

type Phase = 'in' | 'hold' | 'out' | 'done';

const IN_MS = 1150;
const TAIL_AFTER_READY_MS = 350;
const MAX_HOLD_MS = 6000;
const OUT_MS = 380;

/** Boot splash: the mascot peeks up over a thin line while the app loads. */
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
    <div className="splash-root" role="presentation" aria-hidden="true" data-phase={phase}>
      <div className="splash-chibi-anchor">
        <div className="splash-chibi-mask">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            className="splash-chibi-img"
            src="/assets/peek-chibi.png"
            alt=""
            width={260}
            height={260}
            decoding="sync"
            fetchPriority="high"
            draggable={false}
          />
        </div>
        {/* The edge she holds on to. */}
        <div className="splash-rail" />
      </div>
    </div>
  );
}

export default SplashIntro;
