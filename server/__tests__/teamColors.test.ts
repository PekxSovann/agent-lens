import { describe, expect, it } from 'vitest';

import {
  checkTeamColors,
  colorDistances,
  contrast,
  SUGGESTED_TEAM_COLORS,
} from '../../core/src/teamColors.js';

const BGS = [
  { name: 'dark office', color: '#1E1E2E' },
  { name: 'light panel', color: '#F2F2F2' },
];

describe('teamColors', () => {
  it('computes WCAG contrast', () => {
    expect(contrast('#000000', '#FFFFFF')).toBeCloseTo(21, 1);
    expect(contrast('#777777', '#777777')).toBeCloseTo(1, 5);
  });

  it('accepts the suggested palette as-is', () => {
    const teams = SUGGESTED_TEAM_COLORS.map((color, i) => ({ id: `t${i}`, name: `T${i}`, color }));
    const { warnings } = checkTeamColors(teams, BGS);
    expect(warnings.filter((w) => w.kind !== 'low-contrast')).toEqual([]);
  });

  it('flags near-identical colours and suggests a safe one', () => {
    const { warnings, suggestions } = checkTeamColors(
      [
        { id: 'a', name: 'Backend', color: '#0072B2' },
        { id: 'b', name: 'Frontend', color: '#0074B4' },
      ],
      BGS,
    );
    expect(warnings).toContainEqual(expect.objectContaining({ teamId: 'b', kind: 'too-close' }));
    expect(suggestions.b).toBeDefined();
    expect(colorDistances(suggestions.b, '#0072B2').normal).toBeGreaterThan(0.1);
  });

  it('flags red/green pairs that only colour-blind people confuse', () => {
    const { warnings } = checkTeamColors(
      [
        { id: 'a', name: 'Ops', color: '#D62728' },
        { id: 'b', name: 'QA', color: '#7F7F00' },
      ],
      BGS,
    );
    expect(warnings.map((w) => w.kind)).toContain('too-close-cvd');
  });

  it('flags low contrast on a background and invalid colours', () => {
    const { warnings } = checkTeamColors(
      [
        { id: 'a', name: 'Ghost', color: '#202030' },
        { id: 'b', name: 'Typo', color: 'blue' },
      ],
      BGS,
    );
    expect(warnings).toContainEqual(expect.objectContaining({ teamId: 'a', kind: 'low-contrast' }));
    expect(warnings).toContainEqual(expect.objectContaining({ teamId: 'b', kind: 'invalid' }));
  });
});
