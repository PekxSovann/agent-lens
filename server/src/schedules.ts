/**
 * Scheduler room: the scheduled Claude Code agents found on THIS computer and when each
 * runs next (`schedules`), plus which agents run now as a scheduled run.
 *
 * Sources (read-only, every read bounded, nothing ever throws):
 * - Claude desktop scheduled tasks: ~/.claude/scheduled-tasks/<task>/SKILL.md (also under
 *   $CLAUDE_CONFIG_DIR). Only the frontmatter name + description; the prompt body is never
 *   read out. The schedule lives in the app, not the file.
 * - /loop tasks a session saved: <project>/.claude/scheduled_tasks.json for the projects
 *   seen in hook events. Undocumented format: parsed defensively.
 * - crontab lines and ~/Library/LaunchAgents plists whose command runs `claude`.
 * Cloud routines run on Anthropic's servers: not visible here (a note says so).
 *
 * A run is tagged by the opt-in AGENT_OFFICE_SCHEDULE marker (scheduleMarker.ts). No
 * transcript or hook field reliably marks a non-interactive run (`claude -p` launched
 * from the desktop app reports entrypoint "claude-desktop"), so there is no heuristic.
 *
 * The list is the owner's data: PRIVILEGED_BROADCAST_TYPES keeps it off viewer sockets.
 */

import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import type { ScheduledRun, ScheduleItem, ScheduleList } from '../../core/src/messages.js';
import { redact } from '../../core/src/redact.js';
import type { AgentStateStore } from './agentStateStore.js';
import { SCHEDULE_ENV, SCHEDULE_MARKER_FIELD, scheduleMarker } from './scheduleMarker.js';

export const RESCAN_MS = 60_000;
export const MAX_ENTRIES = 200;
const EXEC_TIMEOUT_MS = 3000;
const MAX_FILE_BYTES = 256 * 1024;
const SUMMARY_MAX = 60;
const MAX_PROJECTS = 50;
export const CLOUD_NOTE = "Cloud routines run on Anthropic's servers and aren't visible here.";
export const DESKTOP_NOTE = 'next run: shown in the Claude app';

// ── Cron ────────────────────────────────────────────────────────

interface CronSpec {
  minute: Set<number>;
  hour: Set<number>;
  dom: Set<number>;
  month: Set<number>;
  dow: Set<number>;
  /** Day of month or of week left as `*`: both must match; else either does (cron(8)). */
  anyDay: boolean;
}

const ALIASES: Record<string, string> = {
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
  '@monthly': '0 0 1 * *',
  '@weekly': '0 0 * * 0',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@hourly': '0 * * * *',
};
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

