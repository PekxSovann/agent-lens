import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { AgentBadge, TeamSetup } from '../../core/src/messages.js';
import { createAgentState } from '../src/agentState.js';
import { AgentStateStore } from '../src/agentStateStore.js';
import { handleClientMessage } from '../src/clientMessageHandler.js';
import { removeUserDirectory, saveUserDirectory } from '../src/directories.js';
import { OfficeTeams, readSmallFile } from '../src/officeTeams.js';
import { claudeProvider } from '../src/providers/hook/claude/claude.js';

const config = {
  version: 1,
  teams: [
    {
      id: 'backend',
      name: 'Backend',
      color: '#0072b2',
      members: ['backend-dev', 'code-reviewer'],
      areas: ['Backend room'],
    },
  ],
  roles: {},
};

let dir: string;
let store: AgentStateStore;
let teams: OfficeTeams;
let sent: Record<string, unknown>[];

function addMainAgent(id = 1) {
  const projectDir = claudeProvider.getSessionDirs!(dir)[0];
  store.set(
    id,
    createAgentState({
      id,
      sessionId: `s${id}`,
      isExternal: true,
      projectDir,
      jsonlFile: path.join(projectDir, `s${id}.jsonl`),
      directoryName: 'elsewhere', // matched by its transcript folder, not its name
    }),
  );
}

const badges = () => sent.filter((m) => m.type === 'agentBadge') as unknown as AgentBadge[];

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'office-teams-')));
  fs.mkdirSync(path.join(dir, '.claude', 'agents'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, '.claude', 'agents', 'backend-dev.md'),
    '---\nname: backend-dev\n---\n',
  );
  fs.writeFileSync(path.join(dir, 'agentoffice.config.json'), JSON.stringify(config));
  // A user Directory: the ones the Teams panel lists (a hidden start directory isn't).
  expect(saveUserDirectory({ name: 'proj', path: dir }).ok).toBe(true);
  store = new AgentStateStore();
  teams = new OfficeTeams(store, () => [], claudeProvider);
  sent = [];
  store.on('broadcast', (m) => sent.push(m));
});

