'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

const CHROME_IDLE_MS = 2200;
export const STRIP_CHROME_LINGER_MS = 3000;
export const STRIP_TOP_EDGE_PX = 96;
export const STRIP_BOTTOM_EDGE_PX = 80;

/** Manages auto-hiding reader chrome visibility across idle timers, scroll direction, and pointer/focus engagement. */
export function useReaderChrome({
  immersive,
  longStrip,
  hideChromeOnScroll,
}: {
  immersive: boolean;
  longStrip: boolean;
  hideChromeOnScroll: boolean;
}) {
  const [chromeShown, setChromeShown] = useState(true);
  // Prevents scroll-triggered mousemove/touchstart from immediately revealing chrome after hiding on scroll down.
  const scrolledAway = useRef(false);
  const chromeHovered = useRef(false);
  // Narrower than hover so a pointer merely parked over empty bar space doesn't block the idle timer.
  const chromeEngaged = useRef(false);
  const overControl = (target: EventTarget | null) =>
    target instanceof Element && !!target.closest('button, a, input, select, [role="slider"]');

  const chromeInteraction = {
    onPointerEnter: () => {
      chromeHovered.current = true;
    },
    onPointerMove: (event: React.PointerEvent<HTMLDivElement>) => {
      chromeHovered.current = true;
      chromeEngaged.current = overControl(event.target);
    },
    onPointerLeave: () => {
      chromeHovered.current = false;
      chromeEngaged.current = false;
    },
    onPointerDown: () => {
      chromeEngaged.current = true;
    },
    onFocusCapture: () => {
      chromeEngaged.current = true;
    },
    onBlurCapture: (event: React.FocusEvent<HTMLDivElement>) => {
      if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
        chromeEngaged.current = false;
      }
    },
  };

  // Release drag engagement even if pointerup happens outside the chrome bar.
  useEffect(() => {
    const release = () => {
      chromeEngaged.current = false;
    };
    window.addEventListener('pointerup', release);
    window.addEventListener('pointercancel', release);
    return () => {
      window.removeEventListener('pointerup', release);
      window.removeEventListener('pointercancel', release);
    };
  }, []);

  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const immersiveRef = useRef(immersive);
  immersiveRef.current = immersive;
  const longStripRef = useRef(longStrip);
  longStripRef.current = longStrip;

  const revealChrome = useCallback(() => {
    setChromeShown(true);
    if (hideTimer.current) clearTimeout(hideTimer.current);
    if (!immersiveRef.current) return;
    hideTimer.current = setTimeout(
      () => {
        hideTimer.current = null;
        if (chromeEngaged.current) return;
        setChromeShown(false);
      },
      longStripRef.current ? STRIP_CHROME_LINGER_MS : CHROME_IDLE_MS,
    );
  }, []);

  const holdChrome = useCallback(() => {
    if (hideTimer.current) clearTimeout(hideTimer.current);
    hideTimer.current = null;
    setChromeShown(true);
  }, []);

  const hideChrome = useCallback(() => {
    if (hideTimer.current) clearTimeout(hideTimer.current);
    setChromeShown(false);
  }, []);

  useEffect(() => () => void (hideTimer.current && clearTimeout(hideTimer.current)), []);

  const onScrollDirection = useCallback(
    (direction: 'up' | 'down') => {
      if (!hideChromeOnScroll) return;
      if (direction === 'up') {
        scrolledAway.current = false;
        return;
      }
      // Don't dismiss while hovering/engaging controls (e.g. zoom reflows the strip under the pointer).
      if (chromeHovered.current || chromeEngaged.current) return;
      scrolledAway.current = true;
      hideChrome();
    },
    [hideChromeOnScroll, hideChrome],
  );

  useEffect(() => {
    if (!immersive) {
      setChromeShown(true);
      return;
    }
    const reveal = () => {
      if (scrolledAway.current) return;
      revealChrome();
    };
    revealChrome();
    if (!longStrip) {
      window.addEventListener('keydown', reveal);
      return () => window.removeEventListener('keydown', reveal);
    }

    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Tab') revealChrome();
    };
    let atEdge = false;
    const onPointer = (event: PointerEvent) => {
      if (event.pointerType === 'touch') return;
      const nearEdge =
        event.clientY <= STRIP_TOP_EDGE_PX ||
        event.clientY >= window.innerHeight - STRIP_BOTTOM_EDGE_PX;
      if (nearEdge || chromeHovered.current) {
        atEdge = true;
        scrolledAway.current = false;
        holdChrome();
      } else if (atEdge) {
        atEdge = false;
        revealChrome();
      }
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('pointermove', onPointer);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('pointermove', onPointer);
    };
  }, [immersive, longStrip, revealChrome, holdChrome]);

  const toggle = useCallback(() => setChromeShown((value) => !value), []);

  return {
    shown: chromeShown,
    interaction: chromeInteraction,
    onScrollDirection,
    toggle,
  };
}
