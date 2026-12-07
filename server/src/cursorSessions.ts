// Cursor agents in the office, from Cursor's hook events alone (watch only). Each conversation
// becomes a hooks-only agent named "Cursor"; its tool steps, sub-agents and end show like a
// Claude agent's. Sub-agents run as conversations of their own: their transcript path
// (`agent-transcripts/<parent>/subagents/<sub>.jsonl`) names the parent, and they are matched
// to the parent's open Subagent steps in order.

import * as fs from 'fs';
import * as path from 'path';

import type { AgentRuntime } from './agentRuntime.js';
import { createAgentState } from './agentState.js';
import type { AgentStateStore } from './agentStateStore.js';
import { assignPaletteIfNeeded } from './paletteAssigner.js';
import { cursorToolStatus, officeToolName } from './providers/hook/cursor/cursor.js';

/** A conversation with no event for this long is gone (an editor chat may never send its end). */
export const CURSOR_IDLE_END_MS = 30 * 60_000;
/** Silent this long, it is gone even mid-step (Cursor killed before the step's end). */
export const CURSOR_HARD_END_MS = 4 * CURSOR_IDLE_END_MS;
const SWEEP_MS = 60_000;
const SUBAGENT_PATH = /agent-transcripts[\\/]([^\\/]+)[\\/]subagents[\\/]([^\\/]+)\.jsonl$/;

interface Lead {
  agentId: number;
  root: string;
  lastAt: number;
  /** Open Subagent steps, oldest first; a sub-agent takes the first one no sub holds. */
  spawns: string[];
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
/** The same folder however it was named: real path (symlinks), any case where the disk ignores it. */
function canonical(dir: string): string {
  let real = path.resolve(dir);
  try {
    real = fs.realpathSync.native(real);
  } catch {
    // Gone or unreadable: compare the path as given.
  }
  return process.platform === 'darwin' || process.platform === 'win32' ? real.toLowerCase() : real;
}
const samePath = (a: string, b: string) => canonical(a) === canonical(b);

export class CursorSessions {
  private readonly leads = new Map<string, Lead>();
  private readonly subs = new Map<string, { lead: string; spawnId: string }>();
  /** Conversations the owner closed in the office: they stay closed. */
  private readonly closed = new Set<string>();
  private readonly sweep: ReturnType<typeof setInterval>;

  constructor(
    private readonly store: AgentStateStore,
    private readonly runtime: Pick<AgentRuntime, 'removeAgent' | 'watchAllSessions'>,
    /** This office's folder: sessions elsewhere show only with Watch All Sessions. */
    private readonly officeRoot: string,
  ) {
    this.sweep = setInterval(() => this.endIdle(), SWEEP_MS);
    this.sweep.unref?.();
  }

  dispose(): void {
    clearInterval(this.sweep);
  }

  handle(raw: Record<string, unknown>, now = Date.now()): void {
    const event = str(raw.hook_event_name);
    const conv = str(raw.conversation_id) ?? str(raw.session_id);
    if (!event || !conv || this.closed.has(conv)) return;
    const root = str(raw.workspace_root) ?? str(raw.cwd);
    const transcript = str(raw.transcript_path);
    const subPath = transcript ? SUBAGENT_PATH.exec(transcript) : null;

    if (subPath || this.subs.has(conv)) return this.handleSub(conv, subPath?.[1], raw, event);

    let lead = this.leads.get(conv);
    if (!lead) {
      // A conversation we don't know: a new chat (or one running before this office started),
      // unless it is a sub-agent's first step (no transcript path yet).
      if (event !== 'sessionStart' && !transcript) {
        const parent = root ? this.soleOpenSpawn(root) : undefined;
        if (parent) return this.handleSub(conv, parent, raw, event);
        return;
      }
      if (event === 'sessionEnd' || !root || !this.inScope(root)) return;
      lead = this.adopt(conv, root, now);
    }
    lead.lastAt = now;
    const id = lead.agentId;
    const agent = this.store.get(id);
    if (!agent) {
      // Closed from the office: forget it, and don't bring it back on its next event.
      this.leads.delete(conv);
      this.closed.add(conv);
      return;
    }

    const toolId = str(raw.tool_use_id);
    const toolName = str(raw.tool_name) ?? 'Tool';
    switch (event) {
      case 'preToolUse': {
        if (!toolId) return;
        const input = (raw.tool_input as Record<string, unknown>) ?? {};
        const status = cursorToolStatus(toolName, input);
        const name = officeToolName(toolName);
        if (name === 'Task') lead.spawns.push(toolId);
        agent.activeToolIds.add(toolId);
        agent.activeToolStatuses.set(toolId, status);
        agent.activeToolNames.set(toolId, name);
        agent.isWaiting = false;
        this.store.broadcast({ type: 'agentToolStart', id, toolId, status, toolName: name });
        this.store.broadcast({ type: 'agentStatus', id, status: 'active' });
        return;
      }
      case 'postToolUse':
      case 'postToolUseFailure': {
        if (!toolId) return;
        if (event === 'postToolUseFailure' && raw.is_interrupt !== true) {
          this.store.broadcast({ type: 'agentToolError', id, toolName: officeToolName(toolName) });
        }
        this.endTool(id, toolId);
        if (lead.spawns.includes(toolId)) {
          lead.spawns = lead.spawns.filter((s) => s !== toolId);
          for (const [sub, s] of this.subs) if (s.spawnId === toolId) this.subs.delete(sub);
          this.store.broadcast({ type: 'subagentClear', id, parentToolId: toolId });
        }
        return;
      }
      case 'stop':
        for (const t of [...agent.activeToolIds]) this.endTool(id, t);
        agent.isWaiting = true;
        this.store.broadcast({ type: 'agentToolsClear', id });
        this.store.broadcast({ type: 'agentStatus', id, status: 'waiting' });
        return;
      case 'sessionEnd':
        this.end(conv);
        return;
    }
  }

