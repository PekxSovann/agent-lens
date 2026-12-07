import { describe, expect, it } from 'vitest';

import type { EndedAgent } from '../../core/src/messages.js';
import {
  applyAgentTokens,
  type BoardBucket,
  boardBucket,
  type BoardLiveAgent,
  type BoardRow,
  boardTokenTotals,
  buildBoard,
  dropAgentTokens,
  formatSince,
  formatTokens,
  freshActivity,
  helperRecaps,
  pushNote,
  quietText,
  type SinceEntry,
  subTokensOf,
  tokensLabel,
  trackSince,
} from '../src/components/board.js';

const base = {
  ended: false,
  permission: false,
  childPermission: false,
  awaitingInput: false,
  working: false,
};

describe('boardBucket', () => {
  it('a permission prompt needs you, even while a tool runs', () => {
    expect(boardBucket({ ...base, permission: true, working: true })).toBe('needsYou');
  });
  it("a sub-agent's permission prompt flags its parent", () => {
    expect(boardBucket({ ...base, childPermission: true, working: true })).toBe('needsYou');
  });
  it('waiting for the reply needs you', () => {
    expect(boardBucket({ ...base, awaitingInput: true })).toBe('needsYou');
  });
  it('a running tool is working', () => {
    expect(boardBucket({ ...base, working: true })).toBe('working');
  });
  it('a finished turn is done', () => {
    expect(boardBucket(base)).toBe('done');
  });
  it('ended wins over everything', () => {
    expect(boardBucket({ ...base, ended: true, permission: true })).toBe('ended');
  });
});

const live = (id: number, over: Partial<BoardLiveAgent> = {}): BoardLiveAgent => ({
  id,
  label: `Agent ${id}`,
  seenActivity: true,
  awaitingInput: false,
  permissionBubble: false,
  status: 'waiting',
  ...over,
});

describe('buildBoard', () => {
  const ended: EndedAgent[] = [
    { id: 9, agentName: 'tester', role: 'tester', teamName: 'QA', reason: 'closed', endedAt: 5 },
    { id: 4, reason: 'session-end', endedAt: 7 },
  ];
  const board = buildBoard(
    [
      live(1, {
        tools: [{ toolId: 't', status: 'Running: npm test', done: false, permissionWait: true }],
      }),
      live(2, { awaitingInput: true }),
      live(3, { tools: [{ toolId: 'u', status: 'Reading a.ts', done: false }], status: undefined }),
      live(4), // a launched agent whose session ended: its character stays
      live(5),
      live(6, { tools: [{ toolId: 'v', status: 'Task: scan', done: false }], status: undefined }),
    ],
    [
      { id: -1, parentAgentId: 6, parentToolId: 'v', label: 'scan', permission: true },
      {
        id: -2,
        parentAgentId: 3,
        parentToolId: 'u',
        label: 'look',
        permission: false,
        activeStatus: 'Globbing',
      },
    ],
    ended,
  );
  const ids = (rows: { id: number }[]) => rows.map((r) => r.id);

  it('groups agents and puts sub-agents under their parent', () => {
    expect(ids(board.needsYou)).toEqual([1, 2, 6, -1]);
    expect(ids(board.working)).toEqual([3, -2]);
    expect(ids(board.done)).toEqual([5]);
    expect(ids(board.ended)).toEqual([4, 9]);
  });

  it('says what each one waits for', () => {
    const detail = (id: number) =>
      [...board.needsYou, ...board.working, ...board.done, ...board.ended].find((r) => r.id === id)
        ?.detail;
    expect(detail(1)).toBe('Permission: Bash');
    expect(detail(2)).toBe('Waiting for your reply');
    expect(detail(6)).toBe('A sub-agent needs permission');
    expect(detail(-1)).toBe('Permission needed');
    expect(detail(3)).toBe('Reading a.ts');
    expect(detail(5)).toBe('Turn finished');
    expect(detail(4)).toBe('Session ended');
  });

  it('an ended agent that is gone keeps its name and badge, and cannot be selected', () => {
    const row = board.ended.find((r) => r.id === 9)!;
    expect(row).toMatchObject({ label: 'tester', badge: 'TEST · QA', selectable: false });
    expect(board.ended.find((r) => r.id === 4)?.selectable).toBe(true);
  });
});

