/**
 * Scenario replays: recorded-style Claude Code hook payloads POSTed to the real hook
 * route of a running standalone server, with the transcript lines the code reads fed
 * through the transcript parser, and every message a tokened office client receives
 * collected and asserted. Wiring mirrors server/src/cli.ts (runtime, teams, ended
 * record, challenges).
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';

import { roundWarns } from '../../webview-ui/src/office/challenges.js';
import { AgentRuntime } from '../src/agentRuntime.js';
import { AgentStateStore } from '../src/agentStateStore.js';
import { Challenges } from '../src/challenges.js';
import { removeUserDirectory, saveUserDirectory } from '../src/directories.js';
import { EndedAgents } from '../src/endedAgents.js';
import { OfficeTeams } from '../src/officeTeams.js';
import { claudeProvider } from '../src/providers/hook/claude/claude.js';
import { PixelAgentsServer } from '../src/server.js';
import { processTranscriptLine, setChallengeListener } from '../src/transcriptParser.js';

type Msg = Record<string, unknown> & { type: string };

const config = {
  version: 1,
  teams: [
    {
      id: 'backend',
      name: 'Backend',
      color: '#0072b2',
      members: ['backend-dev', 'code-reviewer'],
      areas: [],
    },
    { id: 'frontend', name: 'Frontend', color: '#e69f00', members: ['frontend-dev'], areas: [] },
  ],
  roles: {},
};

// Joined at runtime so secret scanners don't flag this fake.
const FAKE_SECRET = ['ghp', 'FAKE0000000000000000000000000000EXAMPLE'].join('_');

let dir: string;
let projectDir: string;
let store: AgentStateStore;
let runtime: AgentRuntime;
let teams: OfficeTeams;
let ended: EndedAgents;
let challenges: Challenges;
let server: PixelAgentsServer;
let port: number;
let token: string;
let socket: WebSocket;
let received: Msg[];

async function until(pred: () => boolean, what: string, ms = 3000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

const ofType = (type: string) => received.filter((m) => m.type === type);
const last = (type: string) => ofType(type).at(-1);

/** POST one hook payload the way dist/hooks/claude-hook.js does. */
async function hook(payload: Record<string, unknown>): Promise<void> {
  const res = await fetch(`http://127.0.0.1:${port}/api/hooks/claude`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(payload),
  });
  expect(res.status).toBe(200);
}

/** A received message count barrier: everything broadcast so far has reached the client. */
async function settle(): Promise<void> {
  const marker = `settle-${Math.random()}`;
  store.broadcast({ type: 'scenarioMarker', marker });
  await until(() => received.some((m) => m.marker === marker), 'marker');
}

const transcript = (sid: string) => path.join(projectDir, `${sid}.jsonl`);

/** A session the office adopts: SessionStart, then a confirming event. */
async function startSession(sid: string): Promise<number> {
  fs.writeFileSync(transcript(sid), '');
  await hook({
    hook_event_name: 'SessionStart',
    session_id: sid,
    source: 'startup',
    transcript_path: transcript(sid),
    cwd: dir,
  });
  await hook({
    hook_event_name: 'Notification',
    session_id: sid,
    notification_type: 'idle_prompt',
    transcript_path: transcript(sid),
    cwd: dir,
  });
  await until(() => ofType('agentCreated').length > 0, 'agentCreated');
  return last('agentCreated')!.id as number;
}

const line = (id: number, record: Record<string, unknown>) =>
  processTranscriptLine(
    id,
    JSON.stringify(record),
    store,
    runtime.waitingTimers,
    runtime.permissionTimers,
  );
const toolUse = (id: string, name: string, input: Record<string, unknown>) => ({
  type: 'assistant',
  message: { content: [{ type: 'tool_use', id, name, input }] },
});
const toolResult = (id: string, content = 'done') => ({
  type: 'user',
  message: { content: [{ type: 'tool_result', tool_use_id: id, content }] },
});

/** The lead spawns a sub-agent (transcript), and Claude fires SubagentStart. */
async function spawn(sid: string, lead: number, toolId: string, agentType: string) {
  line(lead, toolUse(toolId, 'Agent', { subagent_type: agentType, prompt: 'do it' }));
  await hook({ hook_event_name: 'PreToolUse', session_id: sid, tool_name: 'Agent' });
  await hook({ hook_event_name: 'SubagentStart', session_id: sid, agent_type: agentType });
}

async function finish(sid: string, lead: number, toolId: string, agentType: string, last = '') {
  await hook({
    hook_event_name: 'SubagentStop',
    session_id: sid,
    agent_type: agentType,
    last_assistant_message: last,
  });
  line(lead, toolResult(toolId));
}

