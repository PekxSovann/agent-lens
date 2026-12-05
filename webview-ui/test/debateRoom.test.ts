/**
 * Debate room: debaters walk to a free seat in the "Debate" Area and back to their own
 * seat after; no Debate Area, nobody moves. The board's Debate line.
 *
 * Run with: npm test
 */

import assert from 'node:assert/strict';

import { beforeAll, test } from 'vitest';

import type { Debate } from '../../core/src/messages.js';
import { type BoardRow, debateLines, debateText } from '../src/components/board.js';
import { debaterIds } from '../src/office/challenges.js';
import { OfficeState } from '../src/office/engine/officeState.js';
import type { LoadedAssetData } from '../src/office/layout/furnitureCatalog.js';
import { buildDynamicCatalog } from '../src/office/layout/furnitureCatalog.js';
import type { OfficeLayout } from '../src/office/types.js';
import { CharacterState, TileType } from '../src/office/types.js';

beforeAll(() => {
  const chair: LoadedAssetData['catalog'][number] = {
    id: 'TEST_CHAIR',
    label: 'chair',
    category: 'chairs',
    width: 16,
    height: 16,
    footprintW: 1,
    footprintH: 1,
    isDesk: false,
  };
  assert.ok(buildDynamicCatalog({ catalog: [chair], sprites: { TEST_CHAIR: [['c']] } }));
});

/** Chairs a, b unzoned; d1, d2 in the Debate Area (unless `withDebate` is false). */
function layout(withDebate = true): OfficeLayout {
  const cols = 10;
  const rows = 4;
  const areaTiles = new Array<string | null>(cols * rows).fill(null);
  if (withDebate) {
    areaTiles[1 * cols + 6] = 'debate'; // any case
    areaTiles[1 * cols + 8] = 'debate';
  }
  return {
    version: 1,
    cols,
    rows,
    tiles: new Array<TileType>(cols * rows).fill(TileType.FLOOR_1),
    furniture: [
      { uid: 'a', type: 'TEST_CHAIR', col: 1, row: 1 },
      { uid: 'b', type: 'TEST_CHAIR', col: 3, row: 1 },
      { uid: 'd1', type: 'TEST_CHAIR', col: 6, row: 1 },
      { uid: 'd2', type: 'TEST_CHAIR', col: 8, row: 1 },
    ],
    ...(withDebate ? { areas: [{ label: 'debate', color: '#cc79a7' }] } : {}),
    areaTiles,
  };
}

function office(withDebate = true): OfficeState {
  const os = new OfficeState(layout(withDebate));
  os.addAgent(1, undefined, undefined, 'a', true);
  os.addAgent(2, undefined, undefined, 'b', true);
  return os;
}

test('debaters walk to the Debate Area and back to their own seats after', () => {
  const os = office();
  os.setDebaters(new Set([1, 2]), false);
  const seats = [os.characters.get(1)!.seatId, os.characters.get(2)!.seatId].sort();
  assert.deepEqual(seats, ['d1', 'd2']);
  assert.equal(os.characters.get(1)!.state, CharacterState.WALK);

  os.setDebaters(new Set(), false);
  assert.equal(os.characters.get(1)!.seatId, 'a');
  assert.equal(os.characters.get(2)!.seatId, 'b');
});

test('reduced motion: debaters jump to their seats instead of walking', () => {
  const os = office();
  os.setDebaters(new Set([1]), true);
  const ch = os.characters.get(1)!;
  assert.equal(ch.state, CharacterState.TYPE);
  assert.deepEqual(ch.path, []);
  assert.equal(os.seatZone(ch.seatId!), 'debate');
});

test('a debater whose seat was taken goes to another free seat after', () => {
  const os = office();
  os.setDebaters(new Set([1]), false);
  os.addAgent(3, undefined, undefined, 'a', true); // takes 1's old seat
  os.setDebaters(new Set(), false);
  assert.notEqual(os.characters.get(1)!.seatId, 'a');
  assert.ok(os.characters.get(1)!.seatId);
});

test('no Debate Area: nobody moves', () => {
  const os = office(false);
  os.setDebaters(new Set([1, 2]), false);
  assert.equal(os.characters.get(1)!.seatId, 'a');
  assert.equal(os.characters.get(2)!.seatId, 'b');
});

const row = (r: Partial<BoardRow>): BoardRow => ({
  key: String(r.id),
  id: 0,
  bucket: 'working',
  child: false,
  selectable: true,
  label: '',
  detail: '',
  ...r,
});