function parseField(text: string, min: number, max: number, names: string[] = []) {
  const out = new Set<number>();
  const num = (s: string): number | null => {
    const i = names.indexOf(s.toLowerCase());
    if (i >= 0) return i + min;
    return /^\d{1,2}$/.test(s) ? Number(s) : null;
  };
  for (const part of text.split(',')) {
    const m = /^(\*|[a-z0-9]+(?:-[a-z0-9]+)?)(?:\/(\d{1,2}))?$/i.exec(part);
    if (!m) return null;
    const step = m[2] === undefined ? 1 : Number(m[2]);
    if (step < 1) return null;
    let lo = min;
    let hi = max;
    if (m[1] !== '*') {
      const [a, b] = m[1].split('-');
      const x = num(a);
      // "5/15" means 5-max/15.
      const y = b !== undefined ? num(b) : m[2] !== undefined ? max : x;
      if (x === null || y === null || x < min || y > max || x > y) return null;
      lo = x;
      hi = y;
    }
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}

function parseCron(expr: string): CronSpec | null {
  const fields = (ALIASES[expr.trim().toLowerCase()] ?? expr).trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const [mi, h, dom, mon, dow] = fields;
  const spec = {
    minute: parseField(mi, 0, 59),
    hour: parseField(h, 0, 23),
    dom: parseField(dom, 1, 31),
    month: parseField(mon, 1, 12, MONTHS),
    dow: parseField(dow, 0, 7, DAYS),
  };
  if (!spec.minute || !spec.hour || !spec.dom || !spec.month || !spec.dow) return null;
  if (spec.dow.delete(7)) spec.dow.add(0);
  return {
    minute: spec.minute,
    hour: spec.hour,
    dom: spec.dom,
    month: spec.month,
    dow: spec.dow,
    anyDay: dom.startsWith('*') || dow.startsWith('*'),
  };
}

/**
 * The next time (after `from`, to the minute) a 5-field cron expression or @alias fires,
 * in local time like cron itself; null when it can't be read or never fires within 5
 * years. DST: a time inside the spring-forward gap fires at the first instant after the
 * gap (as Vixie cron does); a time in a repeated fall-back hour fires once, the first time.
 */
export function nextCronRun(expr: string, from: Date): Date | null {
  const c = parseCron(expr);
  if (!c) return null;
  const after = new Date(from.getTime() + 60_000);
  after.setSeconds(0, 0);
  const hours = [...c.hour].sort((a, b) => a - b);
  const minutes = [...c.minute].sort((a, b) => a - b);
  let d = new Date(after.getFullYear(), after.getMonth(), after.getDate());
  const limit = from.getFullYear() + 5;
  for (let i = 0; i < 5000 && d.getFullYear() <= limit; i++) {
    const [y, mo, day] = [d.getFullYear(), d.getMonth(), d.getDate()];
    if (!c.month.has(mo + 1)) d = new Date(y, mo + 1, 1);
    else if (!dayMatches(c, d)) d = new Date(y, mo, day + 1);
    else {
      for (const h of hours)
        for (const mi of minutes) {
          // A new Date per wall time: an ambiguous one resolves to its first occurrence.
          let t = new Date(y, mo, day, h, mi);
          if (t.getHours() !== h || t.getMinutes() !== mi) t = gapEnd(t);
          if (t.getTime() >= after.getTime()) return t;
        }
      d = new Date(y, mo, day + 1);
    }
  }
  return null;
}

/** The first instant after the DST gap that `t` (a wall time pushed past it) fell into. */
function gapEnd(t: Date): Date {
  let lo = t.getTime() - 3 * 3_600_000;
  let hi = t.getTime();
  const offset = (ms: number) => new Date(ms).getTimezoneOffset();
  if (offset(lo) === offset(hi)) return t;
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (offset(mid) === offset(lo)) lo = mid;
    else hi = mid;
  }
  return new Date(hi);
}

function dayMatches(c: CronSpec, d: Date): boolean {
  const dom = c.dom.has(d.getDate());
  const dow = c.dow.has(d.getDay());
  return c.anyDay ? dom && dow : dom || dow;
}

type Next = Pick<ScheduleItem, 'nextRunAt' | 'nextRunNote'>;

function cronNext(expr: string, now: Date): Next {
  const next = nextCronRun(expr, now);
  return next ? { nextRunAt: next.getTime() } : { nextRunNote: 'schedule not readable' };
}

// ── Shared helpers ──────────────────────────────────────────────

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

/** A command that runs `claude` (the CLI word, not "Claude.app"). */
const CLAUDE_CMD = /(^|[\s/;&|(`'"])claude(-code)?(?=$|[\s;&|)`'"])/;

/** Redacted, one line, at most 60 characters. Redacted before the cut. */
export function summary(text: string): string {
  const one = redact(text).replace(/\s+/g, ' ').trim();
  return one.length > SUMMARY_MAX ? `${one.slice(0, SUMMARY_MAX - 1)}…` : one;
}

/** AGENT_OFFICE_SCHEDULE=<name> inside a command line, if valid. */
function markerIn(command: string): string | undefined {
  const m = new RegExp(`${SCHEDULE_ENV}=(?:"([^"]*)"|'([^']*)'|(\\S+))`).exec(command);
  return m ? scheduleMarker(m[1] ?? m[2] ?? m[3]) : undefined;
}

/** A regular file's text, or null when missing, not a file, or over MAX_FILE_BYTES.
 *  Checked on the open handle, so the file read is the file checked. */
async function readCapped(file: string): Promise<string | null> {
  let fh: fs.promises.FileHandle | undefined;
  try {
    fh = await fs.promises.open(file, 'r');
    const st = await fh.stat();
    if (!st.isFile() || st.size > MAX_FILE_BYTES) return null;
    return await fh.readFile('utf8');
  } catch {
    return null;
  } finally {
    await fh?.close().catch(() => {});
  }
}

function run(cmd: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      execFile(cmd, args, { timeout: EXEC_TIMEOUT_MS, maxBuffer: MAX_FILE_BYTES }, (err, out) =>
        resolve(err ? null : String(out)),
      );
    } catch {
      resolve(null);
    }
  });
}

// ── crontab ─────────────────────────────────────────────────────

