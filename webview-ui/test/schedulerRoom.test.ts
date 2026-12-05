/**
 * Scheduler room: a scheduled run (`schedules` runs) is seated in the "Scheduler" Area,
 * at creation or by walking there; no Scheduler Area, nobody moves. The board's
 * next-run text.
 *
 * Run with: npm test
 */

import assert from 'node:assert/strict';

import { beforeAll, test } from 'vitest';

import { nextRunText, SCHEDULE_SOURCE } from '../src/components/board.js';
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

/** Chairs a, b unzoned; s1 in the Scheduler Area, t1 in a team's "Backend" Area. */
function layout(withScheduler = true): OfficeLayout {
  const cols = 10;
  const rows = 4;
  const areaTiles = new Array<string | null>(cols * rows).fill(null);
  if (withScheduler) areaTiles[1 * cols + 6] = 'Scheduler';
  areaTiles[1 * cols + 8] = 'Backend';
  return {
    version: 1,
    cols,
    rows,
    tiles: new Array<TileType>(cols * rows).fill(TileType.FLOOR_1),
    furniture: [
      { uid: 'a', type: 'TEST_CHAIR', col: 1, row: 1 },
      { uid: 'b', type: 'TEST_CHAIR', col: 3, row: 1 },
      { uid: 's1', type: 'TEST_CHAIR', col: 6, row: 1 },
      { uid: 't1', type: 'TEST_CHAIR', col: 8, row: 1 },
    ],
    areas: [
      ...(withScheduler ? [{ label: 'Scheduler', color: '#0072b2' }] : []),
      { label: 'Backend', color: '#d55e00' },
    ],
    areaTiles,
  };
}

const backendBadge = (id: number) => ({
  type: 'agentBadge' as const,
  id,
  role: 'lead' as const,
  team: { id: 'be', name: 'Backend', color: '#d55e00', members: [], areas: ['Backend'] },
});

test('a run tagged before its character exists is seated in the Scheduler room, over its team', () => {
  const os = new OfficeState(layout());
  os.setBadge(backendBadge(1));
  os.setScheduled([{ agentId: 1, name: 'nightly' }], false);
  os.addAgent(1);
  assert.equal(os.characters.get(1)!.seatId, 's1');
  assert.equal(os.scheduled.get(1), 'nightly');
});

test('a seated agent tagged later walks there (reduced motion: jumps)', () => {
  const os = new OfficeState(layout());
  os.addAgent(1, undefined, undefined, 'a', true);
  os.setScheduled([{ agentId: 1, name: 'nightly' }], false);
  assert.equal(os.characters.get(1)!.seatId, 's1');
  assert.equal(os.characters.get(1)!.state, CharacterState.WALK);

  const still = new OfficeState(layout());
  still.addAgent(1, undefined, undefined, 'a', true);
  still.setScheduled([{ agentId: 1, name: 'nightly' }], true);
  assert.equal(still.characters.get(1)!.state, CharacterState.TYPE);
  assert.equal(still.seatZone(still.characters.get(1)!.seatId!), 'Scheduler');
});

test('untagged agents keep their team seat; no Scheduler Area, nobody moves', () => {
  const os = new OfficeState(layout());
  os.setBadge(backendBadge(2));
  os.setScheduled([], false);
  os.addAgent(2);
  assert.equal(os.characters.get(2)!.seatId, 't1');

  const none = new OfficeState(layout(false));
  none.addAgent(1, undefined, undefined, 'a', true);
  none.setScheduled([{ agentId: 1, name: 'nightly' }], false);
  assert.equal(none.characters.get(1)!.seatId, 'a');
  // The badge still shows: the job is known.
  assert.equal(none.scheduled.get(1), 'nightly');
});

test('next run: relative time + clock, a weekday past today, or the note', () => {
  const now = new Date(2026, 11, 5, 12, 0).getTime();
  const at = (d: number, h: number, mi = 0) => new Date(2026, 11, d, h, mi).getTime();
  assert.equal(nextRunText({ nextRunAt: at(5, 14) }, now), 'in 2 h (14:00)');
  assert.equal(nextRunText({ nextRunAt: at(5, 12, 25) }, now), 'in 25 min (12:25)');
  assert.equal(nextRunText({ nextRunAt: at(5, 12, 0) + 20_000 }, now), 'in under a minute (12:00)');
  assert.equal(nextRunText({ nextRunAt: at(6, 3) }, now), 'in 15 h (Sun 03:00)');
  assert.equal(nextRunText({ nextRunAt: at(9, 9) }, now), 'in 4 days (Wed 09:00)');
  assert.equal(
    nextRunText({ nextRunNote: 'next run: shown in the Claude app' }, now),
    'next run: shown in the Claude app',
  );
  assert.equal(nextRunText({}, now), 'next run unknown');
  for (const s of Object.values(SCHEDULE_SOURCE)) assert.ok(s.word.length > 0);
});
