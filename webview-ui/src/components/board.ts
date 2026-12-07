import type {
  AgentEndReason,
  AgentRole,
  Debate,
  EndedAgent,
  ScheduleItem,
  ScheduleSource,
  TokenCounts,
} from '../../../core/src/messages.js';
import { NOTE_HISTORY_MAX, QUIET_AFTER_MS } from '../constants.js';
import { ROLE_BADGE_TEXT } from '../office/badge.js';
import type { ReviewStamp, RoundCount } from '../office/challenges.js';
import { extractToolName } from '../office/toolUtils.js';
import type { ToolActivity } from '../office/types.js';
import type { ToolErrorMark } from './replies.js';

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
  /** An answer card waits on the owner (its own or a sub-agent's). */
  replyPending?: boolean;
}

/** Which section an agent belongs in. A permission prompt (its own or a sub-agent's)
 *  beats everything live; a running tool beats a stale awaiting-input flag. */
export function boardBucket(i: BucketInput): BoardBucket {
  if (i.ended) return 'ended';
  if (i.permission || i.childPermission || i.replyPending) return 'needsYou';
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
  /** A sub-agent's lead and spawning tool (where its answer cards go). */
  parentAgentId?: number;
  parentToolId?: string;
  /** Its last tool call failed ("Bash failed: …"), until its next tool or turn end. */
  toolError?: ToolErrorMark;
  /** The character is in the office, so a click can select it. */
  selectable: boolean;
  /** Watched only: the office can't message it. */
  watchOnly?: boolean;
  label: string;
  /** Role badge text + team name, as on the character's badge. */
  badge?: string;
  /** What it waits for or does. */
  detail: string;
  /** Its latest note: the text it wrote between tool calls (agentNote). */
  note?: string;
  /** Its recent notes, oldest first (the latest is `note`). */
  notes?: string[];
  /** When an ended agent ended (ms epoch). */
  endedAt?: number;
  /** When it entered this section (ms epoch): set by trackSince. */
  since?: number;
  /** Its last review verdict (a reviewer's, or a lead's gone reviewer sub-agent's). */
  verdict?: BoardVerdict;
  /** A lead's review rounds. */
  rounds?: RoundCount[];
  /** Its own running token total (agentTokens). */
  tokens?: TokenCounts;
  /** A lead with sub-agents: its total plus theirs. */
  sessionTokens?: TokenCounts;
}

export type BoardVerdict = Pick<ReviewStamp, 'verdict' | 'evidence' | 'reviewer'>;

export interface BoardLiveAgent {
  id: number;
  /** Watched from hooks only (a Cursor agent): no message box. */
  watchOnly?: boolean;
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
  tokens?: TokenCounts;
  /** Its sub-agents' totals, finished ones included (subTokensOf). */
  subTokens?: TokenCounts[];
  /** The kind of its own oldest answer card, if any. */
  reply?: 'permission' | 'question';
  toolError?: ToolErrorMark;
  /** Its recent agentNotes, oldest first. */
  notes?: string[];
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
  tokens?: TokenCounts;
  reply?: 'permission' | 'question';
  toolError?: ToolErrorMark;
  /** Its recent agentNotes, oldest first. */
  notes?: string[];
}

