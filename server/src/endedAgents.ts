/**
 * Ended agents, for the Needs-you board's Ended section: an in-memory list (never
 * written to disk) of the agents whose session ended or that were removed, with what
 * the office knew of them (name, Directory, badge, lead). At most MAX_ENTRIES, none
 * older than TTL_MS. Sent on connect and on every change, through store.broadcast (so
 * it gets its redaction pass).
 */

import type { AgentEndReason, AgentRole, EndedAgent } from '../../core/src/messages.js';
import type { AgentStateStore } from './agentStateStore.js';
import type { AgentState } from './types.js';

export const MAX_ENTRIES = 50;
export const TTL_MS = 24 * 60 * 60 * 1000;
/** How often expired entries are dropped (and the offices told) with nothing else happening. */
export const PRUNE_INTERVAL_MS = 60 * 60 * 1000;

export class EndedAgents {
  private entries: EndedAgent[] = [];
  /** The last badge of each live agent (its own, not a sub-agent's). */
  private readonly badges = new Map<number, { role: AgentRole; teamName?: string }>();
  private readonly pruneTimer: ReturnType<typeof setInterval>;

  constructor(
    private readonly store: AgentStateStore,
    private readonly now: () => number = Date.now,
  ) {
    store.on('agentEnded', this.onAgentEnded);
    store.on('agentRemoved', this.onAgentRemoved);
    store.on('broadcast', this.onBroadcast);
    store.on('agentAdded', this.revive);
    this.pruneTimer = setInterval(() => this.prune(), PRUNE_INTERVAL_MS);
    this.pruneTimer.unref?.();
  }

  dispose(): void {
    this.store.off('agentEnded', this.onAgentEnded);
    this.store.off('agentRemoved', this.onAgentRemoved);
    this.store.off('broadcast', this.onBroadcast);
    this.store.off('agentAdded', this.revive);
    clearInterval(this.pruneTimer);
  }

  /** The current list, oldest first (expired entries dropped). */
  list(): EndedAgent[] {
    this.dropExpired();
    return [...this.entries];
  }

  /** Drop expired entries; tell the offices when any went. */
  prune(): void {
    if (this.dropExpired()) this.changed();
  }

  private dropExpired(): boolean {
    const cutoff = this.now() - TTL_MS;
    const before = this.entries.length;
    this.entries = this.entries.filter((e) => e.endedAt > cutoff);
    return this.entries.length !== before;
  }

  message(): { type: 'endedAgents'; entries: EndedAgent[] } {
    return { type: 'endedAgents', entries: this.list() };
  }

  private changed(): void {
    this.store.broadcast({ ...this.message() });
  }

  private readonly onAgentEnded = (id: number, agent: AgentState, reason: AgentEndReason) => {
    // A launched agent whose session ended and is then closed keeps its first ending.
    if (this.entries.some((e) => e.id === id)) return;
    const badge = this.badges.get(id);
    this.entries.push({
      id,
      ...(agent.agentName ? { agentName: agent.agentName } : {}),
      ...(agent.directoryName ? { directoryName: agent.directoryName } : {}),
      ...(badge ? { role: badge.role } : {}),
      ...(badge?.teamName ? { teamName: badge.teamName } : {}),
      ...(agent.leadAgentId !== undefined ? { leadAgentId: agent.leadAgentId } : {}),
      reason,
      endedAt: this.now(),
    });
    if (this.entries.length > MAX_ENTRIES)
      this.entries.splice(0, this.entries.length - MAX_ENTRIES);
    this.changed();
  };

  private readonly onAgentRemoved = (id: number) => {
    this.badges.delete(id);
  };

  private readonly onBroadcast = (message: Record<string, unknown>) => {
    const id = message.id;
    if (typeof id !== 'number') return;
    if (message.type === 'agentBadge' && message.parentToolId === undefined) {
      const team = message.team as { name?: unknown } | undefined;
      this.badges.set(id, {
        role: message.role as AgentRole,
        ...(typeof team?.name === 'string' ? { teamName: team.name } : {}),
      });
    } else if (
      (message.type === 'agentStatus' && message.status === 'active') ||
      // A background spawn re-sent at turn end is no sign of life.
      (message.type === 'agentToolStart' && message.runInBackground !== true)
    ) {
      // An ended agent that is still here works again (a new session in its terminal;
      // a text-only turn still sends agentStatus active).
      if (this.store.has(id)) this.revive(id);
    }
  };

  private readonly revive = (id: number) => {
    const before = this.entries.length;
    this.entries = this.entries.filter((e) => e.id !== id);
    if (this.entries.length !== before) this.changed();
  };
}
