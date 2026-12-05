import { describe, expect, it } from 'vitest';

import { FOLLOW_WORK_DWELL_MS } from '../src/constants.js';
import { OfficeState } from '../src/office/engine/officeState.js';
import { TileType } from '../src/office/types.js';

function office(): OfficeState {
  const cols = 6;
  const rows = 3;
  const os = new OfficeState({
    version: 1,
    cols,
    rows,
    tiles: new Array<TileType>(cols * rows).fill(TileType.FLOOR_1),
    furniture: [],
  });
  os.addAgent(1, undefined, undefined, undefined, true);
  os.addAgent(2, undefined, undefined, undefined, true);
  return os;
}

describe('follow the work', () => {
  it('does nothing while off', () => {
    const os = office();
    os.noteWork(1, 0);
    expect(os.cameraFollowId).toBeNull();
  });

  it('moves to whoever starts work, at most once per dwell time', () => {
    const os = office();
    os.setFollowWork(true);
    os.noteWork(1, 1000);
    expect(os.cameraFollowId).toBe(1);
    os.noteWork(2, 1000 + FOLLOW_WORK_DWELL_MS - 1);
    expect(os.cameraFollowId).toBe(1);
    os.noteWork(2, 1000 + FOLLOW_WORK_DWELL_MS);
    expect(os.cameraFollowId).toBe(2);
    os.noteWork(99, 1e9); // no such character
    expect(os.cameraFollowId).toBe(2);
  });

  it('leaves the camera on an agent the user selected', () => {
    const os = office();
    os.setFollowWork(true);
    os.selectAndFollow(1);
    os.noteWork(2, 1e9);
    expect(os.cameraFollowId).toBe(1);
  });

  it('a manual pan turns it off and says so', () => {
    const os = office();
    let told = 0;
    os.onFollowWorkOff = () => told++;
    os.setFollowWork(true);
    os.noteWork(1, 0);
    os.breakCameraFollow();
    expect(os.followWork).toBe(false);
    expect(told).toBe(1);
    os.noteWork(2, 1e9);
    expect(os.cameraFollowId).toBeNull();
  });
});
