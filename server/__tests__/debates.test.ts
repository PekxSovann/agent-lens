import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AgentStateStore } from '../src/agentStateStore.js';
import { Challenges } from '../src/challenges.js';
import { DEBATE_THROTTLE_MS, DEBATE_WINDOW_MS, Debates } from '../src/debates.js';
import { claudeProvider } from '../src/providers/hook/claude/claude.js';
import type { AgentState } from '../src/types.js';

const agent = (over: Partial<AgentState>): AgentState =>
  ({ activeToolNames: new Map(), ...over }) as AgentState;
const roleOf = (_id: number, name: string) => (/review/.test(name) ? 'reviewer' : 'builder');

describe('Debates (who is in the Debate room)', () => {
  let store: AgentStateStore;
  let sent: Array<Record<string, unknown>>;
  let debates: Debates;
  let challenges: Challenges;
  const states = () => sent.filter((m) => m.type === 'debateState');
  const last = () => states().at(-1);
  /** The first debate in the last message. */
  const debate = () => (last()?.debates as Array<Record<string, unknown>> | undefined)?.[0];
  const none = { type: 'debateState', debates: [] };
  const send = (from: number, toolId: string, to: string) =>
    challenges.toolUse(from, toolId, 'SendMessage', { to, message: 'x' });

  beforeEach(() => {
    vi.useFakeTimers();
    store = new AgentStateStore();
    sent = [];
    store.on('broadcast', (m) => sent.push(m));
    debates = new Debates(store, claudeProvider);
    challenges = new Challenges(store, claudeProvider, roleOf);
    store.set(1, agent({ id: 1 }));
    store.set(2, agent({ id: 2, leadAgentId: 1, agentName: 'backend-builder-a' }));
    store.set(3, agent({ id: 3, leadAgentId: 1, agentName: 'backend-builder-b' }));
    store.set(4, agent({ id: 4, leadAgentId: 1, agentName: 'code-reviewer' }));
  });

  afterEach(() => {
    debates.dispose();
    challenges.dispose();
    vi.useRealTimers();
  });

  it('two teammates messaging each other are debating; the topic is the last spawn', () => {
    store.broadcast({
      type: 'agentToolStart',
      id: 1,
      toolId: 't0',
      toolName: 'Agent',
      status: 'Subtask: Add rate limiting to the login API',
    });
    send(2, 'm1', 'backend-builder-b');
    expect(last()).toEqual({
      type: 'debateState',
      debates: [
        {
          leadId: 1,
          participants: [{ id: 2 }, { id: 3 }],
          topic: 'Add rate limiting to the login API',
          since: Date.now(),
        },
      ],
    });
  });

  it('a message to or from the lead is no debate', () => {
    send(1, 'm1', 'backend-builder-a');
    send(2, 'm2', 'team-lead');
    expect(states()).toEqual([]);
  });

  it('a review loop at round 2 brings the reviewer and the builders it reviews', () => {
    challenges.toolUse(1, 's1', 'Agent', { name: 'backend-builder-a', prompt: 'build' });
    send(1, 'r1', 'code-reviewer');
    expect(states()).toEqual([]); // round 1: no debate yet
    send(1, 'r2', 'code-reviewer');
    expect(debate()?.participants).toEqual([{ id: 2 }, { id: 4 }]);
  });

  it('a sub-agent reviewer and builder take part by their spawn tool, and leave when done', () => {
    challenges.toolUse(1, 's1', 'Agent', { subagent_type: 'backend-builder', prompt: 'b' });
    challenges.toolUse(1, 's2', 'Agent', { subagent_type: 'code-reviewer', prompt: 'r' });
    challenges.toolUse(1, 's3', 'Agent', { subagent_type: 'code-reviewer', prompt: 'r2' });
    expect(debate()?.participants).toEqual([
      { id: 1, parentToolId: 's1' },
      { id: 1, parentToolId: 's2' },
      { id: 1, parentToolId: 's3' },
    ]);
    vi.advanceTimersByTime(DEBATE_THROTTLE_MS);
    store.broadcast({ type: 'agentToolDone', id: 1, toolId: 's1' });
    store.broadcast({ type: 'subagentClear', id: 1, parentToolId: 's2' });
    vi.advanceTimersByTime(DEBATE_THROTTLE_MS);
    // One left: no debate.
    expect(last()).toEqual(none);
  });

  it('ends after the window without debate activity', () => {
    send(2, 'm1', 'backend-builder-b');
    vi.advanceTimersByTime(DEBATE_WINDOW_MS - 1);
    expect(debate()?.participants).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(last()).toEqual(none);
  });

  it('new activity keeps it going', () => {
    send(2, 'm1', 'backend-builder-b');
    vi.advanceTimersByTime(DEBATE_WINDOW_MS - 1000);
    send(3, 'm2', 'backend-builder-a');
    vi.advanceTimersByTime(DEBATE_WINDOW_MS - 1000);
    expect(debate()?.participants).toHaveLength(2);
  });

  it('the lead asking the owner ends it: participants wait for feedback until its next turn', () => {
    send(2, 'm1', 'backend-builder-b');
    vi.advanceTimersByTime(DEBATE_THROTTLE_MS);
    store.broadcast({ type: 'agentStatus', id: 1, status: 'waiting', awaitingInput: true });
    expect(debate()).toMatchObject({
      participants: [{ id: 2 }, { id: 3 }],
      awaitingFeedback: true,
    });
    // No expiry while waiting on the owner.
    vi.advanceTimersByTime(DEBATE_WINDOW_MS * 2);
    expect(debate()?.awaitingFeedback).toBe(true);
    store.broadcast({ type: 'agentStatus', id: 1, status: 'active' });
    expect(last()).toEqual(none);
  });

  it('an answer card for the lead ends it too', () => {
    send(2, 'm1', 'backend-builder-b');
    vi.advanceTimersByTime(DEBATE_THROTTLE_MS);
    store.broadcast({ type: 'replyPending', id: 'c1', agentId: 1, kind: 'question' });
    expect(debate()?.awaitingFeedback).toBe(true);
  });

  it('a removed participant leaves; fewer than two ends it', () => {
    send(2, 'm1', 'backend-builder-b');
    vi.advanceTimersByTime(DEBATE_THROTTLE_MS);
    store.delete(3);
    expect(last()).toEqual(none);
  });

  it('is throttled: at most one message per interval, the latest state wins', () => {
    send(2, 'm1', 'backend-builder-b');
    send(4, 'm2', 'backend-builder-a');
    expect(states()).toHaveLength(1);
    vi.advanceTimersByTime(DEBATE_THROTTLE_MS);
    expect(states()).toHaveLength(2);
    expect(debate()?.participants).toEqual([{ id: 2 }, { id: 3 }, { id: 4 }]);
    // Same state again: not resent.
    send(2, 'm3', 'backend-builder-b');
    vi.advanceTimersByTime(DEBATE_THROTTLE_MS);
    expect(states()).toHaveLength(2);
  });

  it('message() is what a connecting office gets', () => {
    expect(debates.message()).toEqual(none);
    send(2, 'm1', 'backend-builder-b');
    expect(debates.message().debates[0]).toMatchObject({ participants: [{ id: 2 }, { id: 3 }] });
  });

  it('the topic is redacted on its way out', () => {
    store.broadcast({
      type: 'agentToolStart',
      id: 1,
      toolId: 't0',
      toolName: 'Agent',
      status: 'Subtask: use ghp_abcdefghijklmnopqrstuvwxyz0123456789',
    });
    send(2, 'm1', 'backend-builder-b');
    expect(String(debate()?.topic)).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz0123456789');
  });

  it('a finished sub-agent does not come back with the next review round', () => {
    challenges.toolUse(1, 's1', 'Agent', { subagent_type: 'backend-builder', prompt: 'b' });
    challenges.toolUse(1, 's2', 'Agent', { subagent_type: 'backend-builder', prompt: 'b' });
    store.broadcast({ type: 'agentToolDone', id: 1, toolId: 's1' });
    challenges.toolUse(1, 's3', 'Agent', { subagent_type: 'code-reviewer', prompt: 'r' });
    challenges.toolUse(1, 's4', 'Agent', { subagent_type: 'code-reviewer', prompt: 'r' });
    expect(debate()?.participants).not.toContainEqual({ id: 1, parentToolId: 's1' });
    expect(debate()?.participants).toContainEqual({ id: 1, parentToolId: 's2' });
  });

  it('new activity after the owner was asked, with fewer than two agents, drops the waiting line', () => {
    send(2, 'm1', 'backend-builder-b');
    vi.advanceTimersByTime(DEBATE_THROTTLE_MS);
    store.broadcast({ type: 'agentStatus', id: 1, status: 'waiting', awaitingInput: true });
    vi.advanceTimersByTime(DEBATE_THROTTLE_MS);
    expect(debate()?.awaitingFeedback).toBe(true);
    // Round 2 with nobody else recent: one participant at most.
    vi.advanceTimersByTime(DEBATE_WINDOW_MS);
    send(1, 'r1', 'code-reviewer');
    send(1, 'r2', 'code-reviewer');
    vi.advanceTimersByTime(DEBATE_THROTTLE_MS);
    expect(last()).toEqual(none);
  });

  it('one debate per lead; teammates of two different leads are no pair', () => {
    store.set(10, agent({ id: 10 }));
    store.set(11, agent({ id: 11, leadAgentId: 10, agentName: 'x-builder' }));
    store.set(12, agent({ id: 12, leadAgentId: 10, agentName: 'y-builder' }));
    // Cross-lead: 2 (lead 1) to 11 (lead 10) is resolved by name within 2's own team only,
    // so feed the handoff directly.
    store.broadcast({ type: 'agentHandoff', id: 2, toId: 11, kind: 'message' });
    expect(states()).toEqual([]);
    send(2, 'm1', 'backend-builder-b');
    send(11, 'm2', 'y-builder');
    vi.advanceTimersByTime(DEBATE_THROTTLE_MS);
    expect(last()).toEqual({
      type: 'debateState',
      debates: [
        { leadId: 1, participants: [{ id: 2 }, { id: 3 }], since: expect.any(Number) },
        { leadId: 10, participants: [{ id: 11 }, { id: 12 }], since: expect.any(Number) },
      ],
    });
    // Lead 10 asks its owner: only its debate waits.
    store.broadcast({ type: 'agentStatus', id: 10, status: 'waiting', awaitingInput: true });
    vi.advanceTimersByTime(DEBATE_THROTTLE_MS);
    const ds = last()?.debates as Array<Record<string, unknown>>;
    expect(ds.map((d) => d.awaitingFeedback)).toEqual([undefined, true]);
  });
});