describe('buildBoard after a reconnect', () => {
  it("a waiting spawn tool flags its sub-agent, and the parent says it's the sub-agent", () => {
    const board = buildBoard(
      [
        live(1, {
          tools: [{ toolId: 'spawn', status: 'Subtask: plan', done: false, permissionWait: true }],
        }),
      ],
      [{ id: -1, parentAgentId: 1, parentToolId: 'spawn', label: 'plan', permission: false }],
      [],
    );
    expect(board.needsYou.map((r) => [r.id, r.detail])).toEqual([
      [1, 'A sub-agent needs permission'],
      [-1, 'Permission needed'],
    ]);
  });
});

describe('permission from bubble state only', () => {
  it('an idle agent whose own bubble shows (no tracked tool) needs you', () => {
    const board = buildBoard([live(1, { permissionBubble: true })], [], []);
    expect(board.needsYou.map((r) => [r.id, r.detail])).toEqual([[1, 'Permission: a tool']]);
  });
  it("a watched sub-agent's prompt moves its idle lead from Done to Needs you", () => {
    const sub = { id: -1, parentAgentId: 1, parentToolId: 'bg', label: 'scan' };
    expect(buildBoard([live(1)], [{ ...sub, permission: false }], []).done).toHaveLength(2);
    const board = buildBoard([live(1)], [{ ...sub, permission: true }], []);
    expect(board.needsYou.map((r) => [r.id, r.detail])).toEqual([
      [1, 'A sub-agent needs permission'],
      [-1, 'Permission needed'],
    ]);
  });
});

describe('a prompt marks every running tool waiting', () => {
  it("the agent's own tool is named, not a running sub-agent", () => {
    const board = buildBoard(
      [
        live(1, {
          status: undefined,
          tools: [
            { toolId: 'spawn', status: 'Subtask: scan', done: false, permissionWait: true },
            { toolId: 'b', status: 'Running: rm -rf build', done: false, permissionWait: true },
          ],
        }),
      ],
      [{ id: -1, parentAgentId: 1, parentToolId: 'spawn', label: 'scan', permission: false }],
      [],
    );
    expect(board.needsYou.map((r) => [r.id, r.detail])).toEqual([
      [1, 'Permission: Bash'],
      [-1, 'Idle'],
    ]);
  });
});

describe('since', () => {
  const row = (key: string, bucket: BoardBucket, endedAt?: number): BoardRow => ({
    key,
    id: 1,
    bucket,
    child: false,
    selectable: true,
    label: '',
    detail: '',
    endedAt,
  });
  const sections = (...rows: BoardRow[]) => {
    const out: Record<BoardBucket, BoardRow[]> = { needsYou: [], working: [], done: [], ended: [] };
    for (const r of rows) out[r.bucket].push(r);
    return out;
  };

  it('keeps the time a row entered its section, restarts it on a move, forgets gone rows', () => {
    const entered = new Map<string, SinceEntry>();
    let t = 100;
    const now = () => t;
    const a = row('1', 'working');
    trackSince(entered, sections(a, row('2', 'done')), now);
    expect(a.since).toBe(100);
    t = 200;
    const again = row('1', 'working');
    trackSince(entered, sections(again), now);
    expect(again.since).toBe(100);
    expect([...entered.keys()]).toEqual(['1']);
    t = 300;
    const moved = row('1', 'needsYou');
    trackSince(entered, sections(moved), now);
    expect(moved.since).toBe(300);
  });

  it('an ended row is timed from its end', () => {
    const e = row('ended:1:5', 'ended', 5);
    trackSince(new Map(), sections(e), () => 999);
    expect(e.since).toBe(5);
  });

  it('formats minutes, hours and days', () => {
    expect(formatSince(0, 30_000)).toBe('just now');
    expect(formatSince(0, 5 * 60_000)).toBe('5 min');
    expect(formatSince(0, 3 * 3_600_000)).toBe('3 h');
    expect(formatSince(0, 49 * 3_600_000)).toBe('2 d');
  });
});

