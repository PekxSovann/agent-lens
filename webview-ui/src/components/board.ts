import type { AgentEndReason, AgentRole, EndedAgent } from '../../../core/src/messages.js';
import { ROLE_BADGE_TEXT } from '../office/badge.js';
import type { ReviewStamp, RoundCount } from '../office/challenges.js';
import { extractToolName } from '../office/toolUtils.js';
import type { ToolActivity } from '../office/types.js';

/** The Needs-you board's sections, in the order they show. */
export type BoardBucket = 'needsYou' | 'working' | 'done' | 'ended';

export const BOARD_SECTIONS: ReadonlyArray<{ bucket: BoardBucket; title: string; icon: string }> = [
  { bucket: 'needsYou', title: 'Needs you', icon: '!' },
  { bucket: 'working', title: 'Working', icon: '>' },
  { bucket: 'done', title: 'Done', icon: '✓' },
  { bucket: 'ended', title: 'Ended', icon: '×' },
];

export interface BucketInput {
  ended: boolean;
  /** Its own pending permission prompt. */
  permission: boolean;
  /** One of its sub-agents waits on a permission prompt. */
  childPermission: boolean;
  /** Claude is idle waiting on the owner's reply (idle_prompt). */
  awaitingInput: boolean;
  /** A tool is running, or the turn is active. */
  working: boolean;
}

/** Which section an agent belongs in. A permission prompt (its own or a sub-agent's)
 *  beats everything live; a running tool beats a stale awaiting-input flag. */
export function boardBucket(i: BucketInput): BoardBucket {
  if (i.ended) return 'ended';
  if (i.permission || i.childPermission) return 'needsYou';
  if (i.working) return 'working';
  if (i.awaitingInput) return 'needsYou';
  return 'done';
}

export interface BoardRow {
  /** Stable React key (an ended agent's id may still be live as a character). */
  key: string;
  id: number;
  bucket: BoardBucket;
  /** A sub-agent, drawn under its parent. */
  child: boolean;
  /** The character is in the office, so a click can select it. */
  selectable: boolean;
  label: string;
  /** Role badge text + team name, as on the character's badge. */
  badge?: string;
  /** What it waits for or does. */
  detail: string;
  /** When an ended agent ended (ms epoch). */
  endedAt?: number;
  /** When it entered this section (ms epoch): set by trackSince. */
  since?: number;
  /** Its last review verdict (a reviewer's, or a lead's gone reviewer sub-agent's). */
  verdict?: BoardVerdict;
  /** A lead's review rounds. */
  rounds?: RoundCount[];
}

export type BoardVerdict = Pick<ReviewStamp, 'verdict' | 'evidence' | 'reviewer'>;

export interface BoardLiveAgent {
  id: number;
  label: string;
  badge?: string;
  tools?: ToolActivity[];
  /** agentStatuses: 'waiting' or absent (active). */
  status?: string;
  seenActivity: boolean;
  awaitingInput: boolean;
  /** The character shows a permission bubble (covers prompts with no tracked tool). */
  permissionBubble: boolean;
  verdict?: BoardVerdict;
  rounds?: RoundCount[];
}

export interface BoardSubagent {
  id: number;
  parentAgentId: number;
  /** The parent's tool that spawned it. */
  parentToolId: string;
  label: string;
  badge?: string;
  permission: boolean;
  /** Its newest running tool's status text, if any. */
  activeStatus?: string;
  verdict?: BoardVerdict;
}

const END_REASON_TEXT: Record<AgentEndReason, string> = {
  'session-end': 'Session ended',
  closed: 'Closed',
  stale: 'Gone (transcript or terminal missing)',
  'left-team': 'Left its team',
  finished: 'Finished its task',
};

export function badgeText(role?: AgentRole, teamName?: string): string | undefined {
  if (!role) return undefined;
  const text = ROLE_BADGE_TEXT[role] ?? role.toUpperCase();
  return teamName ? `${text} · ${teamName}` : text;
}

export function agentLabel(id: number, agentName?: string, directoryName?: string): string {
  return agentName || directoryName || `Agent ${id}`;
}

/** Every agent in its section, sub-agents right under their parent; ended agents that
 *  are gone from the office after the live ones, newest first. */
