import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { AgentStateStore } from '../src/agentStateStore.js';
import { Challenges, MAX_SEEN_TOOLS, MAX_SPAWNS_PER_AGENT } from '../src/challenges.js';
import { HookEventHandler } from '../src/hookEventHandler.js';
import { claudeProvider } from '../src/providers/hook/claude/claude.js';
import { SessionRouter } from '../src/sessionRouter.js';
import {
  processTranscriptLine,
  setChallengeListener,
  setHookProvider,
} from '../src/transcriptParser.js';
import type { AgentState } from '../src/types.js';

function createTestAgent(overrides: Partial<AgentState> = {}): AgentState {
  return {
    id: 1,
    sessionId: 'sess-1',
    terminalRef: undefined,
    isExternal: true,
    projectDir: '/test',
    jsonlFile: '/test/session.jsonl',
    fileOffset: 0,
    lineBuffer: '',
    activeToolIds: new Set(),
    activeToolStatuses: new Map(),
    activeToolNames: new Map(),
    activeSubagentToolIds: new Map(),
    activeSubagentToolNames: new Map(),
    backgroundSpawns: new Map(),
    isWaiting: false,
    permissionSent: false,
    hadToolsInTurn: false,
    lastDataAt: 0,
    linesProcessed: 0,
    seenUnknownRecordTypes: new Set(),
    hookDelivered: false,
    contextTokens: 0,
    maxContextTokens: 200_000,
    ...overrides,
  } as AgentState;
}

const toolUse = (id: string, name: string, input: Record<string, unknown>) =>
  JSON.stringify({
    type: 'assistant',
    message: { content: [{ type: 'tool_use', id, name, input }] },
  });
const assistantText = (text: string) =>
  JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
const userPrompt = (content: string) => JSON.stringify({ type: 'user', message: { content } });

/** The roles a config could give: names with "review" are reviewers. */
const roleOf = (_id: number, name: string) => (/review/.test(name) ? 'reviewer' : 'builder');