afterEach(() => {
  teams.dispose();
  removeUserDirectory(dir);
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('OfficeTeams badges', () => {
  it('the main agent is lead with no team, announced on agentAdded', () => {
    addMainAgent();
    expect(badges()).toEqual([{ type: 'agentBadge', id: 1, role: 'lead' }]);
  });

  it('a SubagentStart of a member type gets its team and guessed role', () => {
    addMainAgent();
    store.broadcast({
      type: 'subagentToolStart',
      id: 1,
      parentToolId: 'toolu_1',
      toolId: 'hook-sub-backend-dev-1',
      status: 'Subtask: backend-dev',
      agentType: 'backend-dev',
    });
    expect(badges().at(-1)).toEqual({
      type: 'agentBadge',
      id: 1,
      parentToolId: 'toolu_1',
      role: 'builder',
      team: config.teams[0],
      agentType: 'backend-dev',
    });
    // Re-sent on connect, and dropped once the sub-agent is cleared.
    expect(teams.badges()).toHaveLength(2);
    store.broadcast({ type: 'subagentClear', id: 1, parentToolId: 'toolu_1' });
    expect(teams.badges()).toHaveLength(1);
  });

  it('a SubagentStart of a type outside the config carries its own type', () => {
    addMainAgent();
    store.broadcast({
      type: 'subagentToolStart',
      id: 1,
      parentToolId: 'toolu_2',
      toolId: 'hook-sub-explorer-1',
      status: 'Subtask: explorer',
      agentType: 'explorer',
    });
    const badge = badges().at(-1)!;
    expect(badge).toMatchObject({ id: 1, parentToolId: 'toolu_2', agentType: 'explorer' });
    expect(badge.team).toBeUndefined();
  });

  it('a teammate is matched by its name', () => {
    addMainAgent();
    const projectDir = claudeProvider.getSessionDirs!(dir)[0];
    store.set(
      2,
      createAgentState({
        id: 2,
        sessionId: 's2',
        isExternal: true,
        projectDir,
        jsonlFile: path.join(projectDir, 's2.jsonl'),
        agentName: 'code-reviewer',
        leadAgentId: 1,
      }),
    );
    expect(badges().at(-1)).toMatchObject({ id: 2, role: 'reviewer', team: { name: 'Backend' } });
  });

  it('team names go through the broadcast redaction pass', () => {
    const secret = 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8';
    const raw = { ...config, teams: [{ ...config.teams[0], name: secret.slice(0, 40) }] };
    fs.writeFileSync(path.join(dir, 'agentoffice.config.json'), JSON.stringify(raw));
    teams.dispose();
    teams = new OfficeTeams(store, () => [], claudeProvider);
    addMainAgent();
    store.broadcast({
      type: 'subagentToolStart',
      id: 1,
      parentToolId: 't',
      toolId: 'x',
      status: 's',
      agentType: 'backend-dev',
    });
    expect(JSON.stringify(badges())).not.toContain(secret.slice(0, 40));
  });
});

describe('Teams panel messages', () => {
  const ask = (msg: Record<string, unknown>, privileged = true) => {
    const replies: Record<string, unknown>[] = [];
    handleClientMessage(msg, (m) => replies.push(m), {
      store,
      cache: null,
      privileged,
      allowControl: false, // setup is allowed with control off
      officeTeams: teams,
    });
    return replies as unknown as TeamSetup[];
  };
  const file = () => path.join(dir, 'agentoffice.config.json');

  it('lists the Directory, its config and the candidates from .claude/agents', () => {
    const [setup] = ask({ type: 'requestTeamSetup' });
    expect(setup.directoryPath).toBe(dir);
    expect(setup.config.teams[0].name).toBe('Backend');
    expect(setup.candidates).toEqual(['backend-dev', 'code-reviewer']);
  });

  it('saves pretty JSON to the known Directory, even with control off', () => {
    const next = { ...config, leadTeam: 'backend', roles: { 'backend-dev': 'tester' } };
    const [reply] = ask({ type: 'saveTeamConfig', directoryPath: dir + '/', config: next });
    expect(reply).toMatchObject({ type: 'teamSetup', saved: true });
    expect(fs.readFileSync(file(), 'utf-8')).toBe(JSON.stringify(next, null, 2));
  });

  it('refuses tokenless clients', () => {
    expect(ask({ type: 'requestTeamSetup' }, false)).toEqual([]);
    expect(ask({ type: 'saveTeamConfig', directoryPath: dir, config }, false)).toEqual([]);
    expect(JSON.parse(fs.readFileSync(file(), 'utf-8'))).toEqual(config);
  });

  it('never writes outside a known Directory', () => {
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'not-a-directory-'));
    const [reply] = ask({ type: 'saveTeamConfig', directoryPath: other, config });
    expect(reply.error).toMatch(/Not a known Directory/);
    expect(fs.existsSync(path.join(other, 'agentoffice.config.json'))).toBe(false);
    fs.rmSync(other, { recursive: true, force: true });
  });

  it('refuses an invalid config and keeps the file', () => {
    const bad = { ...config, teams: [{ ...config.teams[0], color: 'red' }] };
    const [reply] = ask({ type: 'saveTeamConfig', directoryPath: dir, config: bad });
    expect(reply.error).toMatch(/colour is not #rrggbb/);
    expect(reply.saved).toBeUndefined();
    expect(JSON.parse(fs.readFileSync(file(), 'utf-8'))).toEqual(config);
  });

  it('a save re-sends the badges with the new teams', () => {
    addMainAgent();
    const next = { ...config, leadTeam: 'backend' };
    ask({ type: 'saveTeamConfig', directoryPath: dir, config: next });
    expect(badges().at(-1)).toMatchObject({ id: 1, role: 'lead', team: { name: 'Backend' } });
  });
});

describe('Teams panel file safety', () => {
  const save = (directoryPath = dir, next: unknown = config) => {
    const replies: Record<string, unknown>[] = [];
    handleClientMessage(
      { type: 'saveTeamConfig', directoryPath, config: next },
      (m) => replies.push(m),
      { store, cache: null, privileged: true, officeTeams: teams },
    );
    return replies[0] as unknown as TeamSetup;
  };
  const victim = () => {
    const file = path.join(dir, '..', `victim-${path.basename(dir)}.txt`);
    fs.writeFileSync(file, 'precious');
    return file;
  };

  it('a planted agentoffice.config.json.tmp link is never written through', () => {
    const target = victim();
    fs.symlinkSync(target, path.join(dir, 'agentoffice.config.json.tmp'));
    expect(save()).toMatchObject({ saved: true });
    expect(fs.readFileSync(target, 'utf-8')).toBe('precious');
    fs.rmSync(target);
  });

  it('refuses to write when agentoffice.config.json is a link', () => {
    const target = victim();
    fs.rmSync(path.join(dir, 'agentoffice.config.json'));
    fs.symlinkSync(target, path.join(dir, 'agentoffice.config.json'));
    expect(save().error).toMatch(/link or not a file/);
    expect(fs.readFileSync(target, 'utf-8')).toBe('precious');
    fs.rmSync(target);
  });

  it('refuses a Directory with neither .git nor .claude', () => {
    const plain = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'plain-dir-')));
    saveUserDirectory({ name: 'plain', path: plain });
    expect(save(plain).error).toMatch(/not a project/);
    expect(fs.existsSync(path.join(plain, 'agentoffice.config.json'))).toBe(false);
    fs.mkdirSync(path.join(plain, '.git'));
    expect(save(plain)).toMatchObject({ saved: true });
    removeUserDirectory(plain);
    fs.rmSync(plain, { recursive: true, force: true });
  });

  it('does not list a start directory the drawer hides', () => {
    const hidden = new OfficeTeams(
      store,
      () => [{ name: 'start', path: os.tmpdir() }],
      claudeProvider,
    );
    const replies: Record<string, unknown>[] = [];
    handleClientMessage({ type: 'requestTeamSetup' }, (m) => replies.push(m), {
      store,
      cache: null,
      privileged: true,
      officeTeams: hidden,
    });
    const paths = (replies[0] as unknown as TeamSetup).directories.map((d) => d.path);
    expect(paths).toEqual([dir]);
    hidden.dispose();
  });
});

