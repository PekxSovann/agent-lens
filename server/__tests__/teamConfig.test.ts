import { describe, expect, it } from 'vitest';

import {
  agentNameFromMarkdown,
  guessRole,
  parseTeamConfig,
  resolveTeamRole,
} from '../../core/src/teamConfig.js';

const backend = {
  id: 'backend',
  name: 'Backend',
  color: '#0072B2',
  members: ['backend-dev', 'code-reviewer'],
  areas: ['Backend room'],
};

describe('parseTeamConfig', () => {
  it('keeps a good config, lower-cases colours and ignores unknown fields', () => {
    const { config, problems } = parseTeamConfig({
      version: 1,
      teams: [{ ...backend, extra: true }],
      roles: { 'code-reviewer': 'reviewer' },
      leadTeam: 'backend',
      somethingNew: 42,
    });
    expect(problems).toEqual([]);
    expect(config).toEqual({
      version: 1,
      teams: [{ ...backend, color: '#0072b2' }],
      roles: { 'code-reviewer': 'reviewer' },
      leadTeam: 'backend',
    });
  });

  it('reports bad entries and keeps the good ones', () => {
    const { config, problems } = parseTeamConfig({
      version: 1,
      teams: [
        backend,
        { ...backend, name: 'Again' }, // duplicate id
        { id: 'fe', name: 'Frontend', color: 'blue', members: [] },
        { id: 'qa', name: 'QA', color: '#009e73', members: 'tester' },
        'nope',
        { id: 'sec', name: 'Security', color: '#d55e00' }, // members/areas default to []
      ],
      roles: { 'backend-dev': 'wizard', explorer: 'explorer', '': 'builder' },
      leadTeam: 'ghost',
    });
    expect(config.teams.map((t) => t.id)).toEqual(['backend', 'sec']);
    expect(config.teams[1]).toMatchObject({ members: [], areas: [] });
    expect(config.roles).toEqual({ explorer: 'explorer' });
    expect(config.leadTeam).toBeUndefined();
    expect(problems).toHaveLength(7);
    expect(problems.join('\n')).toMatch(/duplicate id "backend"/);
    expect(problems.join('\n')).toMatch(/Frontend.*colour is not #rrggbb/);
    expect(problems.join('\n')).toMatch(/QA.*"members" is not a list/);
    expect(problems.join('\n')).toMatch(/"wizard" is not one of/);
    expect(problems.join('\n')).toMatch(/"leadTeam" "ghost"/);
  });

  it('never throws on junk, and refuses other versions', () => {
    for (const raw of [null, 'x', 3, [], { version: 2, teams: [backend] }, {}]) {
      const { config, problems } = parseTeamConfig(raw);
      expect(config.teams).toEqual([]);
      expect(problems).toHaveLength(1);
    }
    expect(parseTeamConfig({ version: 1, teams: {}, roles: [] }).problems).toEqual([
      '"teams" is not a list.',
      '"roles" is not an object.',
    ]);
  });
});

describe('guessRole', () => {
  it.each([
    ['Explore', 'explorer'],
    ['code-reviewer', 'reviewer'],
    ['design-critic', 'reviewer'],
    ['auditor', 'reviewer'],
    ['unit-tester', 'tester'],
    ['qa-bot', 'tester'],
    ['security-scanner', 'security'],
    ['clarifier', 'clarifier'],
    ['deep-thinker', 'clarifier'],
    ['Plan', 'clarifier'],
    ['backend-dev', 'builder'],
    ['general-purpose', 'builder'],
  ])('%s → %s', (name, role) => {
    expect(guessRole(name)).toBe(role);
  });
});

describe('resolveTeamRole', () => {
  const { config } = parseTeamConfig({
    version: 1,
    teams: [backend, { id: 'leads', name: 'Leads', color: '#cc79a7', members: [], areas: [] }],
    roles: { 'Backend-Dev': 'tester' },
    leadTeam: 'leads',
  });

  it('the main agent is always lead, in leadTeam', () => {
    expect(resolveTeamRole(config, { isMain: true, name: 'code-reviewer' })).toEqual({
      role: 'lead',
      team: config.teams[1],
    });
  });

  it('a member gets its team, its configured role (any case) or the guess', () => {
    expect(resolveTeamRole(config, { isMain: false, name: 'backend-dev' })).toEqual({
      role: 'tester',
      team: config.teams[0],
    });
    expect(resolveTeamRole(config, { isMain: false, name: 'CODE-REVIEWER' })).toEqual({
      role: 'reviewer',
      team: config.teams[0],
    });
  });

  it('an unlisted or unnamed agent has no team', () => {
    expect(resolveTeamRole(config, { isMain: false, name: 'Explore' })).toEqual({
      role: 'explorer',
      team: undefined,
    });
    expect(resolveTeamRole(config, { isMain: false })).toEqual({ role: 'builder' });
  });
});

describe('agentNameFromMarkdown', () => {
  it('reads the frontmatter name, quoted or not', () => {
    expect(agentNameFromMarkdown('---\nname: backend-dev\ndescription: x\n---\nBody')).toBe(
      'backend-dev',
    );
    expect(agentNameFromMarkdown('---\r\ndescription: x\r\nname: "code-reviewer"\r\n---\r\n')).toBe(
      'code-reviewer',
    );
  });

  it('ignores files without frontmatter or name', () => {
    expect(agentNameFromMarkdown('name: not-frontmatter')).toBeUndefined();
    expect(agentNameFromMarkdown('---\ndescription: x\n---\n')).toBeUndefined();
    expect(agentNameFromMarkdown('---\nname:\n---\n')).toBeUndefined();
  });
});
