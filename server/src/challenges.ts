/**
 * Handoffs and challenges: who hands work to whom (`agentHandoff`), what a reviewer
 * decided (`reviewVerdict`), and how many times a lead sent work to each reviewer
 * since the owner's last prompt (`reviewRounds`).
 *
 * Fed by the transcript parser (tool_use blocks with their real ids, assistant text,
 * user prompts) and by the SubagentStop hook (a sub-agent's last message). Everything
 * goes out through store.broadcast, so it gets the redaction pass. Only agents whose
 * resolved role is reviewer get a verdict or count a round: a builder writing
 * "VERDICT: PASS" about its own work is no review.
 */

import * as path from 'path';

import type { AgentRole, ReviewRounds, ReviewVerdict } from '../../core/src/messages.js';
import type { HookProvider } from '../../core/src/provider.js';
import type { AgentStateStore } from './agentStateStore.js';
import { parseVerdict } from './reviewVerdict.js';
import type { AgentState } from './types.js';

/** The role `name` (a sub-agent type or teammate name) has in agent `agentId`'s Directory. */
export type RoleOf = (agentId: number, name: string) => AgentRole | undefined;

const SEND_MESSAGE_TOOL = 'SendMessage';
/** The name a team's lead goes by as a SendMessage recipient: the lead's member name in
 *  ~/.claude/teams/<team>/config.json (as in this repo's team fixtures and e2e tests). */
export const LEAD_MEMBER_NAME = 'team-lead';
/** Most tool ids remembered for dedupe, and most spawns remembered per agent. */
export const MAX_SEEN_TOOLS = 2000;
export const MAX_SPAWNS_PER_AGENT = 500;

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

export class Challenges {
  /** Last verdict per agent (`id`) or sub-agent (`id:parentToolId`), resent on connect. */
  private readonly verdicts = new Map<string, ReviewVerdict>();
  /** Review rounds: lead id → reviewer → count. */
  private readonly rounds = new Map<number, Map<string, number>>();
  /** Tool ids already counted or handed off (a transcript can be read twice). */
  private readonly seenTools = new Set<string>();
  /** Spawn tool id → reviewer key, per lead, to place a sub-agent's verdict. */
  private readonly spawns = new Map<number, Map<string, string>>();
  /** Named spawns waiting for their teammate character: `${leadId}:${name}`. */
  private readonly pendingTeammates = new Set<string>();

  constructor(
    private readonly store: AgentStateStore,
    private readonly provider: Pick<HookProvider, 'subagentToolNames' | 'team'>,
    private readonly roleOf: RoleOf,
    private readonly now: () => number = Date.now,
  ) {
    store.on('agentRemoved', this.onAgentRemoved);
    store.on('agentAdded', this.onAgentAdded);
    store.on('broadcast', this.onBroadcast);
  }

  dispose(): void {
    this.store.off('agentRemoved', this.onAgentRemoved);
    this.store.off('agentAdded', this.onAgentAdded);
    this.store.off('broadcast', this.onBroadcast);
  }

  /** What a connecting office needs: live verdicts (not those a later turn cleared) and
   *  current round counts. */
  messages(): Array<ReviewVerdict | ReviewRounds> {
    const out: Array<ReviewVerdict | ReviewRounds> = [...this.verdicts.values()];
    for (const [id, byReviewer] of this.rounds)
      for (const [reviewer, count] of byReviewer)
        out.push({ type: 'reviewRounds', id, reviewer, count });
    return out;
  }

  // ── Transcript ────────────────────────────────────────────────────

