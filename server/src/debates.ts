/**
 * Debate room: which agents are challenging each other right now (`debateState`, one
 * debate per lead), so the office can walk them to the "Debate" Area while they argue.
 *
 * Derived only from what already goes out through store.broadcast:
 * - a SendMessage between two teammates of the same lead (neither the lead itself):
 *   `agentHandoff` kind message; a pair across two leads is no debate;
 * - a review loop at round 2 or more (`reviewRounds`): the reviewer plus every agent
 *   the lead spawned or messaged within the window (the builders it reviews);
 * The debate ends after DEBATE_WINDOW_MS without such activity, when fewer than two
 * participants are left, or when the lead asks the owner (awaitingInput or an answer
 * card): then the participants stay listed with `awaitingFeedback` until the lead's
 * next turn. Sent through store.broadcast (redacted), throttled, resent on connect.
 */

import type { Debate, DebateParticipant, DebateState } from '../../core/src/messages.js';
import type { HookProvider } from '../../core/src/provider.js';
import type { AgentStateStore } from './agentStateStore.js';

export const DEBATE_WINDOW_MS = 3 * 60_000;
/** At most one debateState per this many ms. */
export const DEBATE_THROTTLE_MS = 1000;
export const TOPIC_MAX = 60;
const SPAWN_STATUS_PREFIX = 'Subtask: ';

const keyOf = (p: DebateParticipant): string =>
  p.parentToolId === undefined ? String(p.id) : `${p.id}:${p.parentToolId}`;

interface Running {
  participants: Map<string, DebateParticipant>;
  since: number;
  lastActivity: number;
  topic?: string;
  awaitingFeedback: boolean;
  expiry?: ReturnType<typeof setTimeout>;
}

export class Debates {
  /** One debate per lead. */
  private readonly debates = new Map<number, Running>();
  /** Agents each lead spawned or messaged, with when (pruned to the window). */
  private readonly recent = new Map<number, Map<string, { p: DebateParticipant; at: number }>>();
  /** Each lead's last spawn description: its debate's topic. */
  private readonly lastSpawn = new Map<number, string>();
  private sendTimer: ReturnType<typeof setTimeout> | undefined;
  private lastSent = '';
  private lastSentAt = -Infinity;

  constructor(
    private readonly store: AgentStateStore,
    private readonly provider: Pick<HookProvider, 'subagentToolNames'>,
    private readonly now: () => number = Date.now,
  ) {
    store.on('broadcast', this.onBroadcast);
    store.on('agentRemoved', this.onAgentRemoved);
  }

  dispose(): void {
    this.store.off('broadcast', this.onBroadcast);
    this.store.off('agentRemoved', this.onAgentRemoved);
    for (const d of this.debates.values()) clearTimeout(d.expiry);
    clearTimeout(this.sendTimer);
  }

  message(): DebateState {
    const debates: Debate[] = [];
    for (const [leadId, d] of this.debates)
      debates.push({
        leadId,
        participants: [...d.participants.values()],
        ...(d.topic ? { topic: d.topic } : {}),
        since: d.since,
        ...(d.awaitingFeedback ? { awaitingFeedback: true } : {}),
      });
    return { type: 'debateState', debates };
  }

  private leadOf(id: number): number {
    return this.store.get(id)?.leadAgentId ?? id;
  }

  private isTeammate(id: number): boolean {
    return this.store.get(id)?.leadAgentId !== undefined;
  }

