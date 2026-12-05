import { describe, expect, it } from 'vitest';

import type { ReplyPending, ReplyQuestion } from '../../core/src/messages.js';
import { buildBoard } from '../src/components/board.js';
import {
  cardsByRow,
  clearToolError,
  clearToolErrorsOf,
  draftAnswer,
  emptyDraft,
  formatCountdown,
  pickOption,
  PRESENCE_IDLE_MS,
  shouldBeat,
  toolErrorLabel,
  upsertCard,
} from '../src/components/replies.js';

const card = (over: Partial<ReplyPending> = {}): ReplyPending => ({
  type: 'replyPending',
  id: 'c1',
  agentId: 1,
  kind: 'permission',
  tool: 'Bash',
  input: '{}',
  exact: true,
  expiresAt: 0,
  ...over,
});

const live = {
  id: 1,
  label: 'lead',
  seenActivity: true,
  awaitingInput: false,
  permissionBubble: false,
};
const sub = { id: -5, parentAgentId: 1, parentToolId: 'toolu_s', label: 'sub', permission: false };

describe('answer cards on the board', () => {
  it('an agent with a card needs you, and says what for', () => {
    const board = buildBoard([{ ...live, status: 'waiting', reply: 'question' }], [], []);
    expect(board.needsYou[0]).toMatchObject({ id: 1, detail: 'Question for you' });
  });

  it("a sub-agent's card flags its lead and sits under the sub-agent's row", () => {
    const board = buildBoard([live], [{ ...sub, reply: 'permission' }], []);
    expect(board.needsYou.map((r) => r.detail)).toEqual([
      'A sub-agent needs you',
      'Permission: answer here',
    ]);
    const rows = board.needsYou;
    const placed = cardsByRow(rows, [
      card({ id: 'a', parentToolId: 'toolu_s' }),
      card({ id: 'b' }),
      card({ id: 'c', parentToolId: 'gone' }), // no such sub-agent row: under the lead
      card({ id: 'd', agentId: 9 }), // no row at all: left out
    ]);
    expect(placed.get('1')?.map((c) => c.id)).toEqual(['b', 'c']);
    expect(placed.get('1:-5')?.map((c) => c.id)).toEqual(['a']);
  });

  it('a resent card replaces the old one', () => {
    const cards = upsertCard([card()], card({ exact: false }));
    expect(cards).toHaveLength(1);
    expect(cards[0].exact).toBe(false);
  });

  it('counts down to the terminal taking over', () => {
    expect(formatCountdown(125_000, 0)).toBe('2:05 left');
    expect(formatCountdown(1000, 999)).toBe('0:01 left');
    expect(formatCountdown(1000, 1000)).toBe("time's up");
  });
});

describe('question drafts', () => {
  const single: ReplyQuestion = {
    question: 'Which?',
    multiSelect: false,
    options: [{ label: 'A' }, { label: 'B' }],
  };
  const multi: ReplyQuestion = { ...single, multiSelect: true };

  it('single-select: one pick by index, or Other as text', () => {
    let d = pickOption(single, emptyDraft(), 0);
    d = pickOption(single, d, 1);
    expect(draftAnswer(single, d)).toEqual({ picks: [1], texts: [] });
    d = pickOption(single, d, -1);
    expect(draftAnswer(single, d)).toBeNull(); // Other needs text
    expect(draftAnswer(single, { ...d, otherText: ' mine ' })).toEqual({
      picks: [],
      texts: ['mine'],
    });
  });

  it('multi-select: indices in option order; an edit goes as text, an unchanged edit as the index', () => {
    let d = pickOption(multi, emptyDraft(), 1);
    d = pickOption(multi, d, 0);
    d = pickOption(multi, d, -1);
    d = { ...d, otherText: 'C', edits: { 0: ' A ', 1: 'B, but faster' } };
    expect(draftAnswer(multi, d)).toEqual({ picks: [0], texts: ['B, but faster', 'C'] });
    d = pickOption(multi, d, 0);
    expect(draftAnswer(multi, d)).toEqual({ picks: [], texts: ['B, but faster', 'C'] });
    expect(draftAnswer(multi, { ...d, edits: { 1: '  ' } })).toBeNull();
  });
});

describe('presence', () => {
  it('beats only while the tab is visible and was used in the last 2 minutes', () => {
    expect(shouldBeat(true, 0, PRESENCE_IDLE_MS)).toBe(true);
    expect(shouldBeat(true, 0, PRESENCE_IDLE_MS + 1)).toBe(false);
    expect(shouldBeat(false, 0, 1)).toBe(false);
    expect(shouldBeat(true, -Infinity, 0)).toBe(false); // opened, never used
  });
});

describe('failed tool marks', () => {
  const marks = {
    '1': { toolName: 'Bash', error: 'Exit code 1', toolUseId: 'toolu_x' },
    '1:toolu_s': { toolName: 'Read' },
    '2': { toolName: 'Edit' },
  };

  it("the next tool clears it, but not the failed call's own late start", () => {
    expect(clearToolError(marks, '1', 'toolu_x')).toBe(marks);
    expect(clearToolError(marks, '1', 'hook-123')).not.toHaveProperty('1');
    expect(clearToolError(marks, '9', 'x')).toBe(marks);
  });

  it("a turn end clears the agent's and its sub-agents' marks", () => {
    expect(Object.keys(clearToolErrorsOf(marks, 1))).toEqual(['2']);
  });

  it('is told in words, with the error when known', () => {
    expect(toolErrorLabel(marks['1'])).toBe('Bash failed: Exit code 1');
    expect(toolErrorLabel(marks['2'])).toBe('Edit failed');
  });

  it('shows on the board rows', () => {
    const board = buildBoard(
      [{ ...live, toolError: marks['1'] }],
      [{ ...sub, toolError: marks['1:toolu_s'] }],
      [],
    );
    const rows = Object.values(board).flat();
    expect(rows.find((r) => r.id === 1)?.toolError).toEqual(marks['1']);
    expect(rows.find((r) => r.id === -5)?.toolError).toEqual(marks['1:toolu_s']);
  });
});