describe('Challenges (handoffs, verdicts, review rounds)', () => {
  let store: AgentStateStore;
  let sent: Array<Record<string, unknown>>;
  let challenges: Challenges;
  const waiting = new Map<number, ReturnType<typeof setTimeout>>();
  const permission = new Map<number, ReturnType<typeof setTimeout>>();
  const line = (id: number, l: string) => processTranscriptLine(id, l, store, waiting, permission);
  const ofType = (type: string) => sent.filter((m) => m.type === type);

  beforeEach(() => {
    store = new AgentStateStore();
    sent = [];
    store.on('broadcast', (m) => sent.push(m));
    setHookProvider(claudeProvider);
    challenges = new Challenges(store, claudeProvider, roleOf, () => 1000);
    setChallengeListener(challenges);
    store.set(1, createTestAgent({ id: 1 }));
  });

  afterEach(() => {
    setChallengeListener(null);
    challenges.dispose();
  });

  // ── Handoffs ────────────────────────────────────────────────

  it('a sub-agent spawn hands a document to the sub-agent of that tool', () => {
    line(1, toolUse('toolu_a', 'Agent', { subagent_type: 'backend-builder-a', prompt: 'x' }));
    expect(ofType('agentHandoff')).toEqual([
      { type: 'agentHandoff', id: 1, parentToolId: 'toolu_a', kind: 'spawn' },
    ]);
    // After agentToolStart, so the office has the sub-agent to hand it to.
    const types = sent.map((m) => m.type);
    expect(types.indexOf('agentToolStart')).toBeLessThan(types.indexOf('agentHandoff'));
  });

  it('a teammate spawn waits for the teammate character, then hands to it', () => {
    line(1, toolUse('toolu_t', 'Agent', { name: 'code-reviewer', prompt: 'review' }));
    expect(ofType('agentHandoff')).toEqual([]);
    store.set(2, createTestAgent({ id: 2, leadAgentId: 1, agentName: 'code-reviewer' }));
    expect(ofType('agentHandoff')).toEqual([
      { type: 'agentHandoff', id: 1, toId: 2, kind: 'spawn' },
    ]);
  });

  it('SendMessage resolves its recipient within the sender’s team', () => {
    store.set(2, createTestAgent({ id: 2, leadAgentId: 1, agentName: 'backend-builder-a' }));
    store.set(3, createTestAgent({ id: 3, leadAgentId: 1, agentName: 'code-reviewer' }));
    // Same name in another lead's team: never the recipient.
    store.set(9, createTestAgent({ id: 9, leadAgentId: 8, agentName: 'code-reviewer' }));
    line(2, toolUse('toolu_m1', 'SendMessage', { to: 'code-reviewer', message: 'ready' }));
    line(2, toolUse('toolu_m2', 'SendMessage', { recipient: 'code-reviewer', content: 'v2' }));
    line(2, toolUse('toolu_m3', 'SendMessage', { to: 'nobody', message: '?' }));
    expect(ofType('agentHandoff')).toEqual([
      { type: 'agentHandoff', id: 2, toId: 3, kind: 'message' },
      { type: 'agentHandoff', id: 2, toId: 3, kind: 'message' },
    ]);
  });

  // ── Review rounds ───────────────────────────────────────────

  it('counts each spawn of a reviewer, once per tool id, and only reviewers', () => {
    const spawn = toolUse('toolu_r1', 'Agent', { subagent_type: 'code-reviewer', prompt: 'x' });
    line(1, spawn);
    line(1, spawn); // the same line read twice
    line(1, toolUse('toolu_b1', 'Agent', { subagent_type: 'backend-builder-a', prompt: 'x' }));
    line(1, toolUse('toolu_r2', 'Task', { subagent_type: 'code-reviewer', prompt: 'x' }));
    expect(ofType('reviewRounds')).toEqual([
      { type: 'reviewRounds', id: 1, reviewer: 'code-reviewer', count: 1 },
      { type: 'reviewRounds', id: 1, reviewer: 'code-reviewer', count: 2 },
    ]);
  });

  it("a teammate's SendMessage to the reviewer counts for its lead", () => {
    store.set(2, createTestAgent({ id: 2, leadAgentId: 1, agentName: 'backend-builder-a' }));
    store.set(3, createTestAgent({ id: 3, leadAgentId: 1, agentName: 'code-reviewer' }));
    line(2, toolUse('toolu_m1', 'SendMessage', { to: 'code-reviewer', message: 'ready' }));
    expect(ofType('reviewRounds')).toEqual([
      { type: 'reviewRounds', id: 1, reviewer: 'code-reviewer', count: 1 },
    ]);
  });

  it("the owner's next prompt resets the lead's rounds; injected notices don't", () => {
    line(1, toolUse('toolu_r1', 'Agent', { subagent_type: 'code-reviewer', prompt: 'x' }));
    line(1, userPrompt('<task-notification>agent done</task-notification>'));
    line(
      1,
      JSON.stringify({ type: 'user', isMeta: true, message: { content: 'Caveat: local command' } }),
    );
    line(
      1,
      JSON.stringify({
        type: 'user',
        isCompactSummary: true,
        message: { content: 'This session is being continued from a previous conversation.' },
      }),
    );
    line(
      1,
      JSON.stringify({
        type: 'user',
        message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_r1', content: 'ok' }] },
      }),
    );
    expect(ofType('reviewRounds')).toHaveLength(1);
    line(1, userPrompt('now add auth'));
    expect(ofType('reviewRounds').at(-1)).toEqual({
      type: 'reviewRounds',
      id: 1,
      reviewer: 'code-reviewer',
      count: 0,
    });
    expect(challenges.messages()).toEqual([]);
  });

  it('an IDE prompt (tag blocks first, then the owner text) is the owner and resets', () => {
    line(1, toolUse('toolu_r1', 'Agent', { subagent_type: 'code-reviewer', prompt: 'x' }));
    line(
      1,
      JSON.stringify({
        type: 'user',
        message: {
          content: [
            { type: 'text', text: '<ide_opened_file>src/a.ts</ide_opened_file>' },
            { type: 'text', text: 'fix the review findings' },
          ],
        },
      }),
    );
    expect(ofType('reviewRounds').at(-1)?.count).toBe(0);
  });

  // ── Verdicts ────────────────────────────────────────────────

  it("SubagentStop's last message stamps the reviewer sub-agent, redacted", () => {
    const handler = new HookEventHandler(
      store,
      waiting,
      permission,
      claudeProvider,
      new SessionRouter(),
    );
    handler.registerAgent('sess-1', 1);
    line(1, toolUse('toolu_b', 'Agent', { subagent_type: 'backend-builder-a', prompt: 'x' }));
    line(1, toolUse('toolu_r', 'Agent', { subagent_type: 'code-reviewer', prompt: 'x' }));
    handler.handleEvent('claude', {
      hook_event_name: 'SubagentStop',
      session_id: 'sess-1',
      agent_type: 'code-reviewer',
      last_assistant_message:
        'Checked.\nVERDICT: FAIL\nmissing test, and API_KEY=sk-ant-api03-FAKEFAKEFAKEFAKEFAKEFAKE in .env',
    });
    const [v] = ofType('reviewVerdict');
    expect(v).toMatchObject({
      id: 1,
      parentToolId: 'toolu_r',
      reviewer: 'code-reviewer',
      verdict: 'fail',
    });
    expect(String(v.evidence)).toContain('missing test');
    expect(JSON.stringify(sent)).not.toContain('sk-ant-api03-FAKE');
    expect(JSON.stringify(sent)).not.toContain('Checked.'); // the message itself never goes out
  });

  it('with in-process teammates and no transcript path, a helper reviewer still gets its verdict', () => {
    const handler = new HookEventHandler(
      store,
      waiting,
      permission,
      claudeProvider,
      new SessionRouter(),
    );
    handler.registerAgent('sess-1', 1);
    store.set(2, createTestAgent({ id: 2, leadAgentId: 1, agentName: 'backend-builder-a' }));
    line(1, toolUse('toolu_r', 'Agent', { subagent_type: 'code-reviewer', prompt: 'x' }));
    handler.handleEvent('claude', {
      hook_event_name: 'SubagentStop',
      session_id: 'sess-1',
      agent_type: 'code-reviewer',
      last_assistant_message: 'VERDICT: FAIL no tests',
    });
    expect(ofType('reviewVerdict')).toMatchObject([
      { id: 1, parentToolId: 'toolu_r', verdict: 'fail' },
    ]);
  });

  it('a builder sub-agent writing a verdict line gets no stamp', () => {
    line(1, toolUse('toolu_b', 'Agent', { subagent_type: 'backend-builder-a', prompt: 'x' }));
    challenges.subagentStop(1, { agentType: 'backend-builder-a', message: 'VERDICT: PASS mine' });
    expect(ofType('reviewVerdict')).toEqual([]);
  });

  it("a reviewer teammate's verdict comes from its transcript; replayed while it lives", () => {
    store.set(3, createTestAgent({ id: 3, leadAgentId: 1, agentName: 'code-reviewer' }));
    line(3, assistantText('All good.\nVERDICT: PASS tests and lint green'));
    const v = {
      type: 'reviewVerdict',
      id: 3,
      reviewer: 'code-reviewer',
      verdict: 'pass',
      at: 1000,
    };
    expect(ofType('reviewVerdict')).toEqual([{ ...v, evidence: 'tests and lint green' }]);
    expect(challenges.messages()).toEqual([{ ...v, evidence: 'tests and lint green' }]);
    store.delete(3);
    expect(challenges.messages()).toEqual([]);
  });

  it("a reviewer teammate's next turn clears its verdict from the replay", () => {
    store.set(3, createTestAgent({ id: 3, leadAgentId: 1, agentName: 'code-reviewer' }));
    line(3, assistantText('VERDICT: FAIL no tests'));
    expect(challenges.messages()).toHaveLength(1);
    line(3, toolUse('toolu_x', 'Read', { file_path: '/a.ts' })); // next turn: agentStatus active
    expect(challenges.messages()).toEqual([]);
  });

  it("a stamp placed on the lead survives the lead's own activity", () => {
    line(1, toolUse('toolu_r1', 'Agent', { subagent_type: 'code-reviewer', prompt: 'x' }));
    line(1, toolUse('toolu_r2', 'Agent', { subagent_type: 'code-reviewer', prompt: 'x' }));
    challenges.subagentStop(1, { agentType: 'code-reviewer', message: 'VERDICT: FAIL x' });
    line(1, toolUse('toolu_y', 'Read', { file_path: '/a.ts' }));
    expect(challenges.messages().filter((m) => m.type === 'reviewVerdict')).toHaveLength(1);
  });

  // ── Parallel reviewers of one type ──────────────────────────

  describe('parallel reviewers of the same type', () => {
    let dir: string;
    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'challenges-'));
      store.get(1)!.projectDir = dir;
      line(1, toolUse('toolu_rA', 'Agent', { subagent_type: 'code-reviewer', prompt: 'A' }));
      line(1, toolUse('toolu_rB', 'Agent', { subagent_type: 'code-reviewer', prompt: 'B' }));
    });
    const transcript = (agentId: string, toolUseId: string) => {
      const sub = path.join(dir, 'sess-1', 'subagents');
      fs.mkdirSync(sub, { recursive: true });
      const p = path.join(sub, `agent-${agentId}.jsonl`);
      fs.writeFileSync(p, '');
      fs.writeFileSync(
        p.replace(/\.jsonl$/, '.meta.json'),
        JSON.stringify({ agentType: 'code-reviewer', toolUseId }),
      );
      return p;
    };

    it('the stopped transcript names which one: each keeps its own stamp', () => {
      const a = transcript('aaa', 'toolu_rA');
      const b = transcript('bbb', 'toolu_rB');
      challenges.subagentStop(1, {
        agentType: 'code-reviewer',
        message: 'VERDICT: FAIL a',
        transcriptPath: a,
      });
      challenges.subagentStop(1, {
        agentType: 'code-reviewer',
        message: 'VERDICT: PASS b',
        transcriptPath: b,
      });
      const stamps = challenges.messages().filter((m) => m.type === 'reviewVerdict');
      expect(stamps.map((m) => [m.parentToolId, m.verdict])).toEqual([
        ['toolu_rA', 'fail'],
        ['toolu_rB', 'pass'],
      ]);
    });

    it('without a way to tell, the stamp goes on the lead, not on a guess', () => {
      challenges.subagentStop(1, { agentType: 'code-reviewer', message: 'VERDICT: FAIL a' });
      const [v] = ofType('reviewVerdict');
      expect(v.id).toBe(1);
      expect(v.parentToolId).toBeUndefined();
    });

    it('a transcript outside the lead project folder is not read', () => {
      challenges.subagentStop(1, {
        agentType: 'code-reviewer',
        message: 'VERDICT: FAIL a',
        transcriptPath: '/etc/agent-x.jsonl',
      });
      expect(ofType('reviewVerdict')[0].parentToolId).toBeUndefined();
    });
  });

  it('the only running reviewer of that type gets the stamp', () => {
    line(1, toolUse('toolu_r', 'Agent', { subagent_type: 'code-reviewer', prompt: 'x' }));
    challenges.subagentStop(1, { agentType: 'code-reviewer', message: 'VERDICT: PASS ok' });
    expect(ofType('reviewVerdict')[0].parentToolId).toBe('toolu_r');
  });

  // ── Messages to the lead, rounds only to reviewers ──────────

  it("a teammate's answer to team-lead travels to the lead and counts no round", () => {
    store.set(3, createTestAgent({ id: 3, leadAgentId: 1, agentName: 'code-reviewer' }));
    line(3, toolUse('toolu_m', 'SendMessage', { to: 'team-lead', message: 'VERDICT: FAIL' }));
    expect(ofType('agentHandoff')).toEqual([
      { type: 'agentHandoff', id: 3, toId: 1, kind: 'message' },
    ]);
    expect(ofType('reviewRounds')).toEqual([]);
  });

  it('builder-to-builder messages count no round', () => {
    store.set(2, createTestAgent({ id: 2, leadAgentId: 1, agentName: 'backend-builder-a' }));
    store.set(4, createTestAgent({ id: 4, leadAgentId: 1, agentName: 'backend-builder-b' }));
    line(2, toolUse('toolu_m', 'SendMessage', { to: 'backend-builder-b', message: 'hi' }));
    expect(ofType('agentHandoff')).toHaveLength(1);
    expect(ofType('reviewRounds')).toEqual([]);
  });

  // ── Bounded memory ──────────────────────────────────────────

  it('keeps at most MAX_SPAWNS_PER_AGENT spawns and MAX_SEEN_TOOLS tool ids', () => {
    const c = challenges as unknown as {
      spawns: Map<number, Map<string, string>>;
      seenTools: Set<string>;
    };
    for (let i = 0; i < MAX_SEEN_TOOLS + 10; i++)
      challenges.toolUse(1, `toolu_${i}`, 'Agent', { subagent_type: 'backend-builder-a' });
    expect(c.spawns.get(1)!.size).toBe(MAX_SPAWNS_PER_AGENT);
    expect(c.spawns.get(1)!.has('toolu_0')).toBe(false);
    expect(c.seenTools.size).toBe(MAX_SEEN_TOOLS);
    store.delete(1);
    expect(c.spawns.has(1)).toBe(false);
  });
});