describe('readSmallFile', () => {
  it('reads a small regular file and reports a missing one as nothing', () => {
    expect(readSmallFile(path.join(dir, 'agentoffice.config.json')).text).toContain('Backend');
    expect(readSmallFile(path.join(dir, 'missing.json'))).toEqual({});
  });

  it('never reads links, devices or big files', () => {
    const link = path.join(dir, 'link.json');
    fs.symlinkSync(path.join(dir, 'agentoffice.config.json'), link);
    expect(readSmallFile(link).problem).toMatch(/link/);
    const big = path.join(dir, 'big.json');
    fs.writeFileSync(big, 'x'.repeat(64 * 1024 + 1));
    expect(readSmallFile(big).problem).toMatch(/64 KB/);
    if (process.platform !== 'win32') {
      expect(readSmallFile('/dev/zero').problem).toMatch(/not a regular file/);
    }
  });

  it('a config linked to /dev/zero is a problem, not a hang', () => {
    fs.rmSync(path.join(dir, 'agentoffice.config.json'));
    fs.symlinkSync('/dev/zero', path.join(dir, 'agentoffice.config.json'));
    teams.dispose();
    teams = new OfficeTeams(store, () => [], claudeProvider);
    const replies: Record<string, unknown>[] = [];
    handleClientMessage({ type: 'requestTeamSetup' }, (m) => replies.push(m), {
      store,
      cache: null,
      privileged: true,
      officeTeams: teams,
    });
    const setup = replies[0] as unknown as TeamSetup;
    expect(setup.config.teams).toEqual([]);
    expect(setup.problems[0]).toMatch(/link/);
  });
});
