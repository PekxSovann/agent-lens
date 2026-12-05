import { useEffect, useRef, useState } from 'react';

import { MENU_POP_OUT_MS } from '../constants.js';

/**
 * Keeps something on screen while its closing animation plays: `mounted` is
 * true while it is open and for `MENU_POP_OUT_MS` after it shuts, with `closing` set
 * for that tail. Reopened mid-close, it simply stays (and replays its open).
 * Under reduced motion it goes at once.
 */
export function usePresence(open: boolean): { mounted: boolean; closing: boolean } {
  const [lingering, setLingering] = useState(open);

  useEffect(() => {
    if (open) {
      setLingering(true);
      return;
    }
    if (prefersReducedMotion()) {
      setLingering(false);
      return;
    }
    const timer = setTimeout(() => setLingering(false), MENU_POP_OUT_MS);
    return () => clearTimeout(timer);
  }, [open]);

  return { mounted: open || lingering, closing: !open && lingering };
}

export function prefersReducedMotion(): boolean {
  return typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
    : false;
}

/** prefers-reduced-motion in a ref, kept current by the media query's change event:
 *  for per-frame readers (the canvas), so they don't query it every frame. */
export function useReducedMotionRef(): { readonly current: boolean } {
  const ref = useRef(false);
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const sync = () => {
      ref.current = mq.matches;
    };
    sync();
    mq.addEventListener('change', sync);
    return () => mq.removeEventListener('change', sync);
  }, []);
  return ref;
}

/** The class that plays a menu's open or close (index.css, "Menu juice"). */
export function popClass(closing: boolean): string {
  return closing ? 'menu-pop-out' : 'menu-pop-in';
}