  private inScope(root: string): boolean {
    return this.runtime.watchAllSessions.current || samePath(root, this.officeRoot);
  }

  private adopt(conv: string, root: string, now: number): Lead {
    const id = this.store.nextAgentId.current++;
    const agent = createAgentState({
      id,
      sessionId: conv,
      isExternal: true,
      projectDir: root,
      jsonlFile: '',
      hookDelivered: true,
      hooksOnly: true,
      lastDataAt: now,
      directoryName: path.basename(root),
    });
    agent.agentName = 'Cursor';
    assignPaletteIfNeeded(agent, this.store);
    const lead: Lead = { agentId: id, root, lastAt: now, spawns: [] };
    this.leads.set(conv, lead);
    this.store.set(id, agent);
    return lead;
  }

  /** The one lead in `root` with an open, unheld Subagent step, when there is exactly one
   *  (its oldest unheld step then takes the sub-agent, as spawns start in order). */
  private soleOpenSpawn(root: string): string | undefined {
    const open = new Set<string>();
    for (const [conv, lead] of this.leads) {
      if (!samePath(lead.root, root)) continue;
      if (lead.spawns.some((s) => !this.spawnHeld(s))) open.add(conv);
    }
    return open.size === 1 ? [...open][0] : undefined;
  }

  private spawnHeld(spawnId: string): boolean {
    return [...this.subs.values()].some((s) => s.spawnId === spawnId);
  }

  private handleSub(
    conv: string,
    parentConv: string | undefined,
    raw: Record<string, unknown>,
    event: string,
  ): void {
    const toolId = str(raw.tool_use_id);
    // Only a tool step may claim a spawn: a late end event of a finished sub must not.
    if (!toolId) return;
    let sub = this.subs.get(conv);
    if (!sub) {
      const lead = parentConv ? this.leads.get(parentConv) : undefined;
      const spawnId = lead?.spawns.find((s) => !this.spawnHeld(s));
      if (!lead || !parentConv || !spawnId) return;
      sub = { lead: parentConv, spawnId };
      this.subs.set(conv, sub);
    }
    const lead = this.leads.get(sub.lead);
    if (!lead) return;
    lead.lastAt = Date.now();
    const base = { id: lead.agentId, parentToolId: sub.spawnId, toolId };
    if (event === 'preToolUse') {
      const input = (raw.tool_input as Record<string, unknown>) ?? {};
      const status = cursorToolStatus(str(raw.tool_name) ?? 'Tool', input);
      this.store.broadcast({ type: 'subagentToolStart', ...base, status });
    } else if (event === 'postToolUse' || event === 'postToolUseFailure') {
      this.store.broadcast({ type: 'subagentToolDone', ...base });
    }
  }

  private endTool(id: number, toolId: string): void {
    const agent = this.store.get(id);
    if (!agent?.activeToolIds.delete(toolId)) return;
    agent.activeToolStatuses.delete(toolId);
    agent.activeToolNames.delete(toolId);
    this.store.broadcast({ type: 'agentToolDone', id, toolId });
  }

  private end(conv: string): void {
    const lead = this.leads.get(conv);
    if (!lead) return;
    this.leads.delete(conv);
    for (const [sub, s] of this.subs) if (s.lead === conv) this.subs.delete(sub);
    this.runtime.removeAgent(lead.agentId, 'session-end');
  }

  /** Quiet for CURSOR_IDLE_END_MS with nothing running: gone (a long build keeps it). */
  private endIdle(now = Date.now()): void {
    for (const [conv, lead] of this.leads) {
      const running = (this.store.get(lead.agentId)?.activeToolIds.size ?? 0) > 0;
      const quiet = now - lead.lastAt;
      const idle = !running && lead.spawns.length === 0 && quiet > CURSOR_IDLE_END_MS;
      if (idle || quiet > CURSOR_HARD_END_MS) {
        this.end(conv);
      }
    }
  }
}