const REPLY_TEXT = { permission: 'Permission: answer here', question: 'Question for you' } as const;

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
    const childReply = subs.some((s) => s.reply);
    const bucket = boardBucket({
      ended: endedEntry !== undefined,
      permission,
      childPermission,
      awaitingInput: a.awaitingInput,
      working: running.length > 0 || (a.seenActivity && a.status !== 'waiting'),
      replyPending: a.reply !== undefined || childReply,
    });
    let detail: string;
    if (bucket === 'ended') detail = END_REASON_TEXT[endedEntry!.reason];
    else if (a.reply) detail = REPLY_TEXT[a.reply];
    else if (permission)
      detail = `Permission: ${(ownTool && extractToolName(ownTool.status)) || 'a tool'}`;
    else if (childPermission) detail = 'A sub-agent needs permission';
    else if (childReply) detail = 'A sub-agent needs you';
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
      ...(a.watchOnly ? { watchOnly: true } : {}),
      badge: a.badge,
      detail,
      endedAt: endedEntry?.endedAt,
      ...(a.toolError && bucket !== 'ended' ? { toolError: a.toolError } : {}),
      ...(a.notes?.length && bucket !== 'ended' ? { note: a.notes.at(-1), notes: a.notes } : {}),
      ...(a.verdict ? { verdict: a.verdict } : {}),
      ...(a.rounds?.length ? { rounds: a.rounds } : {}),
      ...(a.tokens ? { tokens: a.tokens } : {}),
      ...(a.subTokens?.length ? { sessionTokens: sumTokens([a.tokens, ...a.subTokens]) } : {}),
    });
    for (const s of subs) {
      out[bucket].push({
        key: `${a.id}:${s.id}`,
        id: s.id,
        bucket,
        child: true,
        parentAgentId: a.id,
        parentToolId: s.parentToolId,
        selectable: true,
        label: s.label,
        badge: s.badge,
        detail: s.reply
          ? REPLY_TEXT[s.reply]
          : s.permission
            ? 'Permission needed'
            : (s.activeStatus ?? 'Idle'),
        ...(s.toolError ? { toolError: s.toolError } : {}),
        ...(s.notes?.length ? { note: s.notes.at(-1), notes: s.notes } : {}),
        ...(s.verdict ? { verdict: s.verdict } : {}),
        ...(s.tokens ? { tokens: s.tokens } : {}),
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

/** "Quiet for 3 min, maybe stuck": a working agent (not a sub-agent row: their news comes
 *  under the lead's id) that has sent nothing for QUIET_AFTER_MS. "Maybe": a long Bash
 *  or test run is quiet too. Undefined when it isn't quiet or nothing was heard yet. */
export function quietText(
  row: Pick<BoardRow, 'bucket' | 'child'>,
  lastActivity: number | undefined,
  now: number,
): string | undefined {
  if (row.bucket !== 'working' || row.child || lastActivity === undefined) return undefined;
  if (now - lastActivity < QUIET_AFTER_MS) return undefined;
  return `Quiet for ${formatSince(lastActivity, now)}, maybe stuck`;
}

/** Per agent: the tool events and last status already counted as activity. */
export interface ActivitySeen {
  keys: Set<string>;
  status?: string;
}

const SEEN_KEYS_MAX = 2000;

/**
 * Is this message news of work, seen for the first time? Only tool starts/ends/prompts and
 * status changes count, each once: a reconnect replays the same tool ids and statuses (and
 * badges, tokens, context), which must neither reset "maybe stuck" nor move the camera.
 */
export function freshActivity(
  seen: Map<number, ActivitySeen>,
  msg: { type: string; id?: unknown; toolId?: unknown; parentToolId?: unknown; status?: unknown },
): boolean {
  if (typeof msg.id !== 'number') return false;
  if (msg.type === 'agentClosed') {
    seen.delete(msg.id);
    return false;
  }
  let entry = seen.get(msg.id);
  if (!entry) seen.set(msg.id, (entry = { keys: new Set() }));
  if (msg.type === 'agentStatus') {
    if (typeof msg.status !== 'string' || msg.status === entry.status) return false;
    entry.status = msg.status;
    return true;
  }
  if (!/^(agent|subagent)Tool(Start|Done|Permission)$/.test(msg.type)) return false;
  const key = `${msg.type}:${String(msg.parentToolId ?? '')}:${String(msg.toolId ?? '')}`;
  if (entry.keys.has(key)) return false;
  if (entry.keys.size >= SEEN_KEYS_MAX) entry.keys.clear(); // shortcut: a very long session may re-count one replay after this
  entry.keys.add(key);
  return true;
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

// -- Token counts (agentTokens). Counts, not money: the owner's plan is flat-priced. --

export function sumTokens(list: Array<TokenCounts | undefined>): TokenCounts {
  const t: TokenCounts = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  for (const x of list) {
    if (!x) continue;
    t.input += x.input;
    t.output += x.output;
    t.cacheRead += x.cacheRead;
    t.cacheWrite += x.cacheWrite;
  }
  return t;
}

export const totalTokens = (t: TokenCounts): number =>
  t.input + t.output + t.cacheRead + t.cacheWrite;

/** 950, 12k, 1.2M: short enough for a badge. */
export function formatTokens(n: number): string {
  if (n < 1000) return String(n);
  const [v, unit] = n < 999_500 ? [n / 1000, 'k'] : [n / 1_000_000, 'M'];
  return `${v < 10 ? v.toFixed(1).replace(/\.0$/, '') : Math.round(v)}${unit}`;
}

/** "1.2M tokens (in 1.1k · out 80k · cache 900k read, 20k write)": tooltip and screen-reader text. */
export function tokensLabel(t: TokenCounts): string {
  const f = formatTokens;
  return `${f(totalTokens(t))} tokens (in ${f(t.input)} · out ${f(t.output)} · cache ${f(t.cacheRead)} read, ${f(t.cacheWrite)} write)`;
}

/** agentTokens state, by badgeKey: an agent ("3") or its sub-agent ("3:toolu_x"). */
export type TokensByKey = Record<string, TokenCounts>;

const ownsKey = (id: number, key: string) => key.startsWith(`${id}:`);

/** Every sub-agent total under a lead, the finished ones too (their entries stay). */
export function subTokensOf(tokens: TokensByKey, id: number): TokenCounts[] {
  return Object.entries(tokens)
    .filter(([key]) => ownsKey(id, key))
    .map(([, t]) => t);
}

/**
 * Fold one agentTokens message in. Totals only grow, except when an agent moves to
 * another transcript (the server starts it over): a smaller lead total drops its
 * old sub-agents with it, they belonged to the previous session.
 */
export function applyAgentTokens(
  prev: TokensByKey,
  key: string,
  id: number,
  parentToolId: string | undefined,
  tokens: TokenCounts,
): TokensByKey {
  const old = prev[key];
  const reset = parentToolId === undefined && old && totalTokens(tokens) < totalTokens(old);
  const next = reset ? dropAgentTokens(prev, id, true) : { ...prev };
  next[key] = tokens;
  return next;
}

/** One agentNote into a key's history: newest last, a repeat of the last one skipped, capped. */
export function pushNote(
  prev: string[] | undefined,
  text: string,
  max = NOTE_HISTORY_MAX,
): string[] {
  if (prev?.at(-1) === text) return prev;
  return [...(prev ?? []), text].slice(-max);
}

/** Forget a closed agent's totals and its sub-agents' (or only the sub-agents'); notes too. */
export function dropAgentTokens<T>(
  prev: Record<string, T>,
  id: number,
  subsOnly = false,
): Record<string, T> {
  return Object.fromEntries(
    Object.entries(prev).filter(([key]) => !ownsKey(id, key) && (subsOnly || key !== String(id))),
  );
}

/**
 * The board's summary line: every total the office holds (closed agents are dropped
 * on agentClosed, finished sub-agents stay), then per office team, biggest first.
 * `teamOf` names a key's team; keys without one count only in `all`. Null when
 * nothing has reported tokens yet.
 */
export function boardTokenTotals(
  tokens: TokensByKey,
  teamOf: (key: string) => string | undefined,
): { all: TokenCounts; teams: Array<{ team: string; tokens: TokenCounts }> } | null {
  const entries = Object.entries(tokens);
  if (entries.length === 0) return null;
  const byTeam = new Map<string, TokenCounts[]>();
  for (const [key, t] of entries) {
    const team = teamOf(key);
    if (!team) continue;
    byTeam.set(team, [...(byTeam.get(team) ?? []), t]);
  }
  const teams = [...byTeam].map(([team, list]) => ({ team, tokens: sumTokens(list) }));
  teams.sort((a, b) => totalTokens(b.tokens) - totalTokens(a.tokens));
  return { all: sumTokens(entries.map(([, t]) => t)), teams };
}

// -- Debate room (debateState) --

export interface DebateLine {
  leadId: number;
  /** Each participant's board label, in the server's order. */
  names: string[];
  since?: number;
  topic?: string;
  /** It ended because the lead asked the owner. */
  waiting: boolean;
  /** The first participant in the office: what a click follows. */
  first?: BoardRow;
}

/** The board's Debate lines, one per debate. A participant is found among the live rows
 *  (a sub-agent by its lead and spawn tool); one gone from the board is still named. */
export function debateLines(debates: Debate[], rows: BoardRow[]): DebateLine[] {
  const live = rows.filter((r) => r.bucket !== 'ended');
  const agentRow = (id: number) => live.find((r) => !r.child && r.id === id);
  return debates
    .filter((d) => d.participants.length > 0)
    .map((debate) => debateLine(debate, live, agentRow));
}

function debateLine(
  debate: Debate,
  live: BoardRow[],
  agentRow: (id: number) => BoardRow | undefined,
): DebateLine {
  const found = debate.participants.map((p) =>
    p.parentToolId === undefined
      ? agentRow(p.id)
      : live.find((r) => r.parentAgentId === p.id && r.parentToolId === p.parentToolId),
  );
  const nameOf = (r: BoardRow | undefined, i: number): string => {
    if (r) return r.label;
    const p = debate.participants[i];
    const owner = agentRow(p.id)?.label ?? `Agent #${p.id}`;
    return p.parentToolId === undefined ? owner : `sub-agent of ${owner}`;
  };
  return {
    leadId: debate.leadId,
    names: found.map(nameOf),
    since: debate.since,
    topic: debate.topic,
    waiting: debate.awaitingFeedback === true,
    first: found.find((r) => r?.selectable) ?? agentRow(debate.leadId),
  };
}

/** "Debate: a, b — 3 min — topic", or "Waiting for your feedback: a, b — topic". */
export function debateText(line: DebateLine, now: number): string {
  const parts = [
    `${line.waiting ? 'Waiting for your feedback' : 'Debate'}: ${line.names.join(', ')}`,
  ];
  if (!line.waiting && line.since !== undefined) parts.push(formatSince(line.since, now));
  if (line.topic) parts.push(line.topic);
  return parts.join(' — ');
}

// -- Scheduler room (schedules) --

/** Each schedule source's icon and word (never the icon alone). */
export const SCHEDULE_SOURCE: Record<ScheduleSource, { icon: string; word: string }> = {
  desktop: { icon: '🖥', word: 'Claude app' },
  loop: { icon: '↻', word: '/loop' },
  cron: { icon: '⏱', word: 'cron' },
  launchd: { icon: '⚙', word: 'launchd' },
};

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const pad2 = (n: number) => String(n).padStart(2, '0');

/** "in 2 h (14:00)", "in 3 days (Tue 09:00)", or the item's note when the time is unknown. */
export function nextRunText(
  item: Pick<ScheduleItem, 'nextRunAt' | 'nextRunNote'>,
  now: number,
): string {
  if (item.nextRunAt === undefined) return item.nextRunNote ?? 'next run unknown';
  const at = new Date(item.nextRunAt);
  const mins = Math.round((item.nextRunAt - now) / 60_000);
  const rel =
    mins < 1
      ? 'in under a minute'
      : mins < 60
        ? `in ${mins} min`
        : mins < 48 * 60
          ? `in ${Math.round(mins / 60)} h`
          : `in ${Math.round(mins / 1440)} days`;
  const time = `${pad2(at.getHours())}:${pad2(at.getMinutes())}`;
  const sameDay = new Date(now).toDateString() === at.toDateString();
  return `${rel} (${sameDay ? time : `${WEEKDAYS[at.getDay()]} ${time}`})`;
}

/** One helper in a lead's recap: who (its role and team), its task, what it does now. */
export interface RecapLine {
  row: BoardRow;
  who: string;
  task: string;
  now: string;
  /** Its latest note, if it wrote one. */
  note?: string;
  /** Its recent notes, oldest first. */
  notes: string[];
  needsYou: boolean;
}

/** Per lead with sub-agents, the recap the office shows: `leadId` alone, or every lead whose
 *  helpers are still at it. At most `max` lines per lead (the rest counted in `more`). */
export function helperRecaps(
  sections: Record<BoardBucket, BoardRow[]>,
  leadId: number | null,
  max = 6,
): Array<{ lead: BoardRow; lines: RecapLine[]; more: number }> {
  const rows = Object.values(sections).flat();
  // A selected helper shows its lead's recap.
  const picked = rows.find((r) => r.child && r.id === leadId);
  if (picked?.parentAgentId !== undefined) leadId = picked.parentAgentId;
  const out: Array<{ lead: BoardRow; lines: RecapLine[]; more: number }> = [];
  for (const lead of rows) {
    if (lead.child || lead.bucket === 'ended') continue;
    if (leadId !== null && lead.id !== leadId) continue;
    const subs = rows.filter((r) => r.child && r.parentAgentId === lead.id);
    if (subs.length === 0) continue;
    const lines = subs.map((r) => ({
      row: r,
      who: r.badge ?? 'Sub-agent',
      task: r.label || 'Task',
      now: r.detail,
      note: r.note,
      notes: r.notes ?? [],
      // A helper sits in its lead's column: its own prompt shows in its detail text.
      needsYou:
        r.detail === 'Permission needed' || Object.values(REPLY_TEXT).includes(r.detail as never),
    }));
    out.push({ lead, lines: lines.slice(0, max), more: Math.max(0, lines.length - max) });
  }
  return out;
}