beforeEach(async () => {
  // HOME is already a fresh temp dir (isolateHome.setup.ts).
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'scenario-')));
  fs.writeFileSync(path.join(dir, 'agentoffice.config.json'), JSON.stringify(config));
  expect(saveUserDirectory({ name: 'proj', path: dir }).ok).toBe(true);
  projectDir = claudeProvider.getSessionDirs!(dir)[0];
  fs.mkdirSync(projectDir, { recursive: true });

  store = new AgentStateStore();
  runtime = new AgentRuntime(store, claudeProvider);
  teams = new OfficeTeams(store, () => [], claudeProvider);
  ended = new EndedAgents(store);
  challenges = new Challenges(store, claudeProvider, (id, name) => teams.roleOf(id, name));
  setChallengeListener(challenges);

  server = new PixelAgentsServer();
  server.onHookEvent((providerId, event) => runtime.handleHookEvent(providerId, event));
  const cfg = await server.start({
    store,
    runtime,
    embedded: false,
    officeTeams: teams,
    endedAgents: ended,
    challenges,
  });
  port = cfg.port;
  token = cfg.token;

  received = [];
  socket = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(token)}`, {
    headers: { Origin: `http://127.0.0.1:${port}` },
  });
  socket.on('message', (data: Buffer) => received.push(JSON.parse(data.toString()) as Msg));
  await new Promise<void>((resolve, reject) => {
    socket.once('open', () => resolve());
    socket.once('error', reject);
  });
  socket.send(JSON.stringify({ type: 'webviewReady' }));
  await until(() => received.some((m) => m.type === 'hooksStatus'), 'handshake');
  // After the handshake, which loads the persisted setting: adopt sessions from hooks.
  runtime.watchAllSessions.current = true;
});