export function buildBoard(
  agents: BoardLiveAgent[],
  subagents: BoardSubagent[],
  ended: EndedAgent[],
): Record<BoardBucket, BoardRow[]> {
  const out: Record<BoardBucket, BoardRow[]> = { needsYou: [], working: [], done: [], ended: [] };
  const endedById = new Map(ended.map((e) => [e.id, e]));
  for (const a of agents) {
    const mine = subagents.filter((s) => s.parentAgentId === a.id);
    const spawnTools = new Set(mine.map((s) => s.parentToolId));
    // A prompt marks every running tool waiting: the agent's own tool (not a spawn)
    // is the one to name. Only without one is it a sub-agent's: its spawning tool
    // waits (all a reconnecting office learns), or the sub-agent said so itself.
    const waiting = a.tools?.filter((t) => t.permissionWait && !t.done) ?? [];
    const ownTool = waiting.find((t) => !spawnTools.has(t.toolId));
    const subs = mine.map((s) => ({
      ...s,
      permission: s.permission || (!ownTool && waiting.some((t) => t.toolId === s.parentToolId)),
    }));
    const running = a.tools?.filter((t) => !t.done) ?? [];
    const endedEntry = endedById.get(a.id);
    const childPermission = subs.some((s) => s.permission);
    const permission = ownTool !== undefined || (a.permissionBubble && !childPermission);
    const bucket = boardBucket({
      ended: endedEntry !== undefined,
      permission,
      childPermission,
      awaitingInput: a.awaitingInput,
      working: running.length > 0 || (a.seenActivity && a.status !== 'waiting'),
    });
    let detail: string;
    if (bucket === 'ended') detail = END_REASON_TEXT[endedEntry!.reason];
    else if (permission)
      detail = `Permission: ${(ownTool && extractToolName(ownTool.status)) || 'a tool'}`;
    else if (childPermission) detail = 'A sub-agent needs permission';
    else if (bucket === 'working') detail = running[running.length - 1]?.status ?? 'Working';
    else if (bucket === 'needsYou') detail = 'Waiting for your reply';
    else detail = a.seenActivity ? 'Turn finished' : 'Idle';
    out[bucket].push({
      key: String(a.id),
      id: a.id,
      bucket,
      child: false,
      selectable: true,
      label: a.label,
      badge: a.badge,
      detail,
      endedAt: endedEntry?.endedAt,
      ...(a.verdict ? { verdict: a.verdict } : {}),
      ...(a.rounds?.length ? { rounds: a.rounds } : {}),
    });
    for (const s of subs) {
      out[bucket].push({
        key: `${a.id}:${s.id}`,
        id: s.id,
        bucket,
        child: true,
        selectable: true,
        label: s.label,
        badge: s.badge,
        detail: s.permission ? 'Permission needed' : (s.activeStatus ?? 'Idle'),
        ...(s.verdict ? { verdict: s.verdict } : {}),
      });
    }
  }
  const live = new Set(agents.map((a) => a.id));
  for (const e of [...ended].reverse()) {
    if (live.has(e.id)) continue;
    out.ended.push({
      key: `ended:${e.id}:${e.endedAt}`,
      id: e.id,
      bucket: 'ended',
      child: false,
      selectable: false,
      label: agentLabel(e.id, e.agentName, e.directoryName),
      badge: badgeText(e.role, e.teamName),
      detail: END_REASON_TEXT[e.reason],
      endedAt: e.endedAt,
    });
  }
  return out;
}

export interface SinceEntry {
  bucket: BoardBucket;
  at: number;
}

/**
 * Set every row's `since`: an ended agent's end, else when it entered its section.
 * `entered` remembers that across rebuilds (run on every rebuild, board open or not,
 * so the time is right when it opens); rows that are gone are forgotten.
 */
export function trackSince(
  entered: Map<string, SinceEntry>,
  sections: Record<BoardBucket, BoardRow[]>,
  now: () => number,
): void {
  const present = new Set<string>();
  for (const rows of Object.values(sections)) {
    for (const row of rows) {
      present.add(row.key);
      if (row.endedAt !== undefined) {
        row.since = row.endedAt;
        continue;
      }
      let seen = entered.get(row.key);
      if (!seen || seen.bucket !== row.bucket) {
        seen = { bucket: row.bucket, at: now() };
        entered.set(row.key, seen);
      }
      row.since = seen.at;
    }
  }
  for (const key of entered.keys()) if (!present.has(key)) entered.delete(key);
}

/** "just now", "5 min", "2 h", "1 d": time since `then`. */
export function formatSince(then: number, now: number): string {
  const min = Math.floor(Math.max(0, now - then) / 60_000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  return h < 24 ? `${h} h` : `${Math.floor(h / 24)} d`;
}
