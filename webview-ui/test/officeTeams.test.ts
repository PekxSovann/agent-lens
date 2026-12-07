/**
 * Office teams in the webview: the role badge's look (text never colour alone,
 * readable text colour) and team-room seating (the team's Areas before the
 * Directory's Area mapping and before the lead's side).
 *
 * Run with: npm test
 */

import assert from 'node:assert/strict';

import { beforeAll, test } from 'vitest';

import type { AgentBadge } from '../../core/src/messages.js';
import { BADGE_NO_TEAM_FILL, BADGE_TEXT_DARK, BADGE_TEXT_LIGHT } from '../src/constants.js';
import { badgeLook } from '../src/office/badge.js';
import { OfficeState } from '../src/office/engine/officeState.js';
import type { LoadedAssetData } from '../src/office/layout/furnitureCatalog.js';
import { buildDynamicCatalog } from '../src/office/layout/furnitureCatalog.js';
import type { OfficeLayout } from '../src/office/types.js';
import { TileType } from '../src/office/types.js';

const team = (color: string) => ({
  id: 'backend',
  name: 'Backend',
  color,
  members: ['backend-dev'],
  areas: ['Backend room'],
});
const badge = (b: Partial<AgentBadge> = {}): AgentBadge => ({
  type: 'agentBadge',
  id: 1,
  role: 'builder',
  ...b,
});

test('badge shows role text and team name, with readable text on the team colour', () => {
  const dark = badgeLook(badge({ team: team('#0b2a5c') }));
  assert.equal(dark.role, 'BUILD');
  assert.equal(dark.teamName, 'Backend');
  assert.equal(dark.fill, '#0b2a5c');
  assert.equal(dark.textColor, BADGE_TEXT_LIGHT);
  assert.equal(dark.label, 'builder, Backend team');

  assert.equal(badgeLook(badge({ team: team('#e69f00') })).textColor, BADGE_TEXT_DARK);
});

test('an agent with no team still shows its role on the neutral fill', () => {
  const look = badgeLook(badge({ role: 'lead' }));
  assert.equal(look.role, 'LEAD');
  assert.equal(look.teamName, undefined);
  assert.equal(look.fill, BADGE_NO_TEAM_FILL);
});

test('a team-less sub-agent shows its own type; a teamed one keeps its role', () => {
  const look = badgeLook(badge({ agentType: 'explorer' }));
  assert.equal(look.role, 'EXPLORER');
  assert.equal(look.label, 'explorer');
  assert.equal(badgeLook(badge({ agentType: 'backend-dev', team: team('#0b2a5c') })).role, 'BUILD');
});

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

/** Three chairs: one unzoned (a), one in the Directory's Area (b), one in the team's (c). */
function layout(): OfficeLayout {
  const cols = 8;
  const rows = 4;
  const areaTiles = new Array<string | null>(cols * rows).fill(null);
  areaTiles[1 * cols + 4] = 'Project room';
  areaTiles[1 * cols + 6] = 'Backend room';
  return {
    version: 1,
    cols,
    rows,
    tiles: new Array<TileType>(cols * rows).fill(TileType.FLOOR_1),
    furniture: [
      { uid: 'a', type: 'TEST_CHAIR', col: 1, row: 1 },
      { uid: 'b', type: 'TEST_CHAIR', col: 4, row: 1 },
      { uid: 'c', type: 'TEST_CHAIR', col: 6, row: 1 },
    ],
    areas: [
      { label: 'Project room', color: '#336699' },
      { label: 'Backend room', color: '#0072b2' },
    ],
    areaTiles,
  };
}

test("an agent with a team sits in its team's Area before its Directory's", () => {
  const os = new OfficeState(layout());
  os.setAreaMappings({ proj: ['Project room'] });
  os.setBadge(badge({ id: 2, team: team('#0072b2') }));
  os.addAgent(2, undefined, undefined, undefined, true, 'proj');
  assert.equal(os.characters.get(2)!.seatId, 'c');

  // No team: the Directory's Area.
  os.addAgent(3, undefined, undefined, undefined, true, 'proj');
  assert.equal(os.characters.get(3)!.seatId, 'b');
});

test("a teammate with a team sits in its team's room, not by its lead", () => {
  const os = new OfficeState(layout());
  os.addAgent(1, undefined, undefined, 'a', true);
  os.setBadge(badge({ id: 2, team: team('#0072b2') }));
  os.addAgent(2, undefined, undefined, undefined, true, undefined, 1);
  assert.equal(os.characters.get(2)!.seatId, 'c');
});

test('a full team room falls back to the usual seating', () => {
  const os = new OfficeState(layout());
  os.setBadge(badge({ id: 1, team: team('#0072b2') }));
  os.setBadge(badge({ id: 2, team: team('#0072b2') }));
  os.addAgent(1, undefined, undefined, undefined, true);
  os.addAgent(2, undefined, undefined, undefined, true);
  assert.equal(os.characters.get(1)!.seatId, 'c');
  assert.equal(os.characters.get(2)!.seatId, 'a'); // unzoned before other rooms
});

test('badges are forgotten with their agent or sub-agent', () => {
  const os = new OfficeState(layout());
  os.setBadge(badge({ id: 1 }));
  os.setBadge(badge({ id: 1, parentToolId: 't1' }));
  os.setBadge(badge({ id: 1, parentToolId: 't2' }));
  os.setBadge(badge({ id: 11 }));
  os.forgetBadge(1, 't1');
  assert.deepEqual([...os.badges.keys()].sort(), ['1', '11', '1:t2']);
  os.removeAgent(1);
  assert.deepEqual([...os.badges.keys()], ['11']);
});
