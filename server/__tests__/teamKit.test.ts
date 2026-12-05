import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { agentNameFromMarkdown, parseTeamConfig } from '../../core/src/teamConfig.js';
import { installTeamKit, TEAM_KIT_AGENTS, TEAM_KIT_CONFIG } from '../src/teamKit.js';

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'team-kit-'));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('installTeamKit', () => {
  it('writes every agent, the rule and a valid config that places each agent in a team', () => {
    const { written, kept } = installTeamKit(root);
    expect(kept).toEqual([]);
    expect(written).toHaveLength(TEAM_KIT_AGENTS.length + 2);
    for (const a of TEAM_KIT_AGENTS) {
      const text = fs.readFileSync(path.join(root, '.claude/agents', `${a.name}.md`), 'utf8');
      expect(agentNameFromMarkdown(text)).toBe(a.name);
    }
    const raw = JSON.parse(fs.readFileSync(path.join(root, 'agentoffice.config.json'), 'utf8'));
    const { config, problems } = parseTeamConfig(raw);
    expect(problems).toEqual([]);
    expect(config.teams).toHaveLength(TEAM_KIT_CONFIG.teams.length);
    for (const a of TEAM_KIT_AGENTS) {
      expect(config.teams.some((t) => t.members.includes(a.name))).toBe(true);
    }
    expect(fs.existsSync(path.join(root, '.claude/rules/agent-office-team.md'))).toBe(true);
    // Thinkers and reviewers can't edit files.
    const reviewer = fs.readFileSync(path.join(root, '.claude/agents/code-reviewer.md'), 'utf8');
    expect(reviewer).toMatch(/^tools: Read, Grep, Glob, Bash$/m);
    expect(fs.readFileSync(path.join(root, '.claude/agents/thinker.md'), 'utf8')).toMatch(
      /^tools: Read, Grep, Glob$/m,
    );
  });

  it("never changes the owner's files", () => {
    fs.mkdirSync(path.join(root, '.claude/agents'), { recursive: true });
    fs.writeFileSync(path.join(root, '.claude/agents/thinker.md'), 'mine');
    fs.writeFileSync(path.join(root, 'agentoffice.config.json'), '{"mine":true}');
    const { kept } = installTeamKit(root);
    expect(kept.map((f) => path.relative(root, f)).sort()).toEqual([
      '.claude/agents/thinker.md',
      'agentoffice.config.json',
    ]);
    expect(fs.readFileSync(path.join(root, '.claude/agents/thinker.md'), 'utf8')).toBe('mine');
    expect(fs.readFileSync(path.join(root, 'agentoffice.config.json'), 'utf8')).toBe(
      '{"mine":true}',
    );
    // A second run adds nothing.
    expect(installTeamKit(root).written).toEqual([]);
  });

  it('refuses a symlinked folder and never writes through a symlinked file', () => {
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'team-kit-target-'));
    try {
      fs.symlinkSync(elsewhere, path.join(root, '.claude'));
      expect(() => installTeamKit(root)).toThrow(/symlink/);
      expect(fs.readdirSync(elsewhere)).toEqual([]);

      fs.unlinkSync(path.join(root, '.claude'));
      const target = path.join(elsewhere, 'victim.json');
      fs.symlinkSync(target, path.join(root, 'agentoffice.config.json'));
      installTeamKit(root);
      expect(fs.existsSync(target)).toBe(false);
    } finally {
      fs.rmSync(elsewhere, { recursive: true, force: true });
    }
  });
});