describe('buildBoard: review verdicts and rounds', () => {
  it("shows a lead's verdict and rounds on its row, a sub-agent's on its own", () => {
    const board = buildBoard(
      [
        live(1, {
          verdict: { verdict: 'fail', evidence: 'missing test', reviewer: 'code-reviewer' },
          rounds: [{ reviewer: 'code-reviewer', count: 3 }],
        }),
      ],
      [
        {
          id: -1,
          parentAgentId: 1,
          parentToolId: 't',
          label: 'review',
          permission: false,
          verdict: { verdict: 'pass' },
        },
      ],
      [],
    );
    const [lead, sub] = board.done;
    expect(lead.verdict).toEqual({
      verdict: 'fail',
      evidence: 'missing test',
      reviewer: 'code-reviewer',
    });
    expect(lead.rounds).toEqual([{ reviewer: 'code-reviewer', count: 3 }]);
    expect(sub.verdict).toEqual({ verdict: 'pass' });
  });

  it('a row with no review carries none', () => {
    const [row] = buildBoard([live(1, { rounds: [] })], [], []).done;
    expect(row.verdict).toBeUndefined();
    expect(row.rounds).toBeUndefined();
  });
});

describe('token counts', () => {
  const t = (input: number, output = 0, cacheRead = 0, cacheWrite = 0) => ({
    input,
    output,
    cacheRead,
    cacheWrite,
  });

  it('formats short counts', () => {
    expect(formatTokens(950)).toBe('950');
    expect(formatTokens(1_234)).toBe('1.2k');
    expect(formatTokens(80_400)).toBe('80k');
    expect(formatTokens(999_700)).toBe('1M');
    expect(formatTokens(1_250_000)).toBe('1.3M');
  });

  it('labels the breakdown', () => {
    expect(tokensLabel(t(1_100, 80_000, 900_000, 20_000))).toBe(
      '1M tokens (in 1.1k · out 80k · cache 900k read, 20k write)',
    );
  });

  it('gives a lead its session total from every sub-agent entry, finished ones included', () => {
    const tokens = { '1': t(10), '1:live': t(100), '1:gone': t(1_000), '2': t(5), '12:x': t(7) };
    const sections = buildBoard(
      [
        live(1, { tokens: tokens['1'], subTokens: subTokensOf(tokens, 1) }),
        live(2, { tokens: tokens['2'], subTokens: subTokensOf(tokens, 2) }),
      ],
      [
        {
          id: -1,
          parentAgentId: 1,
          parentToolId: 'live',
          label: 'sub',
          permission: false,
          tokens: t(100),
        },
      ],
      [],
    );
    expect(sections.done.find((r) => r.id === 1)!.sessionTokens).toEqual(t(1_110));
    expect(sections.done.find((r) => r.id === 2)!.sessionTokens).toBeUndefined();
  });

  it('sums every total, then per team, biggest first', () => {
    const teams: Record<string, string> = { '1': 'Build', '1:gone': 'Review', '2': 'Review' };
    expect(
      boardTokenTotals({ '1': t(10), '1:gone': t(100), '2': t(5), '3': t(1) }, (k) => teams[k]),
    ).toEqual({
      all: t(116),
      teams: [
        { team: 'Review', tokens: t(105) },
        { team: 'Build', tokens: t(10) },
      ],
    });
  });

  it('has no totals before any tokens', () => {
    expect(boardTokenTotals({}, () => undefined)).toBeNull();
  });

  it('only grows, except a lead starting over drops its old sub-agents', () => {
    let s = applyAgentTokens({}, '1', 1, undefined, t(10));
    s = applyAgentTokens(s, '1:a', 1, 'a', t(50));
    s = applyAgentTokens(s, '1', 1, undefined, t(20));
    expect(s).toEqual({ '1': t(20), '1:a': t(50) });
    s = applyAgentTokens(s, '1', 1, undefined, t(0));
    expect(s).toEqual({ '1': t(0) });
  });

  it("forgets a closed agent and its sub-agents, nobody else's", () => {
    expect(dropAgentTokens({ '1': t(1), '1:a': t(2), '12': t(3), '12:b': t(4) }, 1)).toEqual({
      '12': t(3),
      '12:b': t(4),
    });
  });
});

describe('quietText (maybe stuck)', () => {
  const now = 10 * 60_000;
  it('marks a working agent silent for 2 min or more', () => {
    expect(quietText({ bucket: 'working', child: false }, now - 3 * 60_000, now)).toBe(
      'Quiet for 3 min, maybe stuck',
    );
  });
  it('leaves recent, non-working, sub-agent and never-heard rows alone', () => {
    expect(quietText({ bucket: 'working', child: false }, now - 60_000, now)).toBeUndefined();
    expect(quietText({ bucket: 'done', child: false }, 0, now)).toBeUndefined();
    expect(quietText({ bucket: 'needsYou', child: false }, 0, now)).toBeUndefined();
    expect(quietText({ bucket: 'working', child: true }, 0, now)).toBeUndefined();
    expect(quietText({ bucket: 'working', child: false }, undefined, now)).toBeUndefined();
  });
});

