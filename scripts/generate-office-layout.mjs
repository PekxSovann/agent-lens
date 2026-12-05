#!/usr/bin/env node
/**
 * Generates webview-ui/public/assets/default-layout-2.json: the TweenMe office,
 * nine rooms in a 3×3 grid, each a named Area, HQ in the centre.
 *
 *   Backend | Frontend | Ops
 *   Debate  |    HQ    | Review
 *   Testing | Security | Scheduler
 *
 * Deterministic (no randomness, fixed uids). Run: node scripts/generate-office-layout.mjs
 *
 * Format: OfficeLayout in webview-ui/src/office/types.ts. Furniture ids come from
 * webview-ui/public/assets/furniture/<GROUP>/manifest.json ("X:left" = mirrored side).
 *
 * layoutRevision stays 1 on purpose: the VS Code adapter's loadLayout()
 * (server/src/layoutPersistence.ts) OVERWRITES a user's layout.json whenever
 * the bundled default's revision is higher. Keeping it at 1 means only new
 * installs (no layout.json) get this office; existing users import it.
 */
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT = join(
  dirname(fileURLToPath(import.meta.url)),
  '../webview-ui/public/assets/default-layout-2.json',
);

const WALL = 0;
const VOID = 255;
const WALL_COLOR = { h: 214, s: 30, b: -100, c: -55 }; // same as default-layout-1
const DOOR_COLOR = { h: 30, s: 10, b: -30, c: -60 };

// Interior sizes per grid column / row; walls are 1 tile and shared.
const COL_W = [11, 13, 11];
const ROW_H = [9, 11, 9];
const TOP_VOID = 1; // room for 2-tall wall items on the outer top wall

// Area colours are light so their labels read on the floors, which are near
// neutral (the Areas overlay adds the hue): rooms differ by pattern (1-9) and
// brightness too, so the split never relies on colour alone.
const ROOMS = [
  ['Backend', '#56B4E9', 1, { h: 210, s: 15, b: -50, c: -60 }],
  ['Frontend', '#E69F00', 2, { h: 35, s: 15, b: -40, c: -60 }],
  ['Ops', '#44BB99', 3, { h: 150, s: 12, b: -55, c: -60 }],
  ['Debate', '#CC79A7', 4, { h: 310, s: 12, b: -45, c: -60 }],
  ['HQ', '#F0E442', 5, { h: 40, s: 25, b: -35, c: -60 }],
  ['Review', '#BBBBBB', 6, { h: 195, s: 12, b: -50, c: -60 }],
  ['Testing', '#EE6677', 7, { h: 15, s: 15, b: -55, c: -60 }],
  ['Security', '#AA88FF', 8, { h: 260, s: 12, b: -60, c: -60 }],
  ['Scheduler', '#99DDFF', 9, { h: 170, s: 12, b: -45, c: -60 }],
];

const colX = [];
let x = 1;
for (const w of COL_W) {
  colX.push(x);
  x += w + 1;
}
const cols = x;
const rowY = [];
let y = TOP_VOID + 1;
for (const h of ROW_H) {
  rowY.push(y);
  y += h + 1;
}
const rows = y;

const tiles = new Array(cols * rows).fill(VOID);
const tileColors = new Array(cols * rows).fill(null);
const areaTiles = new Array(cols * rows).fill(null);
const set = (c, r, tile, color, area = null) => {
  tiles[r * cols + c] = tile;
  tileColors[r * cols + c] = color;
  areaTiles[r * cols + c] = area;
};

// Walls around the whole grid, then carve rooms.
for (let r = TOP_VOID; r < rows; r++) for (let c = 0; c < cols; c++) set(c, r, WALL, WALL_COLOR);

