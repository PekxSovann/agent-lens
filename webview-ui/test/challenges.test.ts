import { describe, expect, it } from 'vitest';

import {
  dropStampsOf,
  type ReviewStamp,
  roundsFor,
  roundText,
  roundWarns,
  STAMP_VISIBLE_MS,
  stampFor,
  stampLabel,
  stampOf,
  stampText,
} from '../src/office/challenges.js';

const stamp = (over: Partial<ReviewStamp>): ReviewStamp => ({
  verdict: 'fail',
  at: 1,
  until: 2,
  ...over,
});

describe('stampFor', () => {
  const stamps = {
    '3': stamp({ verdict: 'pass', at: 5 }),
    '1:toolu_a': stamp({ at: 1, reviewer: 'code-reviewer' }),
    '1:toolu_b': stamp({ at: 2, reviewer: 'code-reviewer', evidence: 'missing test' }),
  };
  it("an agent's own stamp", () => {
    expect(stampFor('3', stamps, new Set())?.verdict).toBe('pass');
  });
  it("a lead shows its newest gone reviewer sub-agent's stamp", () => {
    expect(stampFor('1', stamps, new Set())?.evidence).toBe('missing test');
  });
  it("a live sub-agent keeps its stamp; the lead doesn't repeat it", () => {
    expect(stampFor('1', stamps, new Set(['1:toolu_b']))?.at).toBe(1);
    expect(stampFor('1:toolu_b', stamps, new Set(['1:toolu_b']))?.at).toBe(2);
  });
});

describe('stamp and round texts', () => {
  it('say the verdict with an icon and a word, and the evidence in full', () => {
    expect(stampText({ verdict: 'pass' })).toBe('✓ PASS');
    expect(stampText({ verdict: 'fail' })).toBe('✗ FAIL');
    expect(
      stampLabel({ verdict: 'fail', reviewer: 'code-reviewer', evidence: 'missing test' }),
    ).toBe('Review failed from code-reviewer: missing test');
  });
  it('warn above 2 rounds, in words', () => {
    expect(roundText({ reviewer: 'r', count: 2 })).toBe('Review round 2');
    expect(roundWarns({ reviewer: 'r', count: 2 })).toBe(false);
    expect(roundText({ reviewer: 'r', count: 3 })).toBe('Review round 3 (over 2 rounds)');
  });
  it("lists a lead's rounds, highest first", () => {
    expect(roundsFor(1, { 1: { a: 1, b: 3 } })).toEqual([
      { reviewer: 'b', count: 3 },
      { reviewer: 'a', count: 1 },
    ]);
    expect(roundsFor(2, {})).toEqual([]);
  });
});

describe('stampOf', () => {
  const msg = { type: 'reviewVerdict' as const, id: 3, verdict: 'fail' as const, at: 5000 };
  it('times the stamp from the server, so a replay of an old verdict shows nothing', () => {
    expect(stampOf(msg, undefined).until).toBe(5000 + STAMP_VISIBLE_MS);
  });
  it("is the reviewer's own only without a sub-agent and under its own name", () => {
    expect(stampOf({ ...msg, reviewer: 'code-reviewer' }, 'code-reviewer').own).toBe(true);
    expect(stampOf({ ...msg, reviewer: 'code-reviewer' }, undefined).own).toBe(false);
    expect(
      stampOf({ ...msg, reviewer: 'code-reviewer', parentToolId: 't' }, 'code-reviewer').own,
    ).toBe(false);
  });
});

describe('dropStampsOf', () => {
  it("drops an agent's and its sub-agents' stamps, and nobody else's", () => {
    const s = stamp({});
    expect(Object.keys(dropStampsOf({ '1': s, '1:t': s, '12': s, '2:t': s }, 1))).toEqual([
      '12',
      '2:t',
    ]);
  });
});
