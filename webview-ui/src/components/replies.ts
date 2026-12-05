/**
 * Answer cards and failed-tool marks: pure state helpers (the React parts are
 * ReplyCard.tsx, NeedsYouBoard.tsx and the office overlay).
 */
import type {
  ReplyPending,
  ReplyQuestion,
  ReplyQuestionAnswer,
} from '../../../core/src/messages.js';
import type { BoardRow } from './board.js';

// -- Failed tools (agentToolError) --

/** A failed tool call, shown until the agent's next tool or turn end. */
export interface ToolErrorMark {
  toolName: string;
  error?: string;
  /** The failed call's id: its own (late, transcript) start doesn't clear the mark. */
  toolUseId?: string;
}

/** By badgeKey: an agent ("3") or its sub-agent ("3:toolu_x"). */
export type ToolErrors = Record<string, ToolErrorMark>;

/** "⚠ Bash failed" without the icon: the icon is drawn beside it, the words carry it. */
export const toolErrorText = (m: ToolErrorMark): string => `${m.toolName} failed`;

/** Tooltip / screen-reader text, with the error line when there is one. */
export const toolErrorLabel = (m: ToolErrorMark): string =>
  m.error ? `${toolErrorText(m)}: ${m.error}` : toolErrorText(m);

/** A tool started: drop the key's mark, unless it is the failed call's own start
 *  arriving late from the transcript (the same object when nothing changes). */
export function clearToolError(prev: ToolErrors, key: string, startedToolId?: string): ToolErrors {
  const mark = prev[key];
  if (!mark || (startedToolId !== undefined && startedToolId === mark.toolUseId)) return prev;
  const next = { ...prev };
  delete next[key];
  return next;
}

/** Drop an agent's mark and its sub-agents' (turn end, agent closed). */
export function clearToolErrorsOf(prev: ToolErrors, id: number): ToolErrors {
  const keys = Object.keys(prev).filter((k) => k === String(id) || k.startsWith(`${id}:`));
  if (keys.length === 0) return prev;
  const next = { ...prev };
  for (const k of keys) delete next[k];
  return next;
}

// -- Answer cards (replyPending / replyResolved) --

/** Add or replace a card (a resend after a refused answer replaces it). */
export function upsertCard(cards: ReplyPending[], card: ReplyPending): ReplyPending[] {
  const i = cards.findIndex((c) => c.id === card.id);
  if (i < 0) return [...cards, card];
  const next = [...cards];
  next[i] = card;
  return next;
}

/**
 * Which board row each card goes under, by row key: a sub-agent's card under its
 * row, else under its lead's row. Cards whose agent has no row are left out.
 */
export function cardsByRow(
  rows: readonly BoardRow[],
  cards: readonly ReplyPending[],
): Map<string, ReplyPending[]> {
  const out = new Map<string, ReplyPending[]>();
  for (const card of cards) {
    const row =
      (card.parentToolId !== undefined &&
        rows.find(
          (r) =>
            r.child && r.parentAgentId === card.agentId && r.parentToolId === card.parentToolId,
        )) ||
      rows.find((r) => !r.child && r.id === card.agentId);
    if (!row) continue;
    out.set(row.key, [...(out.get(row.key) ?? []), card]);
  }
  return out;
}

/** "1:52 left", "0:05 left"; "time's up" once past. */
export function formatCountdown(expiresAt: number, now: number): string {
  const s = Math.ceil((expiresAt - now) / 1000);
  if (s <= 0) return "time's up";
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')} left`;
}

/** One question's state in a card: picked options (with the owner's edits) and "Other". */
export interface QuestionDraft {
  picked: number[];
  /** Edited text per picked option index; absent = the label as shown. */
  edits: Record<number, string>;
  other: boolean;
  otherText: string;
}

export const emptyDraft = (): QuestionDraft => ({
  picked: [],
  edits: {},
  other: false,
  otherText: '',
});

/** Pick (or, multi-select, toggle) option `index`; -1 is "Other". */
export function pickOption(q: ReplyQuestion, d: QuestionDraft, index: number): QuestionDraft {
  if (!q.multiSelect) {
    return index < 0 ? { ...d, picked: [], other: true } : { ...d, picked: [index], other: false };
  }
  if (index < 0) return { ...d, other: !d.other };
  const picked = d.picked.includes(index)
    ? d.picked.filter((i) => i !== index)
    : [...d.picked, index].sort((a, b) => a - b);
  return { ...d, picked };
}

/**
 * What one question's draft answers with, or null while it isn't answered (nothing
 * picked, or an empty text). Unedited picks go by INDEX, so the server sends the real
 * label even when the shown one was redacted; edited picks and "Other" go as text.
 */
export function draftAnswer(q: ReplyQuestion, d: QuestionDraft): ReplyQuestionAnswer | null {
  const picks: number[] = [];
  const texts: string[] = [];
  for (const i of d.picked) {
    const edited = d.edits[i];
    if (edited === undefined || edited.trim() === q.options[i]?.label) picks.push(i);
    else texts.push(edited.trim());
  }
  if (d.other) texts.push(d.otherText.trim());
  if (picks.length + texts.length === 0 || texts.some((t) => t.length === 0)) return null;
  return { picks, texts };
}

// -- Presence (useReplyPresence) --

/** A visible tab only counts while someone used it this recently: a tab left open
 *  on another screen must not hold prompts away from the terminal. */
export const PRESENCE_IDLE_MS = 120_000;

/** Whether this tab may tell the server someone is there to answer. */
export function shouldBeat(visible: boolean, lastInteraction: number, now: number): boolean {
  return visible && now - lastInteraction <= PRESENCE_IDLE_MS;
}