/** crontab lines that run `claude` (comments, env lines and other jobs skipped). */
export function parseCrontab(text: string, now: Date): ScheduleItem[] {
  const items: ScheduleItem[] = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length && items.length < MAX_ENTRIES; i++) {
    const line = lines[i].trim();
    if (!line || line.startsWith('#') || /^[A-Za-z_][A-Za-z0-9_]*\s*=/.test(line)) continue;
    const m = line.startsWith('@')
      ? /^(@\w+)\s+(.+)$/.exec(line)
      : /^(\S+\s+\S+\s+\S+\s+\S+\s+\S+)\s+(.+)$/.exec(line);
    if (!m || !CLAUDE_CMD.test(m[2])) continue;
    const next: Next =
      m[1].toLowerCase() === '@reboot'
        ? { nextRunNote: 'at startup (@reboot)' }
        : cronNext(m[1], now);
    items.push({
      id: `cron:${i + 1}`,
      source: 'cron',
      name: markerIn(m[2]) ?? `crontab line ${i + 1}`,
      detail: summary(m[2]),
      ...next,
    });
  }
  return items;
}

// ── launchd ─────────────────────────────────────────────────────

/** One StartCalendarInterval dict as a cron expression (a missing key is a wildcard). */
export function calendarToCron(entry: unknown): string | null {
  if (!isRecord(entry)) return null;
  const f = (k: string) => {
    const v = entry[k];
    return typeof v === 'number' && Number.isInteger(v) && v >= 0 ? String(v) : '*';
  };
  return `${f('Minute')} ${f('Hour')} ${f('Day')} ${f('Month')} ${f('Weekday')}`;
}

/** "every 2 h", "every 90 s"… */
export function formatInterval(seconds: number): string {
  if (seconds % 86_400 === 0)
    return `every ${seconds / 86_400} day${seconds === 86_400 ? '' : 's'}`;
  if (seconds % 3600 === 0) return `every ${seconds / 3600} h`;
  if (seconds % 60 === 0) return `every ${seconds / 60} min`;
  return `every ${seconds} s`;
}

/** When a launchd job runs next: the earliest StartCalendarInterval, else a note. */
export function launchdNext(plist: Record<string, unknown>, now: Date): Next {
  const cal = plist.StartCalendarInterval;
  if (cal !== undefined) {
    const times = (Array.isArray(cal) ? cal : [cal])
      .slice(0, MAX_ENTRIES)
      .map((e) => calendarToCron(e))
      .map((expr) => (expr ? nextCronRun(expr, now)?.getTime() : undefined))
      .filter((t): t is number => t !== undefined);
    return times.length > 0
      ? { nextRunAt: Math.min(...times) }
      : { nextRunNote: 'schedule not readable' };
  }
  const every = plist.StartInterval;
  if (typeof every === 'number' && Number.isInteger(every) && every > 0)
    return { nextRunNote: `${formatInterval(every)} (counted from login)` };
  return { nextRunNote: plist.RunAtLoad === true ? 'at login' : 'no schedule (on demand)' };
}

/** A launchd plist (as JSON, from plutil) whose program runs `claude`, else null. */
export function parseLaunchdPlist(json: unknown, file: string, now: Date): ScheduleItem | null {
  if (!isRecord(json)) return null;
  const args = Array.isArray(json.ProgramArguments)
    ? json.ProgramArguments.filter((a): a is string => typeof a === 'string')
    : [];
  const command =
    args.length > 0 ? args.join(' ') : typeof json.Program === 'string' ? json.Program : '';
  if (!CLAUDE_CMD.test(command)) return null;
  const label = typeof json.Label === 'string' ? json.Label : path.basename(file, '.plist');
  const env = isRecord(json.EnvironmentVariables) ? json.EnvironmentVariables : {};
  return {
    id: `launchd:${label}`,
    source: 'launchd',
    name: scheduleMarker(env[SCHEDULE_ENV]) ?? markerIn(command) ?? summary(label),
    detail: summary(command),
    ...launchdNext(json, now),
  };
}

// ── Claude desktop scheduled tasks ──────────────────────────────

