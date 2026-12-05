import { useEffect } from 'react';

import { shouldBeat } from '../components/replies.js';
import { transport } from '../transport/index.js';

/** Under the server's 45 s presence window (server/src/replies.ts PRESENCE_MS). */
const PRESENCE_EVERY_MS = 20_000;
/** An interaction after a quiet spell beats at once, at most this often. */
const INTERACTION_BEAT_MS = 5_000;
const INTERACTIONS = ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart', 'focus'];

/**
 * While this tab is visible, recently used, and may control agents, tell the server
 * someone can answer: only then do hooks hold a permission prompt or question for the
 * office. Otherwise prompts go back to the terminal within 45 s.
 */
export function useReplyPresence(controlAllowed: boolean): void {
  useEffect(() => {
    if (!controlAllowed) return;
    let lastInteraction = document.hasFocus() ? Date.now() : -Infinity;
    let lastBeat = -Infinity;
    const beat = () => {
      const now = Date.now();
      if (!shouldBeat(document.visibilityState === 'visible', lastInteraction, now)) return;
      lastBeat = now;
      transport.send({ type: 'replyPresence' });
    };
    const interacted = () => {
      lastInteraction = Date.now();
      if (lastInteraction - lastBeat >= INTERACTION_BEAT_MS) beat();
    };
    beat();
    const t = setInterval(beat, PRESENCE_EVERY_MS);
    for (const e of INTERACTIONS) window.addEventListener(e, interacted, { passive: true });
    document.addEventListener('visibilitychange', beat);
    return () => {
      clearInterval(t);
      for (const e of INTERACTIONS) window.removeEventListener(e, interacted);
      document.removeEventListener('visibilitychange', beat);
    };
  }, [controlAllowed]);
}