  private readonly onBroadcast = (m: Record<string, unknown>): void => {
    const id = m.id as number;
    switch (m.type) {
      case 'agentToolStart': {
        const status = m.status;
        if (
          this.provider.subagentToolNames.has(String(m.toolName)) &&
          typeof status === 'string' &&
          status.startsWith(SPAWN_STATUS_PREFIX)
        )
          this.lastSpawn.set(this.leadOf(id), status.slice(SPAWN_STATUS_PREFIX.length));
        return;
      }
      case 'agentHandoff': {
        const to: DebateParticipant =
          typeof m.toId === 'number'
            ? { id: m.toId }
            : { id, parentToolId: m.parentToolId as string };
        const leadId = this.leadOf(id);
        const recent = this.recent.get(leadId) ?? new Map();
        this.recent.set(leadId, recent);
        // A message back to the lead is no debate seat for the lead.
        if (to.id !== leadId || to.parentToolId !== undefined)
          recent.set(keyOf(to), { p: to, at: this.now() });
        // Two teammates of the same lead arguing (neither is the lead).
        if (
          m.kind === 'message' &&
          to.parentToolId === undefined &&
          this.isTeammate(id) &&
          this.isTeammate(to.id) &&
          this.leadOf(to.id) === leadId
        )
          this.activity(leadId, [{ id }, to]);
        return;
      }
      case 'reviewRounds':
        if ((m.count as number) >= 2) this.activity(id, this.recentOf(id));
        return;
      case 'agentStatus': {
        const d = this.debates.get(id);
        if (!d) return;
        if (m.status === 'waiting' && m.awaitingInput === true) this.askOwner(d);
        else if (m.status === 'active' && d.awaitingFeedback) this.end(id);
        return;
      }
      case 'replyPending': {
        const d = this.debates.get(m.agentId as number);
        if (d && m.parentToolId === undefined) this.askOwner(d);
        return;
      }
      case 'agentToolDone':
      case 'subagentClear': {
        // A sub-agent finished: out of its lead's debate and of its recent spawns.
        const toolId = (m.toolId ?? m.parentToolId) as string | undefined;
        if (toolId === undefined) return;
        const key = `${id}:${toolId}`;
        this.recent.get(id)?.delete(key);
        const d = this.debates.get(id);
        if (d?.participants.delete(key)) this.shrunk(id, d);
        return;
      }
    }
  };

  private readonly onAgentRemoved = (id: number): void => {
    this.recent.delete(id);
    this.lastSpawn.delete(id);
    if (this.debates.has(id)) this.end(id);
    for (const recent of this.recent.values()) recent.delete(String(id));
    for (const [leadId, d] of this.debates) {
      let gone = false;
      for (const [key, p] of d.participants)
        if (p.id === id) gone = d.participants.delete(key) || gone;
      if (gone) this.shrunk(leadId, d);
    }
  };

  private recentOf(leadId: number): DebateParticipant[] {
    const recent = this.recent.get(leadId);
    if (!recent) return [];
    const cutoff = this.now() - DEBATE_WINDOW_MS;
    for (const [key, r] of recent) if (r.at < cutoff) recent.delete(key);
    return [...recent.values()].map((r) => r.p);
  }

  private activity(leadId: number, ps: DebateParticipant[]): void {
    let d = this.debates.get(leadId);
    // A debate the owner was asked about is over: new activity starts a new one.
    if (d?.awaitingFeedback) {
      clearTimeout(d.expiry);
      this.debates.delete(leadId);
      d = undefined;
    }
    const participants = new Map(d?.participants);
    for (const p of ps) participants.set(keyOf(p), p);
    if (participants.size < 2) {
      // Nothing to debate (and a waiting line, if any, is dropped).
      this.send();
      return;
    }
    const now = this.now();
    if (!d) {
      d = { participants, since: now, lastActivity: now, awaitingFeedback: false };
      this.debates.set(leadId, d);
    }
    d.participants = participants;
    d.lastActivity = now;
    const topic = this.lastSpawn.get(leadId);
    if (topic) d.topic = topic.length > TOPIC_MAX ? topic.slice(0, TOPIC_MAX) + '…' : topic;
    clearTimeout(d.expiry);
    d.expiry = setTimeout(() => this.expire(leadId), DEBATE_WINDOW_MS);
    d.expiry.unref?.();
    this.send();
  }

  private expire(leadId: number): void {
    const d = this.debates.get(leadId);
    if (!d || d.awaitingFeedback) return;
    if (this.now() - d.lastActivity >= DEBATE_WINDOW_MS) this.end(leadId);
  }

  private askOwner(d: Running): void {
    if (d.awaitingFeedback) return;
    d.awaitingFeedback = true;
    clearTimeout(d.expiry);
    this.send();
  }

  private shrunk(leadId: number, d: Running): void {
    if (d.participants.size < 2) this.end(leadId);
    else this.send();
  }

  private end(leadId: number): void {
    clearTimeout(this.debates.get(leadId)?.expiry);
    this.debates.delete(leadId);
    this.send();
  }

  /** Broadcast the state if it changed, at most once per DEBATE_THROTTLE_MS. */
  private send(): void {
    if (this.sendTimer) return;
    const wait = this.lastSentAt + DEBATE_THROTTLE_MS - this.now();
    if (wait > 0) {
      this.sendTimer = setTimeout(() => {
        this.sendTimer = undefined;
        this.send();
      }, wait);
      this.sendTimer.unref?.();
      return;
    }
    const message = this.message();
    const json = JSON.stringify(message);
    if (json === this.lastSent) return;
    this.lastSent = json;
    this.lastSentAt = this.now();
    this.store.broadcast({ ...message });
  }
}