/** name + description from a SKILL.md's YAML frontmatter. The body (the prompt) is ignored. */
export function parseSkillFrontmatter(text: string): { name?: string; description?: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  const out: { name?: string; description?: string } = {};
  if (!m) return out;
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^(name|description):[ \t]*(.*)$/.exec(line);
    if (!kv) continue;
    const value = kv[2].trim().replace(/^(["'])(.*)\1$/, '$2');
    // Block scalars (| or >) span lines: not worth a YAML parser here.
    if (value && value !== '|' && value !== '>') out[kv[1] as 'name' | 'description'] = value;
  }
  return out;
}

// ── /loop tasks saved in a project ──────────────────────────────

/** Items of <project>/.claude/scheduled_tasks.json (format undocumented: whatever fits). */
export function parseLoopTasks(json: unknown, project: string, now: Date): ScheduleItem[] {
  const list = Array.isArray(json)
    ? json
    : isRecord(json)
      ? ([json.tasks, json.jobs, json.scheduledTasks].find(Array.isArray) ?? [])
      : [];
  const str = (o: Record<string, unknown>, keys: string[]) =>
    keys.map((k) => o[k]).find((v): v is string => typeof v === 'string' && v.trim() !== '');
  const items: ScheduleItem[] = [];
  for (const [i, task] of (list as unknown[]).slice(0, MAX_ENTRIES).entries()) {
    if (!isRecord(task)) continue;
    const cron = str(task, ['cron', 'schedule', 'cronExpression', 'expression']);
    // Like desktop tasks: the schedule only, never the prompt (nor a name that may be one).
    items.push({
      id: `loop:${project}:${i}`,
      source: 'loop',
      name: summary(`/loop task in ${path.basename(project)}`),
      ...(cron ? { detail: summary(cron) } : {}),
      ...(cron ? cronNext(cron, now) : { nextRunNote: 'schedule unknown' }),
    });
  }
  return items;
}

// ── Discovery ───────────────────────────────────────────────────

export interface DiscoverOptions {
  /** Default os.homedir() ($HOME). */
  home?: string;
  /** Default $CLAUDE_CONFIG_DIR. */
  configDir?: string;
  /** Project folders to look for /loop tasks in. */
  projects?: string[];
  /** The crontab text, or null (none / no crontab). Default `crontab -l`, or the file
   *  AGENT_OFFICE_CRONTAB_FILE names (tests and manual checks: never the real crontab). */
  readCrontab?: () => Promise<string | null>;
  /** plist file → its JSON. Default `plutil -convert json`. */
  plistToJson?: (file: string) => Promise<unknown>;
  platform?: NodeJS.Platform;
  now?: () => Date;
}

function defaultCrontab(platform: NodeJS.Platform): Promise<string | null> {
  const override = process.env['AGENT_OFFICE_CRONTAB_FILE'];
  if (override) return readCapped(override);
  return platform === 'win32' ? Promise.resolve(null) : run('crontab', ['-l']);
}

async function defaultPlistToJson(file: string): Promise<unknown> {
  const out = await run('plutil', ['-convert', 'json', '-o', '-', file]);
  return out === null ? null : JSON.parse(out);
}

async function listDir(dir: string): Promise<string[]> {
  try {
    return (await fs.promises.readdir(dir)).sort().slice(0, MAX_ENTRIES);
  } catch {
    return [];
  }
}

async function desktopTasks(roots: string[]): Promise<ScheduleItem[]> {
  const items: ScheduleItem[] = [];
  for (const root of roots) {
    const dir = path.join(root, 'scheduled-tasks');
    for (const task of await listDir(dir)) {
      const text = await readCapped(path.join(dir, task, 'SKILL.md'));
      if (text === null) continue;
      const fm = parseSkillFrontmatter(text);
      items.push({
        id: `desktop:${task}`,
        source: 'desktop',
        name: summary(fm.name ?? task),
        ...(fm.description ? { detail: summary(fm.description) } : {}),
        nextRunNote: DESKTOP_NOTE,
      });
    }
  }
  return items;
}

async function launchdJobs(
  home: string,
  toJson: (file: string) => Promise<unknown>,
  now: Date,
): Promise<ScheduleItem[]> {
  const dir = path.join(home, 'Library', 'LaunchAgents');
  const items: ScheduleItem[] = [];
  // One plutil at a time: at most 200 files, each bounded by its own timeout.
  for (const f of (await listDir(dir)).filter((name) => name.endsWith('.plist'))) {
    const file = path.join(dir, f);
    // Plain and binary plists keep ASCII strings as is: only spawn plutil for candidates.
    const raw = await readCapped(file);
    if (raw === null || !raw.includes('claude')) continue;
    try {
      const item = parseLaunchdPlist(await toJson(file), file, now);
      if (item) items.push(item);
    } catch {
      /* unreadable plist: skip */
    }
  }
  return items;
}

async function loopTasks(projects: string[], now: Date): Promise<ScheduleItem[]> {
  const items: ScheduleItem[] = [];
  for (const project of projects.slice(0, MAX_PROJECTS)) {
    const text = await readCapped(path.join(project, '.claude', 'scheduled_tasks.json'));
    if (text === null) continue;
    try {
      items.push(...parseLoopTasks(JSON.parse(text), project, now));
    } catch {
      /* not JSON: skip */
    }
  }
  return items;
}

/** Every local schedule source, bounded; a failing source just adds nothing. */
export async function discoverSchedules(opts: DiscoverOptions = {}): Promise<ScheduleItem[]> {
  const home = opts.home ?? os.homedir();
  const platform = opts.platform ?? process.platform;
  const now = (opts.now ?? (() => new Date()))();
  const configDir = opts.configDir ?? process.env['CLAUDE_CONFIG_DIR'];
  const roots = [...new Set([path.join(home, '.claude'), ...(configDir ? [configDir] : [])])];
  const safe = (p: Promise<ScheduleItem[]>) => p.catch(() => [] as ScheduleItem[]);
  const groups = await Promise.all([
    safe(desktopTasks(roots)),
    safe(loopTasks(opts.projects ?? [], now)),
    safe(
      (opts.readCrontab ?? (() => defaultCrontab(platform)))().then((t) =>
        t === null ? [] : parseCrontab(t, now),
      ),
    ),
    platform === 'darwin'
      ? safe(launchdJobs(home, opts.plistToJson ?? defaultPlistToJson, now))
      : Promise.resolve([]),
  ]);
  return groups.flat().slice(0, MAX_ENTRIES);
}

// ── The office's schedule list ──────────────────────────────────

export class Schedules {
  private items: ScheduleItem[] = [];
  /** Session id → job name, from the AGENT_OFFICE_SCHEDULE marker. */
  private readonly tags = new Map<string, string>();
  /** Folders hook events ran in: where /loop tasks may be saved. */
  private readonly projects = new Set<string>();
  private readonly timer: ReturnType<typeof setInterval>;
  private scanning: Promise<void> | undefined;
  private lastSent = '';

  constructor(
    private readonly store: AgentStateStore,
    private readonly opts: DiscoverOptions = {},
  ) {
    store.on('agentAdded', this.send);
    store.on('agentRemoved', this.onAgentRemoved);
    this.timer = setInterval(() => void this.rescan(), RESCAN_MS);
    this.timer.unref?.();
  }

  dispose(): void {
    this.store.off('agentAdded', this.send);
    this.store.off('agentRemoved', this.onAgentRemoved);
    clearInterval(this.timer);
  }

  /** Call BEFORE the event is handled, so the agent it creates is already tagged. */
  noteHookEvent(event: Record<string, unknown>): void {
    const { cwd, session_id: sid } = event;
    if (typeof cwd === 'string' && path.isAbsolute(cwd)) {
      // Most recent last; the oldest goes once there are MAX_PROJECTS.
      this.projects.delete(cwd);
      if (this.projects.size >= MAX_PROJECTS)
        this.projects.delete(this.projects.values().next().value!);
      this.projects.add(cwd);
    }
    const name = scheduleMarker(event[SCHEDULE_MARKER_FIELD]);
    if (!name || typeof sid !== 'string' || this.tags.get(sid) === name) return;
    if (this.tags.size >= MAX_ENTRIES) this.tags.delete(this.tags.keys().next().value!);
    this.tags.set(sid, name);
    this.send();
  }

  /** Rescan every source (on a timer and when an office connects); one scan at a time. */
  rescan(): Promise<void> {
    this.scanning ??= discoverSchedules({
      ...this.opts,
      projects: [...(this.opts.projects ?? []), ...this.projects],
    })
      .then((items) => {
        this.items = items;
        this.send();
      })
      .catch(() => {})
      .finally(() => {
        this.scanning = undefined;
      });
    return this.scanning;
  }

  message(): ScheduleList {
    const runs: ScheduledRun[] = [];
    for (const [agentId, agent] of this.store) {
      const name = this.tags.get(agent.sessionId);
      if (name) runs.push({ agentId, name });
    }
    const runningAs = (item: ScheduleItem) =>
      runs.find((r) => r.name.toLowerCase() === item.name.toLowerCase())?.agentId;
    return {
      type: 'schedules',
      items: this.items.map((item) => {
        const running = runningAs(item);
        return running === undefined ? item : { ...item, running };
      }),
      runs,
      notes: [CLOUD_NOTE],
    };
  }

  /** Broadcast when something changed (store.broadcast redacts it; viewers never get it). */
  private readonly send = (): void => {
    const m = this.message();
    const text = JSON.stringify(m);
    if (text === this.lastSent) return;
    this.lastSent = text;
    this.store.broadcast({ ...m });
  };

  private readonly onAgentRemoved = (): void => this.send();
}