const debate = (d: Partial<Debate>): Debate => ({ leadId: 1, participants: [], since: 0, ...d });

test('the board line names the debaters, how long, and the topic; a click follows the first', () => {
  const rows = [
    row({ id: 2, label: 'backend-builder-a' }),
    row({ id: 3, label: 'backend-builder-b' }),
    row({ id: -1, child: true, parentAgentId: 1, parentToolId: 't1', label: 'code-reviewer' }),
  ];
  const [line] = debateLines(
    [
      debate({
        participants: [{ id: 2 }, { id: 3 }, { id: 1, parentToolId: 't1' }],
        topic: 'rate limiting',
      }),
    ],
    rows,
  );
  assert.equal(
    debateText(line, 3 * 60_000),
    'Debate: backend-builder-a, backend-builder-b, code-reviewer — 3 min — rate limiting',
  );
  assert.equal(line.first?.id, 2);
});

test('the board line says the debaters wait for the owner’s feedback; none without a debate', () => {
  const [line] = debateLines(
    [debate({ participants: [{ id: 2 }, { id: 9 }], awaitingFeedback: true })],
    [row({ id: 2, label: 'a' })],
  );
  assert.equal(debateText(line, 0), 'Waiting for your feedback: a, Agent #9');
  assert.deepEqual(debateLines([], []), []);
});

test('a sub-agent gone from the board is named after its lead, never "Agent #<lead>"', () => {
  const [line] = debateLines(
    [
      debate({
        participants: [
          { id: 1, parentToolId: 't1' },
          { id: 1, parentToolId: 't2' },
        ],
      }),
    ],
    [row({ id: 1, label: 'sandbox' })],
  );
  assert.deepEqual(line.names, ['sub-agent of sandbox', 'sub-agent of sandbox']);
  assert.equal(line.first?.id, 1); // nothing else to follow: the lead
});

test('one board line per debate', () => {
  const lines = debateLines(
    [
      debate({ leadId: 1, participants: [{ id: 2 }, { id: 3 }] }),
      debate({ leadId: 10, participants: [{ id: 11 }, { id: 12 }] }),
    ],
    [],
  );
  assert.deepEqual(
    lines.map((l) => l.leadId),
    [1, 10],
  );
});

test('a sub-agent-only debate walks its lead; a debate waiting on the owner walks nobody', () => {
  assert.deepEqual(
    [
      ...debaterIds([
        debate({
          participants: [
            { id: 1, parentToolId: 't1' },
            { id: 1, parentToolId: 't2' },
          ],
        }),
      ]),
    ],
    [1],
  );
  assert.deepEqual(
    [...debaterIds([debate({ participants: [{ id: 2 }, { id: 3 }], awaitingFeedback: true })])],
    [],
  );
});

test('a lead walking for its sub-agents goes to the Debate room and back (reduced motion: jumps)', () => {
  const os = office();
  os.setDebaters(
    debaterIds([
      debate({
        participants: [
          { id: 1, parentToolId: 't1' },
          { id: 1, parentToolId: 't2' },
        ],
      }),
    ]),
    true,
  );
  assert.equal(os.seatZone(os.characters.get(1)!.seatId!), 'debate');
  assert.equal(os.characters.get(1)!.state, CharacterState.TYPE);
  os.setDebaters(new Set(), true);
  assert.equal(os.characters.get(1)!.seatId, 'a');
});

test('a seat save during a debate keeps the home seat, not the Debate chair', () => {
  const os = office();
  os.setDebaters(new Set([1]), false);
  assert.equal(os.seatZone(os.characters.get(1)!.seatId!), 'debate');
  assert.equal(os.getPersistableSeats()[1].seatId, 'a');
  os.setDebaters(new Set(), false);
  assert.equal(os.getPersistableSeats()[1].seatId, 'a');
});

test('a debater already in the Debate room gets a seat outside it when the debate ends', () => {
  const os = new OfficeState(layout());
  os.addAgent(1, undefined, undefined, 'd1', true);
  os.setDebaters(new Set([1]), false);
  assert.equal(os.characters.get(1)!.seatId, 'd1');
  assert.equal(os.getPersistableSeats()[1].seatId, null);
  os.setDebaters(new Set(), false);
  assert.ok(['a', 'b'].includes(os.characters.get(1)!.seatId!));
});
