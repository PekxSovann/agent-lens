import { describe, expect, it } from 'vitest';

import { EVIDENCE_MAX_CHARS, parseVerdict } from '../src/reviewVerdict.js';

describe('parseVerdict', () => {
  it('reads a PASS with its evidence on the same line', () => {
    expect(parseVerdict('Looked at it.\nVERDICT: PASS all 12 tests green')).toEqual({
      verdict: 'pass',
      evidence: 'all 12 tests green',
    });
  });

  it('reads a FAIL with the evidence on the next non-empty line', () => {
    expect(parseVerdict('Review done.\nVERDICT: FAIL\n\nmissing test for empty list')).toEqual({
      verdict: 'fail',
      evidence: 'missing test for empty list',
    });
  });

  it('is case-insensitive and allows markdown around the line', () => {
    expect(parseVerdict('**Verdict:** fail - no input validation')).toEqual({
      verdict: 'fail',
      evidence: 'no input validation',
    });
    expect(parseVerdict('verdict: pass')).toEqual({ verdict: 'pass' });
  });

  it('gives null without a verdict line', () => {
    expect(parseVerdict('Looks good to me, ship it.')).toBeNull();
    expect(parseVerdict('The verdict is up to you')).toBeNull();
    expect(parseVerdict('')).toBeNull();
  });

  it('the last verdict line wins', () => {
    expect(
      parseVerdict('VERDICT: FAIL first pass broke\nfixed it\nVERDICT: PASS after the fix'),
    ).toEqual({ verdict: 'pass', evidence: 'after the fix' });
  });

  it('redacts a secret in the evidence', () => {
    const v = parseVerdict(
      'VERDICT: FAIL leaked GITHUB_TOKEN=ghp_FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE1 in config',
    );
    expect(v?.verdict).toBe('fail');
    expect(v?.evidence).not.toContain('ghp_FAKE');
    expect(v?.evidence).toContain('[redacted]');
  });

  it('cuts long evidence', () => {
    const v = parseVerdict(`VERDICT: FAIL ${'x'.repeat(500)}`);
    expect(v?.evidence?.length).toBe(EVIDENCE_MAX_CHARS);
    expect(v?.evidence?.endsWith('…')).toBe(true);
  });
});