  /** A tool_use block in agent `agentId`'s transcript. */
  toolUse(agentId: number, toolId: string, toolName: string, input: Record<string, unknown>): void {
    const agent = this.store.get(agentId);
    if (!agent || this.seenTools.has(toolId)) return;
    const leadId = agent.leadAgentId ?? agentId;
    if (this.provider.subagentToolNames.has(toolName)) {
      this.seen(toolId);
      const name = str(input.name);
      const key = name ?? str(input.subagent_type) ?? 'general-purpose';
      const spawns = this.spawnsOf(agentId);
      spawns.set(toolId, key);
      // Oldest first (insertion order): a long session keeps only its recent spawns.
      if (spawns.size > MAX_SPAWNS_PER_AGENT) spawns.delete(spawns.keys().next().value!);
      if (name && (this.provider.team?.namesTeammate?.(toolName, input) ?? false)) {
        const teammate = this.teammate(leadId, name);
        if (teammate !== undefined) this.handoff(agentId, { toId: teammate }, 'spawn');
        else this.pendingTeammates.add(`${leadId}:${name}`);
      } else {
        this.handoff(agentId, { parentToolId: toolId }, 'spawn');
      }
      this.countRound(agentId, leadId, key);
    } else if (toolName === SEND_MESSAGE_TOOL) {
      // Current CLIs name the recipient `to`; older ones `recipient`.
      const to = str(input.to) ?? str(input.recipient);
      if (to === undefined) return;
      // A teammate answering its lead (the lead has no agentName of its own).
      const toLead = to === LEAD_MEMBER_NAME && agent.leadAgentId !== undefined;
      const target = toLead ? leadId : this.teammate(leadId, to);
      if (target === undefined || target === agentId) return;
      this.seen(toolId);
      this.handoff(agentId, { toId: target }, 'message');
      // A round is work sent TO a reviewer; never a message to the lead.
      if (!toLead) this.countRound(agentId, leadId, to);
    }
  }

  /** Assistant text in agent `agentId`'s own transcript (a teammate's verdict lands here). */
  assistantText(agentId: number, text: string): void {
    const agent = this.store.get(agentId);
    if (!agent?.agentName || !this.isReviewer(agentId, agent.agentName)) return;
    this.verdict(String(agentId), { id: agentId, reviewer: agent.agentName }, text);
  }

  /** The owner prompted agent `agentId` (the transcript parser decides what is the
   *  owner's: see isOwnerPrompt there): a lead's review rounds start over. */
  userPrompt(agentId: number): void {
    const agent = this.store.get(agentId);
    if (!agent || agent.leadAgentId !== undefined) return;
    this.resetRounds(agentId);
  }

  // ── Hooks ─────────────────────────────────────────────────────────

  /**
   * SubagentStop on lead `leadId`'s session: a sub-agent of type `agentType` finished.
   * Its stamp goes on the sub-agent whose transcript stopped (by its sidecar), else on
   * the only running spawn of that type; with several running and no way to tell which
   * stopped, on the lead (no parentToolId) rather than on a guess.
   */
  subagentStop(
    leadId: number,
    stop: { agentType?: string; message?: string; transcriptPath?: string },
  ): void {
    const { agentType, message } = stop;
    if (!agentType || !message || !this.isReviewer(leadId, agentType)) return;
    const lead = this.store.get(leadId);
    if (!lead) return;
    // A teammate's verdict comes from its own transcript (assistantText).
    if (this.teammate(leadId, agentType) !== undefined) return;
    const spawns = this.spawns.get(leadId) ?? new Map<string, string>();
    const fromSidecar = this.spawnOfTranscript(lead, stop.transcriptPath);
    const running = [...spawns]
      .filter(([toolId, key]) => key === agentType && lead.activeToolNames.has(toolId))
      .map(([toolId]) => toolId);
    const parentToolId =
      fromSidecar !== undefined && spawns.has(fromSidecar)
        ? fromSidecar
        : running.length === 1
          ? running[0]
          : undefined;
    // An older round's stamp of this reviewer goes; a parallel one still running stays.
    for (const [key, v] of this.verdicts) {
      if (v.id !== leadId || v.reviewer !== agentType) continue;
      if (v.parentToolId === undefined || !lead.activeToolNames.has(v.parentToolId))
        this.verdicts.delete(key);
    }
    const key = parentToolId === undefined ? String(leadId) : `${leadId}:${parentToolId}`;
    this.verdict(key, { id: leadId, parentToolId, reviewer: agentType }, message);
  }

  // ── Internals ─────────────────────────────────────────────────────

  private verdict(
    key: string,
    who: Pick<ReviewVerdict, 'id' | 'parentToolId' | 'reviewer'>,
    text: string,
  ): void {
    const parsed = parseVerdict(text);
    if (!parsed) return;
    const message: ReviewVerdict = {
      type: 'reviewVerdict',
      id: who.id,
      ...(who.parentToolId !== undefined ? { parentToolId: who.parentToolId } : {}),
      ...(who.reviewer !== undefined ? { reviewer: who.reviewer } : {}),
      ...parsed,
      at: this.now(),
    };
    this.verdicts.set(key, message);
    // Sent to every office, --public-view viewers included, like tool statuses: the
    // evidence is one redacted line cut to 120 characters, never the message itself.
    this.store.broadcast({ ...message });
  }

