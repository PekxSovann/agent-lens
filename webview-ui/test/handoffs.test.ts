import { describe, expect, it } from 'vitest';

import {
  HANDOFF_DURATION_SEC,
  HANDOFF_HOLD_HEIGHT_PX,
  HANDOFF_WAIT_SEC,
  type HandoffTarget,
  newHandoff,
  paperPosition,
  stepHandoff,
} from '../src/office/engine/handoffs.js';
import { OfficeState } from '../src/office/engine/officeState.js';
import type { OfficeLayout } from '../src/office/types.js';
import { TileType } from '../src/office/types.js';

const from = { x: 0, y: 100 };
const to = { x: 100, y: 100 };

describe('handoff geometry', () => {
  it('starts at the sender, lands on the receiver, held at chest height', () => {
    const h = newHandoff(1, 2);
    expect(paperPosition(h, from, to, false)).toEqual({ x: 0, y: 100 - HANDOFF_HOLD_HEIGHT_PX });
    h.t = HANDOFF_DURATION_SEC / 2;
    const mid = paperPosition(h, from, to, false);
    expect(mid.x).toBeCloseTo(50);
    expect(mid.y).toBeLessThan(100 - HANDOFF_HOLD_HEIGHT_PX); // arcs up
    h.t = HANDOFF_DURATION_SEC;
    const end = paperPosition(h, from, to, false);
    expect(end.x).toBeCloseTo(100);
    expect(end.y).toBeCloseTo(100 - HANDOFF_HOLD_HEIGHT_PX);
  });

  it('with reduced motion it never travels: it shows at the receiver', () => {
    const h = newHandoff(1, 2);
    for (const t of [0, HANDOFF_DURATION_SEC / 2, HANDOFF_DURATION_SEC]) {
      h.t = t;
      expect(paperPosition(h, from, to, true)).toEqual({ x: 100, y: 100 - HANDOFF_HOLD_HEIGHT_PX });
    }
  });
});

describe('stepHandoff', () => {
  it('expires once it arrived', () => {
    const h = newHandoff(1, 2);
    expect(stepHandoff(h, HANDOFF_DURATION_SEC / 2, true, true)).toBe(true);
    expect(stepHandoff(h, HANDOFF_DURATION_SEC, true, true)).toBe(false);
  });
  it('ends when the sender left', () => {
    expect(stepHandoff(newHandoff(1, 2), 0.01, false, true)).toBe(false);
  });
  it('waits for a receiver that is not there yet, then gives up', () => {
    const h = newHandoff(1, 2);
    expect(stepHandoff(h, HANDOFF_WAIT_SEC - 1, true, false)).toBe(true);
    expect(h.t).toBe(0);
    expect(stepHandoff(h, 2, true, false)).toBe(false);
  });
});

function floorLayout(cols = 9, rows = 7): OfficeLayout {
  return {
    version: 1,
    cols,
    rows,
    tiles: new Array<TileType>(cols * rows).fill(TileType.FLOOR_1),
    furniture: [],
  };
}

describe('OfficeState handoffs', () => {
  it('a spawn handoff reaches the sub-agent of that tool and then goes', () => {
    const os = new OfficeState(floorLayout());
    os.addAgent(1, undefined, undefined, undefined, true);
    const target: HandoffTarget = { parentId: 1, parentToolId: 'toolu_r' };
    os.addHandoff(1, target);
    expect(os.handoffPapers(false)).toEqual([]); // no sub-agent yet: waits
    const sub = os.characters.get(os.addSubagent(1, 'toolu_r'))!;
    sub.matrixEffect = null; // materialized
    os.update(0.1);
    expect(os.handoffPapers(false)).toHaveLength(1);
    os.update(HANDOFF_DURATION_SEC);
    expect(os.handoffs).toEqual([]);
    expect(os.handoffPapers(false)).toEqual([]);
  });

  it('drops a handoff whose sender is gone', () => {
    const os = new OfficeState(floorLayout());
    os.addAgent(2, undefined, undefined, undefined, true);
    os.addHandoff(1, 2);
    os.update(0.1);
    expect(os.handoffs).toEqual([]);
  });
});
