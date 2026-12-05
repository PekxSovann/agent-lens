import { describe, expect, it } from 'vitest';

import { redact, REDACT_MAX_CHARS, redactDeep } from '../../core/src/redact.js';

// Every secret below is FAKE: pattern-valid, obviously made up (EXAMPLE / FAKE /
// repeated characters). This file is allowlisted in .gitleaks.toml.
const FAKE = {
  anthropic: 'sk-ant-api03-FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE-EXAMPLE',
  openai: 'sk-proj-FAKE0000000000000000000000EXAMPLE',
  ghp: 'ghp_FAKE0000000000000000000000000000EXAMPLE',
  gho: 'gho_FAKE0000000000000000000000000000EXAMPLE',
  ghs: 'ghs_FAKE0000000000000000000000000000EXAMPLE',
  githubPat: 'github_pat_11FAKE0000000000000000_EXAMPLEEXAMPLEEXAMPLE',
  aws: 'AKIAIOSFODNN7EXAMPLE',
  // Joined at runtime so secret scanners don't flag this fake.
  slack: ['xoxb', '000000000000', '0000000000000', 'FAKEFAKEFAKEFAKE'].join('-'),
  jwt: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJGQUtFIn0.FAKEsignatureEXAMPLE123',
};

describe('redact: known secret shapes', () => {
  it.each(Object.entries(FAKE))('removes a %s token', (_name, secret) => {
    const out = redact(`curl -s https://api.example.com --data x ${secret} done`);
    expect(out).not.toContain(secret);
    expect(out).toContain('[redacted]');
    expect(out).toContain('done');
  });

  it('removes a PEM private key block', () => {
    const pem =
      '-----BEGIN RSA PRIVATE KEY-----\nMIIFAKEFAKEFAKE\nEXAMPLEEXAMPLE\n-----END RSA PRIVATE KEY-----';
    expect(redact(`key:\n${pem}\nafter`)).toBe('key:\n[redacted]\nafter');
  });

  it('removes an unterminated PEM block to the end', () => {
    expect(redact('-----BEGIN PRIVATE KEY-----\nMIIFAKE')).toBe('[redacted]');
  });

  it('keeps the scheme on a Bearer header', () => {
    expect(redact('curl -H "Authorization: Bearer FAKEtoken1234567890"')).toBe(
      'curl -H "Authorization: Bearer [redacted]"',
    );
  });

  it('removes URL credentials but keeps the host', () => {
    expect(redact('git clone https://user:FAKEpass@github.com/o/r.git')).toBe(
      'git clone https://[redacted]@github.com/o/r.git',
    );
    expect(redact('psql postgres://admin:FAKEpw@db.local:5432/app')).toBe(
      'psql postgres://[redacted]@db.local:5432/app',
    );
  });
});

describe('redact: named values', () => {
  it.each([
    ['export GITHUB_TOKEN=FAKEvalue123', 'export GITHUB_TOKEN=[redacted]'],
    ['DB_PASSWORD="FAKE pass" npm start', 'DB_PASSWORD=[redacted] npm start'],
    ['API_KEY=FAKE1 MY_SECRET=FAKE2 run', 'API_KEY=[redacted] MY_SECRET=[redacted] run'],
    ['AWS_SECRET_ACCESS_KEY=FAKEFAKE', 'AWS_SECRET_ACCESS_KEY=[redacted]'],
    ['mysql -u root --password FAKEpw', 'mysql -u root --password [redacted]'],
    ['tool --api-key=FAKEkey --verbose', 'tool --api-key=[redacted] --verbose'],
    ['token: FAKEvalue', 'token: [redacted]'],
    ['{"apiKey": "FAKEvalue"}', '{"apiKey": [redacted]}'],
    ['https://x.example/cb?api_key=FAKE&page=2', 'https://x.example/cb?api_key=[redacted]&page=2'],
    ['passwd=FAKE', 'passwd=[redacted]'],
  ])('%s', (input, expected) => {
    expect(redact(input)).toBe(expected);
  });
});

describe('redact: leaves ordinary text alone', () => {
  it.each([
    'npm test',
    'Running: npm run build && npm run lint',
    'Reading src/keys/tokenStore.ts',
    'git checkout 3f2a9c1e8b7d6a5f4e3d2c1b0a9f8e7d6c5b4a3f',
    'git log --oneline -5',
    'git push origin main',
    'claude --max-tokens 4096',
    'max_tokens=4096',
    'keyboard: true',
    'Subtask: review the auth flow',
    'ls -la ~/.ssh',
    'https://github.com/pixel-agents-hq/pixel-agents/pull/42',
    'task-runner --skip-tests',
    '/Users/me/projects/secret-santa/README.md',
  ])('%s', (input) => {
    expect(redact(input)).toBe(input);
  });
});

describe('redact: length cap', () => {
  it('truncates a string over the cap', () => {
    const out = redact('a'.repeat(REDACT_MAX_CHARS + 500));
    expect(out.startsWith('a'.repeat(REDACT_MAX_CHARS))).toBe(true);
    expect(out.length).toBeLessThan(REDACT_MAX_CHARS + 20);
    expect(out.endsWith('[truncated]')).toBe(true);
  });

  it('redacts a secret before cutting, so a split secret never leaks', () => {
    const text = 'x'.repeat(REDACT_MAX_CHARS - 10) + ' ' + FAKE.anthropic;
    expect(redact(text)).not.toContain('sk-ant');
  });
});

describe('redactDeep', () => {
  it('redacts nested strings and keeps other values', () => {
    const msg = {
      type: 'agentToolStart',
      id: 3,
      status: `Running: export TOKEN=FAKE1`,
      nested: { list: [FAKE.ghp, 7, null, true] },
    };
    expect(redactDeep(msg)).toEqual({
      type: 'agentToolStart',
      id: 3,
      status: 'Running: export TOKEN=[redacted]',
      nested: { list: ['[redacted]', 7, null, true] },
    });
    // A copy: the caller's object is untouched.
    expect(msg.nested.list[0]).toBe(FAKE.ghp);
  });

  it('keeps words that merely contain "key"', () => {
    expect(redact('echo hotkey=ctrl')).toBe('echo hotkey=ctrl');
    expect(redact('git checkout monkey: x')).toBe('git checkout monkey: x');
  });

  it('stays fast on long adversarial input (no ReDoS)', () => {
    for (const blob of ['key-'.repeat(25_000), 'token_'.repeat(20_000), 'ab12'.repeat(50_000)]) {
      const start = performance.now();
      const out = redact(blob);
      expect(performance.now() - start).toBeLessThan(500);
      expect(out.endsWith('…[truncated]')).toBe(true);
    }
  });
});
