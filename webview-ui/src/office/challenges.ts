/**
 * Review stamps and round counters, as the office and the board show them. Verdicts
 * (`reviewVerdict`) are kept by badgeKey; a sub-agent's verdict whose character has
 * already left shows on its parent (the lead that asked for the review).
 */

import type { Debate, ReviewVerdict, Verdict } from '../../../core/src/messages.js';

/** How long a stamp shows over a character (the board keeps the last verdict). */
export const STAMP_VISIBLE_MS = 15_000;
/** More review rounds than this is a warning: the agents are going in circles. */
export const ROUND_WARN_ABOVE = 2;

export interface ReviewStamp {
  verdict: Verdict;
  evidence?: string;
  reviewer?: string;
  /** When it arrived (ms epoch). */
  at: number;
  /** Shown over the character until then (0: its agent took another turn). */
  until: number;
  /** A reviewer's verdict on itself: its next turn takes the stamp off. */
  own?: boolean;
}

/** A `reviewVerdict` as a stamp: shown 15 s from when the server gave it (so a
 *  reconnect's replay doesn't show an old one again); `agentName` is the receiving
 *  character's, telling a reviewer's verdict on itself from one placed on its lead. */
export function stampOf(msg: ReviewVerdict, agentName: string | undefined): ReviewStamp {
  return {
    verdict: msg.verdict,
    evidence: msg.evidence,
    reviewer: msg.reviewer,
    at: msg.at,
    until: msg.at + STAMP_VISIBLE_MS,
    own: msg.parentToolId === undefined && !!agentName && msg.reviewer === agentName,
  };
}

/** Stamps without agent `id`'s own and its sub-agents' (it left the office). */
export function dropStampsOf(
  stamps: Record<string, ReviewStamp>,
  id: number,
): Record<string, ReviewStamp> {
  const keys = Object.keys(stamps).filter((k) => k === String(id) || k.startsWith(`${id}:`));
  if (keys.length === 0) return stamps;
  const next = { ...stamps };
  for (const k of keys) delete next[k];
  return next;
}

/** The stamp for character `key` (badgeKey): its own, else (an agent's key) the newest
 *  of its sub-agents' whose characters are gone (`liveKeys` holds the live ones). */
export function stampFor(
  key: string,
  stamps: Readonly<Record<string, ReviewStamp>>,
  liveKeys: ReadonlySet<string>,
): ReviewStamp | undefined {
  let best = stamps[key];
  if (key.includes(':')) return best;
  for (const [k, s] of Object.entries(stamps)) {
    if (!k.startsWith(`${key}:`) || liveKeys.has(k)) continue;
    if (!best || s.at > best.at) best = s;
  }
  return best;
}

/** Icon + word, never colour alone. */
export const stampText = (s: Pick<ReviewStamp, 'verdict'>): string =>
  s.verdict === 'pass' ? '✓ PASS' : '✗ FAIL';

/** The whole verdict in words, for the tooltip and screen readers. */
export function stampLabel(s: Pick<ReviewStamp, 'verdict' | 'evidence' | 'reviewer'>): string {
  const who = s.reviewer ? ` from ${s.reviewer}` : '';
  const why = s.evidence ? `: ${s.evidence}` : '';
  return `Review ${s.verdict === 'pass' ? 'passed' : 'failed'}${who}${why}`;
}

export interface RoundCount {
  reviewer: string;
  count: number;
}

export const roundWarns = (r: RoundCount): boolean => r.count > ROUND_WARN_ABOVE;

export function roundText(r: RoundCount): string {
  return `Review round ${r.count}${roundWarns(r) ? ` (over ${ROUND_WARN_ABOVE} rounds)` : ''}`;
}

/** Lead `id`'s round counts, highest first. */
export function roundsFor(
  id: number,
  rounds: Readonly<Record<number, Record<string, number>>>,
): RoundCount[] {
  return Object.entries(rounds[id] ?? {})
    .map(([reviewer, count]) => ({ reviewer, count }))
    .sort((a, b) => b.count - a.count);
}

/** The characters that walk to the Debate room: each running debate's participants (not
 *  one waiting on the owner's feedback: that debate is over). A sub-agent has no seat,
 *  so its lead walks for it and the sub-agent follows its lead. */
export function debaterIds(debates: Debate[]): Set<number> {
  const ids = new Set<number>();
  for (const d of debates) if (!d.awaitingFeedback) for (const p of d.participants) ids.add(p.id);
  return ids;
}