afterEach(() => {
  socket.terminate();
  setChallengeListener(null);
  challenges.dispose();
  ended.dispose();
  teams.dispose();
  runtime.dispose();
  server.stop();
  removeUserDirectory(dir);
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('scenario replays (hook route -> tokened office client)', () => {
  it('1. lead + backend builder and reviewer in a challenge loop', async () => {
    const sid = 'sess-challenge';
    const lead = await startSession(sid);
    await until(() => ofType('agentBadge').length > 0, 'lead badge');
    expect(last('agentBadge')).toEqual({ type: 'agentBadge', id: lead, role: 'lead' });

    const verdicts = ['FAIL', 'FAIL', 'PASS'];
    for (let round = 1; round <= 3; round++) {
      await spawn(sid, lead, `toolu_b${round}`, 'backend-dev');
      await finish(sid, lead, `toolu_b${round}`, 'backend-dev', 'Built it.');
      await spawn(sid, lead, `toolu_r${round}`, 'code-reviewer');
      await finish(
        sid,
        lead,
        `toolu_r${round}`,
        'code-reviewer',
        `Checked the diff.\nVERDICT: ${verdicts[round - 1]} round ${round}: server/src/api.ts:42 ${round < 3 ? 'has no test' : 'tests pass'}`,
      );
    }
    await settle();

    // Badges: each sub-agent gets team Backend with its guessed role.
    const subBadges = ofType('agentBadge').filter((b) => b.parentToolId);
    expect(subBadges.find((b) => b.parentToolId === 'toolu_b1')).toMatchObject({
      id: lead,
      role: 'builder',
      team: { name: 'Backend' },
    });
    expect(subBadges.find((b) => b.parentToolId === 'toolu_r1')).toMatchObject({
      id: lead,
      role: 'reviewer',
      team: { name: 'Backend' },
    });

    // Handoffs: a document to every spawned sub-agent.
    expect(ofType('agentHandoff').map((h) => h.parentToolId)).toEqual([
      'toolu_b1',
      'toolu_r1',
      'toolu_b2',
      'toolu_r2',
      'toolu_b3',
      'toolu_r3',
    ]);

    // Verdicts, stamped on the reviewer's own sub-agent, with evidence.
    const stamps = ofType('reviewVerdict');
    expect(stamps.map((v) => [v.parentToolId, v.verdict])).toEqual([
      ['toolu_r1', 'fail'],
      ['toolu_r2', 'fail'],
      ['toolu_r3', 'pass'],
    ]);
    expect(stamps[0]).toMatchObject({
      reviewer: 'code-reviewer',
      evidence: 'round 1: server/src/api.ts:42 has no test',
    });
    expect(stamps[2].evidence).toBe('round 3: server/src/api.ts:42 tests pass');

    // Review rounds count only the reviewer, to 3: over the office's warning threshold.
    const rounds = ofType('reviewRounds');
    expect(rounds.map((r) => r.count)).toEqual([1, 2, 3]);
    expect(rounds.every((r) => r.reviewer === 'code-reviewer' && r.id === lead)).toBe(true);
    const counts = rounds.map((r) => ({ reviewer: 'code-reviewer', count: r.count as number }));
    expect(counts.map(roundWarns)).toEqual([false, false, true]);

    // The owner's next prompt starts the rounds over.
    line(lead, { type: 'user', message: { content: 'ship it' } });
    await settle();
    expect(last('reviewRounds')).toMatchObject({ count: 0 });
  });

  it('2. parallel sub-agents in different teams: own badges, and each stop clears its own', async () => {
    const sid = 'sess-parallel';
    const lead = await startSession(sid);
    await spawn(sid, lead, 'toolu_be', 'backend-dev');
    await spawn(sid, lead, 'toolu_fe', 'frontend-dev');
    await settle();

    const subBadges = ofType('agentBadge').filter((b) => b.parentToolId);
    expect(subBadges.find((b) => b.parentToolId === 'toolu_be')).toMatchObject({
      role: 'builder',
      team: { name: 'Backend' },
    });
    expect(subBadges.find((b) => b.parentToolId === 'toolu_fe')).toMatchObject({
      team: { name: 'Frontend' },
    });
    // Two sub-agent characters, one per spawn.
    const starts = ofType('subagentToolStart').filter((m) => m.agentType);
    expect(new Set(starts.map((m) => m.parentToolId))).toEqual(new Set(['toolu_be', 'toolu_fe']));

    // The second spawn stops first: only its character goes (matched by agent type).
    // Unique: the spawn's tool_result clears it again (harmless).
    const clears = () => [...new Set(ofType('subagentClear').map((m) => m.parentToolId))];
    await hook({ hook_event_name: 'SubagentStop', session_id: sid, agent_type: 'frontend-dev' });
    await settle();
    expect(clears()).toEqual(['toolu_fe']);
    line(lead, toolResult('toolu_fe'));

    // Two of the same type: the stopped transcript's sidecar names its spawn.
    await spawn(sid, lead, 'toolu_be2', 'backend-dev');
    const sub = path.join(projectDir, sid, 'subagents', 'agent-be2.jsonl');
    fs.mkdirSync(path.dirname(sub), { recursive: true });
    fs.writeFileSync(sub, '');
    fs.writeFileSync(
      sub.replace(/\.jsonl$/, '.meta.json'),
      JSON.stringify({ agentType: 'backend-dev', toolUseId: 'toolu_be2' }),
    );
    await hook({
      hook_event_name: 'SubagentStop',
      session_id: sid,
      agent_type: 'backend-dev',
      agent_transcript_path: sub,
    });
    await settle();
    expect(clears()).toEqual(['toolu_fe', 'toolu_be2']);
    // The first spawn's character is still there until it stops.
    await hook({ hook_event_name: 'SubagentStop', session_id: sid, agent_type: 'backend-dev' });
    await settle();
    expect(clears()).toEqual(['toolu_fe', 'toolu_be2', 'toolu_be']);
  });

  it('3. a sub-agent waiting for permission puts the lead in Needs you, then clears', async () => {
    const sid = 'sess-permission';
    const lead = await startSession(sid);
    // Adoption came from an idle_prompt: the board shows it as waiting on the owner.
    await until(() => ofType('agentStatus').length > 0, 'idle status');
    expect(last('agentStatus')).toMatchObject({ id: lead, status: 'waiting', awaitingInput: true });

    await spawn(sid, lead, 'toolu_sub', 'backend-dev');
    await hook({
      hook_event_name: 'PreToolUse',
      session_id: sid,
      tool_name: 'Bash',
      tool_input: { command: 'rm -rf build' },
    });
    await hook({
      hook_event_name: 'Notification',
      session_id: sid,
      notification_type: 'permission_prompt',
    });
    await settle();
    // What the board reads: the lead's permission plus its sub-agent's.
    expect(last('agentToolPermission')).toEqual({ type: 'agentToolPermission', id: lead });
    expect(last('subagentToolPermission')).toEqual({
      type: 'subagentToolPermission',
      id: lead,
      parentToolId: 'toolu_sub',
    });
    expect(last('agentStatus')).toMatchObject({ status: 'active' });

    // The owner approves: the tool finishes and work resumes.
    await hook({ hook_event_name: 'PostToolUse', session_id: sid, tool_name: 'Bash' });
    await hook({
      hook_event_name: 'PreToolUse',
      session_id: sid,
      tool_name: 'Read',
      tool_input: { file_path: 'a.ts' },
    });
    await settle();
    const permissionAt = received.indexOf(last('agentToolPermission')!);
    const doneAfter = received.findIndex((m, i) => i > permissionAt && m.type === 'agentToolDone');
    expect(doneAfter).toBeGreaterThan(permissionAt);
    // No new permission after the approval, and the next tool runs.
    expect(received.slice(doneAfter).some((m) => m.type === 'agentToolPermission')).toBe(false);
    expect(last('agentToolStart')).toMatchObject({ id: lead, toolName: 'Read' });
    expect(last('agentStatus')).toEqual({ type: 'agentStatus', id: lead, status: 'active' });

    // The turn ends: Done, not waiting on the owner.
    await finish(sid, lead, 'toolu_sub', 'backend-dev', 'ok');
    await hook({ hook_event_name: 'Stop', session_id: sid });
    await settle();
    expect(last('agentToolsClear')).toEqual({ type: 'agentToolsClear', id: lead });
    expect(last('agentStatus')).toMatchObject({ status: 'waiting', awaitingInput: false });
  });

  it('4. a failing tool call (PostToolUseFailure) marks the agent, or its sub-agent, as failed', async () => {
    const sid = 'sess-failure';
    const lead = await startSession(sid);
    await hook({
      hook_event_name: 'PreToolUse',
      session_id: sid,
      tool_name: 'Bash',
      tool_input: { command: 'npm test' },
    });
    await settle();
    const start = last('agentToolStart')!;
    await hook({
      hook_event_name: 'PostToolUseFailure',
      session_id: sid,
      tool_name: 'Bash',
      tool_use_id: 'toolu_failed',
      error: `Exit code 1\nnpm ERR! auth token=${FAKE_SECRET} rejected`,
      is_interrupt: false,
    });
    await settle();
    // The tool still finishes, and the failure is told apart from a success.
    expect(last('agentToolDone')).toEqual({
      type: 'agentToolDone',
      id: lead,
      toolId: start.toolId,
    });
    expect(last('agentToolError')).toEqual({
      type: 'agentToolError',
      id: lead,
      toolName: 'Bash',
      toolUseId: 'toolu_failed',
      error: 'Exit code 1', // first line only
    });

    // Inside a sub-agent (agent_id + agent_type): on that sub-agent, with the error redacted.
    await spawn(sid, lead, 'toolu_sub', 'backend-dev');
    await hook({
      hook_event_name: 'PostToolUseFailure',
      session_id: sid,
      agent_id: 'agent-123',
      agent_type: 'backend-dev',
      tool_name: 'Read',
      error: `token=${FAKE_SECRET} file not found`,
    });
    // An interrupt is the owner stopping it: no mark.
    await hook({
      hook_event_name: 'PostToolUseFailure',
      session_id: sid,
      tool_name: 'Bash',
      error: 'Interrupted',
      is_interrupt: true,
    });
    await settle();
    const errors = ofType('agentToolError');
    expect(errors).toHaveLength(2);
    expect(errors[1]).toMatchObject({ id: lead, parentToolId: 'toolu_sub', toolName: 'Read' });
    expect(errors[1].error).toContain('[redacted]');
    expect(JSON.stringify(received)).not.toContain(FAKE_SECRET);

    await finish(sid, lead, 'toolu_sub', 'backend-dev', 'ok');
    await hook({ hook_event_name: 'Stop', session_id: sid });
    await settle();
    // The turn end the office clears the marks on.
    expect(last('agentStatus')).toMatchObject({ id: lead, status: 'waiting' });
  });

  it('redaction: a secret in a Bash command, a sub-agent name and evidence never reaches the client', async () => {
    const sid = 'sess-redact';
    const lead = await startSession(sid);
    // Bash command, through both the hook and the transcript.
    await hook({
      hook_event_name: 'PreToolUse',
      session_id: sid,
      tool_name: 'Bash',
      tool_input: { command: `curl -H "x-token: ${FAKE_SECRET}" https://api.example.com` },
    });
    line(
      lead,
      toolUse('toolu_bash', 'Bash', { command: `GITHUB_TOKEN=${FAKE_SECRET} gh pr list` }),
    );
    // A teammate / sub-agent named with the secret in it.
    line(lead, toolUse('toolu_named', 'Agent', { name: `helper ${FAKE_SECRET}`, prompt: 'x' }));
    await hook({
      hook_event_name: 'SubagentStart',
      session_id: sid,
      agent_type: `helper ${FAKE_SECRET}`,
    });
    line(lead, toolUse('toolu_send', 'SendMessage', { to: `helper ${FAKE_SECRET}`, message: 'x' }));
    // A reviewer's evidence quoting the secret.
    await spawn(sid, lead, 'toolu_rev', 'code-reviewer');
    await finish(
      sid,
      lead,
      'toolu_rev',
      'code-reviewer',
      `VERDICT: FAIL the key ${FAKE_SECRET} is committed in .env`,
    );
    await settle();

    expect(ofType('reviewVerdict').at(-1)).toMatchObject({ verdict: 'fail' });
    expect(ofType('agentToolStart').length).toBeGreaterThan(1);
    const wire = JSON.stringify(received);
    expect(wire).not.toContain(FAKE_SECRET);
    expect(wire).not.toContain(FAKE_SECRET.slice(4, 30));
    expect(wire).toContain('[redacted]');
  });
});