describe('freshActivity', () => {
  it('counts each tool event and status change once, so a reconnect replay counts nothing', () => {
    const seen = new Map();
    const start = { type: 'agentToolStart', id: 1, toolId: 't1' };
    expect(freshActivity(seen, start)).toBe(true);
    expect(freshActivity(seen, { type: 'agentStatus', id: 1, status: 'waiting' })).toBe(true);
    // The replay after a reconnect: same tool, same status, plus non-work messages.
    expect(freshActivity(seen, start)).toBe(false);
    expect(freshActivity(seen, { type: 'agentStatus', id: 1, status: 'waiting' })).toBe(false);
    expect(freshActivity(seen, { type: 'agentTokens', id: 1 })).toBe(false);
    expect(freshActivity(seen, { type: 'agentBadge', id: 1 })).toBe(false);
    // New work.
    expect(freshActivity(seen, { type: 'agentToolDone', id: 1, toolId: 't1' })).toBe(true);
    expect(
      freshActivity(seen, { type: 'subagentToolStart', id: 1, parentToolId: 'p', toolId: 's1' }),
    ).toBe(true);
    expect(freshActivity(seen, { type: 'agentStatus', id: 1, status: 'active' })).toBe(true);
  });

  it('forgets a closed agent', () => {
    const seen = new Map();
    freshActivity(seen, { type: 'agentToolStart', id: 2, toolId: 't' });
    expect(freshActivity(seen, { type: 'agentClosed', id: 2 })).toBe(false);
    expect(seen.has(2)).toBe(false);
  });
});

describe('helperRecaps', () => {
  const board = buildBoard(
    [
      live(1, { tools: [{ toolId: 'v', status: 'Task: plan', done: false }], status: undefined }),
      live(2),
    ],
    [
      {
        id: -1,
        parentAgentId: 1,
        parentToolId: 'v',
        label: 'Plan the API',
        badge: 'Builder · Backend',
        permission: false,
        activeStatus: 'Editing api.ts',
      },
      { id: -2, parentAgentId: 1, parentToolId: 'w', label: '', permission: true },
    ],
    [],
  );

  it('says who each helper is, its task and what it does now; a prompt needs you', () => {
    const [r] = helperRecaps(board, null);
    expect(r.lead.id).toBe(1);
    expect(r.lines.map((l) => [l.who, l.task, l.now, l.needsYou])).toEqual([
      ['Builder · Backend', 'Plan the API', 'Editing api.ts', false],
      ['Sub-agent', 'Task', 'Permission needed', true],
    ]);
  });

  it('carries the lead and helper notes (agentNote) to the board rows and the recap', () => {
    const noted = buildBoard(
      [
        live(1, {
          tools: [{ toolId: 'v', status: 'Task: plan', done: false }],
          notes: ['Plan first'],
        }),
      ],
      [
        {
          id: -1,
          parentAgentId: 1,
          parentToolId: 'v',
          label: 'x',
          permission: false,
          notes: ['Look', 'Reading the API'],
        },
      ],
      [],
    );
    const rows = Object.values(noted).flat();
    expect(rows.map((r) => r.note)).toEqual(['Plan first', 'Reading the API']);
    const [line] = helperRecaps(noted, null)[0].lines;
    expect([line.note, line.notes]).toEqual(['Reading the API', ['Look', 'Reading the API']]);
  });

  it('keeps a short note history: newest last, a repeat skipped, capped at 8', () => {
    let notes: string[] | undefined;
    for (let i = 1; i <= 10; i++) notes = pushNote(notes, `n${i}`);
    expect(notes).toEqual(['n3', 'n4', 'n5', 'n6', 'n7', 'n8', 'n9', 'n10']);
    const same = pushNote(notes, 'n10');
    expect(same).toBe(notes);
    expect(pushNote(['a'], 'b')).toEqual(['a', 'b']);
  });

  it('shows the selected lead (or the lead of a selected helper) only, and caps the lines', () => {
    expect(helperRecaps(board, 2)).toEqual([]);
    expect(helperRecaps(board, -1)[0].lead.id).toBe(1);
    const capped = helperRecaps(board, 1, 1)[0];
    expect([capped.lines.length, capped.more]).toEqual([1, 1]);
  });
});
