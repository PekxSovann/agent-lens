import { describe, expect, it } from 'vitest';

import { SUGGESTED_TEAM_COLORS } from '../../core/src/teamColors.js';
import { AgentStateStore } from '../src/agentStateStore.js';
import { EndedAgents, MAX_ENTRIES, TTL_MS } from '../src/endedAgents.js';
import type { AgentState } from '../src/types.js';

const agent = (overrides: Partial<AgentState> = {}) =>
  ({ id: 1, isExternal: true, ...overrides }) as AgentState;

function setup() {
  const store = new AgentStateStore();
  let now = 1_000_000;
  const ended = new EndedAgents(store, () => now);
  const sent: Array<Record<string, unknown>> = [];
  store.on('broadcast', (m) => {
    if (m.type === 'endedAgents') sent.push(m);
  });
  return { store, ended, sent, tick: (ms: number) => (now += ms) };
}

describe('EndedAgents', () => {
  it('records a lead and its teammates with name, badge, lead and reason, and broadcasts', () => {
    const { store, ended, sent } = setup();
    store.set(1, agent({ id: 1, directoryName: 'repo' }));
    store.set(2, agent({ id: 2, agentName: 'tester', leadAgentId: 1 }));
    store.broadcast({ type: 'agentBadge', id: 1, role: 'lead' });
    store.broadcast({
      type: 'agentBadge',
      id: 2,
      role: 'tester',
      team: { id: 'qa', name: 'QA', color: SUGGESTED_TEAM_COLORS[0], members: [], areas: [] },
    });
    // A sub-agent's badge is not its parent's.
    store.broadcast({ type: 'agentBadge', id: 1, parentToolId: 't1', role: 'explorer' });

    store.delete(2, 'session-end');
    store.delete(1, 'session-end');

    expect(ended.list()).toEqual([
      {
        id: 2,
        agentName: 'tester',
        role: 'tester',
        teamName: 'QA',
        leadAgentId: 1,
        reason: 'session-end',
        endedAt: 1_000_000,
      },
      { id: 1, directoryName: 'repo', role: 'lead', reason: 'session-end', endedAt: 1_000_000 },
    ]);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(ended.message());
  });

  it('a removal without a reason (shutdown) is not an ending', () => {
    const { store, ended } = setup();
    store.set(1, agent());
    store.delete(1);
    expect(ended.list()).toEqual([]);
  });

  it('keeps the first ending of an agent that stays, and drops it when it works again', () => {
    const { store, ended } = setup();
    store.set(1, agent({ isExternal: false }));
    store.markEnded(1, 'session-end');
    store.markEnded(1, 'closed');
    expect(ended.list().map((e) => e.reason)).toEqual(['session-end']);

    store.broadcast({ type: 'agentStatus', id: 1, status: 'active' });
    expect(ended.list()).toEqual([]);
  });

  it('a tool start revives an ended agent, a re-sent background spawn does not', () => {
    const { store, ended } = setup();
    store.set(1, agent({ isExternal: false }));
    store.markEnded(1, 'session-end');
    store.broadcast({
      type: 'agentToolStart',
      id: 1,
      toolId: 'b',
      status: 'x',
      runInBackground: true,
    });
    expect(ended.list()).toHaveLength(1);
    store.broadcast({ type: 'agentToolStart', id: 1, toolId: 't', status: 'Running: ls' });
    expect(ended.list()).toEqual([]);
  });

  it('prune drops expired entries and tells the offices, once', () => {
    const { store, ended, sent, tick } = setup();
    store.set(1, agent());
    store.delete(1, 'closed');
    ended.prune();
    expect(sent).toHaveLength(1);
    tick(TTL_MS);
    ended.prune();
    ended.prune();
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual({ type: 'endedAgents', entries: [] });
  });

  it('holds at most MAX_ENTRIES, dropping the oldest', () => {
    const { store, ended } = setup();
    for (let id = 1; id <= MAX_ENTRIES + 5; id++) {
      store.set(id, agent({ id }));
      store.delete(id, id % 2 ? 'closed' : 'stale');
    }
    const list = ended.list();
    expect(list).toHaveLength(MAX_ENTRIES);
    expect(list[0].id).toBe(6);
    expect(list[0].reason).toBe('stale');
  });

  it('forgets entries older than 24 h', () => {
    const { store, ended, tick } = setup();
    store.set(1, agent({ id: 1 }));
    store.delete(1, 'closed');
    tick(TTL_MS - 1);
    store.set(2, agent({ id: 2 }));
    store.delete(2, 'stale');
    expect(ended.list().map((e) => e.id)).toEqual([1, 2]);
    tick(1);
    expect(ended.list().map((e) => e.id)).toEqual([2]);
  });

  it('runs the broadcast redaction pass on entries', () => {
    const { store, sent } = setup();
    store.set(1, agent({ agentName: 'sk-ant-api03-' + 'a'.repeat(90) }));
    store.delete(1, 'closed');
    expect(JSON.stringify(sent)).not.toContain('a'.repeat(90));
  });
});
