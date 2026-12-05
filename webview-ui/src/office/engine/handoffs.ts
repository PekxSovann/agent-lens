/**
 * Handoffs (`agentHandoff`): a document travels from the sender to the receiver. Pure
 * state + geometry; officeState owns the list and advances it, the renderer draws it.
 * With reduced motion the document doesn't travel: it shows at the receiver.
 */

/** Seconds a document travels (or, with reduced motion, rests at the receiver). */
export const HANDOFF_DURATION_SEC = 1.4;
/** Seconds a handoff waits for its receiver to appear (a teammate's character lags). */
export const HANDOFF_WAIT_SEC = 10;
/** How high the document flies above the straight line at mid-trip, in sprite px. */
const HANDOFF_ARC_PX = 10;
/** Held at chest height, in sprite px above the character's feet. */
export const HANDOFF_HOLD_HEIGHT_PX = 14;

/** The receiver: an agent id, or the sub-agent a parent's tool spawned. */
export type HandoffTarget = number | { parentId: number; parentToolId: string };

export interface Handoff {
  fromId: number;
  to: HandoffTarget;
  /** Seconds travelled. */
  t: number;
  /** Seconds waited for the receiver. */
  waited: number;
}

export interface Point {
  x: number;
  y: number;
}

export function newHandoff(fromId: number, to: HandoffTarget): Handoff {
  return { fromId, to, t: 0, waited: 0 };
}

/** Advance one handoff by `dt`; false once it is over (arrived, a party left, or the
 *  receiver never showed up). */
export function stepHandoff(h: Handoff, dt: number, hasFrom: boolean, hasTo: boolean): boolean {
  if (!hasFrom) return false;
  if (!hasTo) {
    h.waited += dt;
    return h.waited <= HANDOFF_WAIT_SEC;
  }
  h.t += dt;
  return h.t <= HANDOFF_DURATION_SEC;
}

/** Where the document is drawn (world px, its bottom centre). */
export function paperPosition(h: Handoff, from: Point, to: Point, reducedMotion: boolean): Point {
  const lift = HANDOFF_HOLD_HEIGHT_PX;
  if (reducedMotion) return { x: to.x, y: to.y - lift };
  const p = Math.min(1, Math.max(0, h.t / HANDOFF_DURATION_SEC));
  // Ease in-out, plus a small arc so it reads as thrown, not slid.
  const e = p < 0.5 ? 2 * p * p : 1 - (-2 * p + 2) ** 2 / 2;
  return {
    x: from.x + (to.x - from.x) * e,
    y: from.y + (to.y - from.y) * e - lift - Math.sin(Math.PI * p) * HANDOFF_ARC_PX,
  };
}
