import { describe, expect, it } from 'vitest';

import type { EndedAgent } from '../../core/src/messages.js';
import {
  type BoardBucket,
  boardBucket,
  type BoardLiveAgent,
  type BoardRow,
  buildBoard,
  formatSince,
  type SinceEntry,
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