const rooms = ROOMS.map(([label, color, pattern, floor], i) => {
  const gx = i % 3;
  const gy = Math.floor(i / 3);
  const room = { label, color, ox: colX[gx], oy: rowY[gy], W: COL_W[gx], H: ROW_H[gy], gx, gy };
  for (let r = room.oy; r < room.oy + room.H; r++)
    for (let c = room.ox; c < room.ox + room.W; c++) set(c, r, pattern, floor, label);
  return room;
});

// Doors: a 2-tile gap in the middle of every wall shared by two rooms.
const doorRows = (room) => [room.oy + (room.H >> 1) - 1, room.oy + (room.H >> 1)];
const doorCols = (room) => [room.ox + (room.W >> 1) - 1, room.ox + (room.W >> 1)];
for (const room of rooms) {
  if (room.gx < 2) for (const r of doorRows(room)) set(room.ox + room.W, r, 1, DOOR_COLOR);
  if (room.gy < 2) for (const c of doorCols(room)) set(c, room.oy + room.H, 1, DOOR_COLOR);
}

// ── Furniture ──────────────────────────────────────────────────────────────
const furniture = [];
const put = (uid, type, col, row) => furniture.push({ uid, type, col, row });
const slug = (room) => room.label.toLowerCase();
/** Wall item whose bottom row sits on the room's top wall. */
const onWall = (room, uid, type, dc, height) => put(uid, type, room.ox + dc, room.oy - height);

/**
 * Two desks back to back, one agent on each side facing the other:
 *   chair↓ (row r-1) | desk + PC_BACK (r..r+1) | desk + PC_FRONT (r+2..r+3) | chair↑ (r+4)
 */
function facingPair(room, n, c, r) {
  const id = `${slug(room)}-pair${n}`;
  put(`${id}-desk-a`, 'DESK_FRONT', c, r);
  put(`${id}-desk-b`, 'DESK_FRONT', c, r + 2);
  put(`${id}-pc-a`, 'PC_BACK', c + 1, r);
  put(`${id}-pc-b`, 'PC_FRONT_OFF', c + 1, r + 2);
  put(`${id}-chair-a`, 'CUSHIONED_CHAIR_FRONT', c + 1, r - 1);
  put(`${id}-chair-b`, 'CUSHIONED_CHAIR_BACK', c + 1, r + 4);
}

// Decor varies per specialty room: [wall item, its height, floor plant].
const DECOR = {
  Backend: ['BOOKSHELF', 1, 'PLANT'],
  Frontend: ['LARGE_PAINTING', 2, 'CACTUS'],
  Ops: ['SMALL_PAINTING', 2, 'PLANT_2'],
  Review: ['DOUBLE_BOOKSHELF', 2, 'PLANT'],
  Testing: ['SMALL_PAINTING_2', 2, 'PLANT_2'],
  Security: ['BOOKSHELF', 1, 'CACTUS'],
};