  private handoff(
    fromId: number,
    to: { toId: number } | { parentToolId: string },
    kind: 'spawn' | 'message',
  ): void {
    this.store.broadcast({ type: 'agentHandoff', id: fromId, ...to, kind });
  }

  private countRound(askerId: number, leadId: number, reviewer: string): void {
    if (!this.isReviewer(askerId, reviewer)) return;
    const byReviewer = this.rounds.get(leadId) ?? new Map<string, number>();
    this.rounds.set(leadId, byReviewer);
    const count = (byReviewer.get(reviewer) ?? 0) + 1;
    byReviewer.set(reviewer, count);
    this.store.broadcast({ type: 'reviewRounds', id: leadId, reviewer, count });
  }

  private resetRounds(leadId: number): void {
    const byReviewer = this.rounds.get(leadId);
    if (!byReviewer) return;
    this.rounds.delete(leadId);
    for (const reviewer of byReviewer.keys())
      this.store.broadcast({ type: 'reviewRounds', id: leadId, reviewer, count: 0 });
  }

  private isReviewer(agentId: number, name: string): boolean {
    return this.roleOf(agentId, name) === 'reviewer';
  }

  private seen(toolId: string): void {
    this.seenTools.add(toolId);
    if (this.seenTools.size > MAX_SEEN_TOOLS)
      this.seenTools.delete(this.seenTools.values().next().value!);
  }

  /** The spawn a stopped sub-agent's transcript belongs to: only a transcript in the
   *  lead's own project folder (the path comes from a hook payload). */
  private spawnOfTranscript(lead: AgentState, transcriptPath?: string): string | undefined {
    if (!transcriptPath || !lead.projectDir) return undefined;
    const inside = path
      .resolve(transcriptPath)
      .startsWith(path.resolve(lead.projectDir) + path.sep);
    return inside ? this.provider.team?.spawnToolIdOfTranscript?.(transcriptPath) : undefined;
  }

  private spawnsOf(agentId: number): Map<string, string> {
    let m = this.spawns.get(agentId);
    if (!m) this.spawns.set(agentId, (m = new Map()));
    return m;
  }

  /** The teammate called `name` in lead `leadId`'s team (the lead itself is no teammate). */
  private teammate(leadId: number, name: string): number | undefined {
    for (const [id, a] of this.store) if (isTeammateOf(a, leadId, name)) return id;
    return undefined;
  }

  private readonly onAgentRemoved = (id: number): void => {
    for (const [key, v] of this.verdicts) if (v.id === id) this.verdicts.delete(key);
    this.rounds.delete(id);
    this.spawns.delete(id);
    for (const key of this.pendingTeammates)
      if (key.startsWith(`${id}:`)) this.pendingTeammates.delete(key);
  };

  /** A teammate's next turn takes its own verdict off the offices: not resent. A verdict
   *  placed on a lead for its sub-agent is no turn of the lead's, so it stays. */
  private readonly onBroadcast = (message: Record<string, unknown>): void => {
    if (message.type !== 'agentStatus' || message.status !== 'active') return;
    const id = message.id as number;
    const v = this.verdicts.get(String(id));
    if (v && v.parentToolId === undefined && isOwnVerdict(v, this.store.get(id)))
      this.verdicts.delete(String(id));
  };

  /** A teammate character appeared: the document of its pending spawn travels now (the
   *  office waits for the character, as this may run before its agentCreated goes out). */
  private readonly onAgentAdded = (id: number, agent: AgentState): void => {
    const { leadAgentId, agentName } = agent;
    if (leadAgentId === undefined || !agentName) return;
    if (this.pendingTeammates.delete(`${leadAgentId}:${agentName}`))
      this.handoff(leadAgentId, { toId: id }, 'spawn');
  };
}

/** A reviewer's verdict on itself (a teammate), not one placed on its lead. */
function isOwnVerdict(v: ReviewVerdict, agent: AgentState | undefined): boolean {
  return !!agent?.agentName && v.reviewer === agent.agentName;
}

function isTeammateOf(a: AgentState, leadId: number, name: string): boolean {
  return a.leadAgentId === leadId && a.agentName === name;
}
