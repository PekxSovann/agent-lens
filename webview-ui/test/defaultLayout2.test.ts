/**
 * The TweenMe office (default-layout-2.json, from scripts/generate-office-layout.mjs)
 * loads through the real deserializer with the real furniture catalogue, has
 * the nine named Areas, and every seat can be walked to from HQ.
 *
 * Run with: npm test
 */

import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { beforeAll, describe, test } from 'vitest';

import { buildFurnitureCatalog } from '../../core/src/assets/build.js';
import type { LoadedAssetData } from '../src/office/layout/furnitureCatalog.js';
import { buildDynamicCatalog, getCatalogEntry } from '../src/office/layout/furnitureCatalog.js';
import {
  deserializeLayout,
  getBlockedTiles,
  layoutToSeats,
  layoutToTileMap,
} from '../src/office/layout/layoutSerializer.js';
import { isWalkable } from '../src/office/layout/tileMap.js';
import type { OfficeLayout } from '../src/office/types.js';

const ASSETS = path.join(__dirname, '../public/assets');
const LABELS = [
  'Backend',
  'Frontend',
  'Ops',
  'Debate',
  'HQ',
  'Review',
  'Testing',
  'Security',
  'Scheduler',
];

let layout: OfficeLayout;

beforeAll(() => {
  const catalog = buildFurnitureCatalog(ASSETS) as unknown as LoadedAssetData['catalog'];
  const sprites = Object.fromEntries(catalog.map((a) => [a.id, [['']]]));
  assert.ok(buildDynamicCatalog({ catalog, sprites }));
  const parsed = deserializeLayout(
    fs.readFileSync(path.join(ASSETS, 'default-layout-2.json'), 'utf8'),
  );
  assert.ok(parsed, 'layout deserializes');
  layout = parsed;
});

describe('default-layout-2 (TweenMe office)', () => {
  test('nine Areas with the expected labels, each painted on the floor', () => {
    assert.deepEqual(
      layout.areas?.map((a) => a.label),
      LABELS,
    );
    assert.equal(layout.areaTiles?.length, layout.tiles.length);
    for (const label of LABELS) assert.ok(layout.areaTiles?.includes(label), label);
    assert.equal(layout.tileColors?.length, layout.tiles.length);
  });

  test('every item is in the catalogue and no floor items overlap', () => {
    const taken = new Map<string, string>();
    for (const item of layout.furniture) {
      const entry = getCatalogEntry(item.type);
      assert.ok(entry, `unknown furniture ${item.type}`);
      // Surface items stand on desks and wall items on walls: only floor items claim tiles.
      if (entry.canPlaceOnSurfaces || entry.canPlaceOnWalls) continue;
      for (let dr = entry.backgroundTiles ?? 0; dr < entry.footprintH; dr++) {
        for (let dc = 0; dc < entry.footprintW; dc++) {
          const key = `${item.col + dc},${item.row + dr}`;
          assert.ok(!taken.has(key), `${item.uid} overlaps ${taken.get(key)} at ${key}`);
          taken.set(key, item.uid);
        }
      }
    }
  });

  test('every seat is reachable from HQ by walking', () => {
    const tileMap = layoutToTileMap(layout);
    const blocked = getBlockedTiles(layout.furniture);
    const seats = [...layoutToSeats(layout.furniture).values()];
    assert.ok(seats.length >= 30, `only ${seats.length} seats`);

    const start = layout.areaTiles!.findIndex(
      (label, i) =>
        label === 'HQ' &&
        isWalkable(i % layout.cols, Math.floor(i / layout.cols), tileMap, blocked),
    );
    const seen = new Set<string>([`${start % layout.cols},${Math.floor(start / layout.cols)}`]);
    const queue = [[start % layout.cols, Math.floor(start / layout.cols)]];
    while (queue.length) {
      const [c, r] = queue.shift()!;
      for (const [dc, dr] of [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ]) {
        const key = `${c + dc},${r + dr}`;
        if (seen.has(key) || !isWalkable(c + dc, r + dr, tileMap, blocked)) continue;
        seen.add(key);
        queue.push([c + dc, r + dr]);
      }
    }

    // A seat tile is blocked by its chair; the walker only needs to reach a neighbour.
    const unreachable = seats.filter(
      (s) =>
        ![
          [1, 0],
          [-1, 0],
          [0, 1],
          [0, -1],
        ].some(([dc, dr]) => seen.has(`${s.seatCol + dc},${s.seatRow + dr}`)),
    );
    assert.deepEqual(unreachable, []);
    // And every room has walkable floor joined to HQ.
    for (const label of LABELS) {
      const i = layout.areaTiles!.findIndex(
        (l, j) => l === label && seen.has(`${j % layout.cols},${Math.floor(j / layout.cols)}`),
      );
      assert.ok(i >= 0, `${label} not reachable from HQ`);
    }
  });
});

test('debaters walk from the Backend room to the Debate room and back', async () => {
  const { OfficeState } = await import('../src/office/engine/officeState.js');
  const os = new OfficeState(layout);
  const team = {
    id: 'b',
    name: 'Backend',
    color: layout.areas![0].color,
    members: [],
    areas: ['Backend'],
  };
  for (const id of [1, 2, 3, 4]) {
    os.setBadge({ type: 'agentBadge', id, role: 'builder', team });
    os.addAgent(id, undefined, undefined, undefined, true);
  }
  const homes = [2, 3, 4].map((id) => os.characters.get(id)!.seatId);
  os.setDebaters(new Set([2, 3, 4]), false);
  for (const id of [2, 3, 4]) {
    const ch = os.characters.get(id)!;
    assert.equal(os.seatZone(ch.seatId!), 'Debate', `agent ${id}`);
    assert.ok(ch.path.length > 0, `agent ${id} walks`);
  }
  os.setDebaters(new Set(), false);
  assert.deepEqual(
    [2, 3, 4].map((id) => os.characters.get(id)!.seatId),
    homes,
  );
});

test("a sub-agent works at a desk in its team's room, not behind its lead", async () => {
  const { OfficeState } = await import('../src/office/engine/officeState.js');
  const os = new OfficeState(layout);
  os.addAgent(1, undefined, undefined, undefined, true);
  const lead = os.characters.get(1)!;
  const team = {
    id: 'b',
    name: 'Backend',
    color: layout.areas![0].color,
    members: [],
    areas: ['Backend'],
  };
  // Badge first (the usual order) or after the sub-agent appears: same result.
  os.setBadge({ type: 'agentBadge', id: 1, parentToolId: 't1', role: 'builder', team });
  const a = os.characters.get(os.addSubagent(1, 't1'))!;
  const b = os.characters.get(os.addSubagent(1, 't2'))!;
  os.setBadge({ type: 'agentBadge', id: 1, parentToolId: 't2', role: 'builder', team });
  for (const sub of [a, b]) {
    assert.equal(os.seatZone(sub.seatId!), 'Backend');
    assert.notEqual(sub.seatId, lead.seatId);
  }
  assert.notEqual(a.seatId, b.seatId);

  // Without a team: the free desk nearest the lead.
  const c = os.characters.get(os.addSubagent(1, 't3'))!;
  assert.ok(c.seatId);
  assert.notEqual(c.seatId, lead.seatId);
});