for (const room of rooms) {
  const { ox, oy, W } = room;
  const s = slug(room);
  if (DECOR[room.label]) {
    const left = ox + ((W - 7) >> 1);
    facingPair(room, 1, left, oy + 3);
    facingPair(room, 2, left + 4, oy + 3);
    const [wallItem, h, plant] = DECOR[room.label];
    onWall(room, `${s}-wall`, wallItem, 0, h);
    put(`${s}-plant`, plant, ox + W - 1, oy);
    put(`${s}-bin`, 'BIN', ox, oy + 2);
  } else if (room.label === 'HQ') {
    // Meeting table: two tables side by side (6×4), six seats around it.
    const tx = ox + ((W - 6) >> 1);
    const ty = oy + 4;
    put('hq-table-1', 'TABLE_FRONT', tx, ty);
    put('hq-table-2', 'TABLE_FRONT', tx + 3, ty);
    for (const dc of [1, 4]) {
      put(`hq-chair-top-${dc}`, 'CUSHIONED_CHAIR_FRONT', tx + dc, ty);
      put(`hq-chair-bottom-${dc}`, 'CUSHIONED_CHAIR_BACK', tx + dc, ty + 4);
    }
    put('hq-chair-left', 'CUSHIONED_CHAIR_SIDE', tx - 1, ty + 2);
    put('hq-chair-right', 'CUSHIONED_CHAIR_SIDE:left', tx + 6, ty + 2);
    put('hq-coffee-1', 'COFFEE', tx + 2, ty + 2);
    put('hq-coffee-2', 'COFFEE', tx + 3, ty + 2);
    // The lead's two desks, top corners, PC facing the chair below.
    for (const [n, c] of [
      [1, ox],
      [2, ox + W - 3],
    ]) {
      put(`hq-desk-${n}`, 'DESK_FRONT', c, oy);
      put(`hq-pc-${n}`, 'PC_FRONT_OFF', c + 1, oy);
      put(`hq-desk-chair-${n}`, 'CUSHIONED_CHAIR_BACK', c + 1, oy + 2);
    }
    onWall(room, 'hq-painting', 'LARGE_PAINTING', 3, 2);
    onWall(room, 'hq-painting-2', 'SMALL_PAINTING_2', W - 4, 2);
    put('hq-plant-1', 'LARGE_PLANT', ox, oy + room.H - 3);
    put('hq-plant-2', 'LARGE_PLANT', ox + W - 2, oy + room.H - 3);
  } else if (room.label === 'Debate') {
    // One table, debaters facing each other across it, a whiteboard for the plan.
    const tx = ox + ((W - 3) >> 1);
    const ty = oy + 3;
    put('debate-table', 'TABLE_FRONT', tx, ty);
    put('debate-chair-top', 'CUSHIONED_CHAIR_FRONT', tx + 1, ty);
    put('debate-chair-bottom', 'CUSHIONED_CHAIR_BACK', tx + 1, ty + 4);
    for (const dr of [1, 2]) {
      put(`debate-chair-left-${dr}`, 'CUSHIONED_CHAIR_SIDE', tx - 1, ty + dr);
      put(`debate-chair-right-${dr}`, 'CUSHIONED_CHAIR_SIDE:left', tx + 3, ty + dr);
    }
    put('debate-coffee', 'COFFEE', tx + 1, ty + 2);
    onWall(room, 'debate-whiteboard', 'WHITEBOARD', 1, 2);
    onWall(room, 'debate-bookshelf', 'BOOKSHELF', W - 3, 1);
    put('debate-plant', 'PLANT', ox + W - 1, oy + 7);
  } else if (room.label === 'Scheduler') {
    // Clock + calendar-ish painting on the wall, one desk, shelves.
    const dc = ox + ((W - 3) >> 1);
    put('scheduler-desk', 'DESK_FRONT', dc, oy + 3);
    put('scheduler-pc', 'PC_FRONT_OFF', dc + 1, oy + 3);
    put('scheduler-chair', 'CUSHIONED_CHAIR_BACK', dc + 1, oy + 5);
    onWall(room, 'scheduler-shelf', 'DOUBLE_BOOKSHELF', 0, 2);
    onWall(room, 'scheduler-clock', 'CLOCK', 2, 2);
    onWall(room, 'scheduler-shelf-2', 'BOOKSHELF', W - 4, 1);
    onWall(room, 'scheduler-calendar', 'SMALL_PAINTING', W - 1, 2);
    put('scheduler-bench', 'WOODEN_BENCH', ox, oy + 5);
    put('scheduler-pot', 'POT', ox + W - 1, oy + 5);
  }
}

const layout = {
  version: 1,
  cols,
  rows,
  layoutRevision: 1,
  tiles,
  tileColors,
  furniture,
  areas: rooms.map(({ label, color }) => ({ label, color })),
  areaTiles,
};

writeFileSync(OUT, JSON.stringify(layout, null, 2) + '\n');
console.log(`Wrote ${OUT} (${cols}×${rows}, ${furniture.length} items, ${rooms.length} areas)`);
