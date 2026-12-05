import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';

import { AgentStateStore } from '../src/agentStateStore.js';
import { scheduleMarker } from '../src/scheduleMarker.js';
import {
  calendarToCron,
  CLOUD_NOTE,
  discoverSchedules,
  formatInterval,
  launchdNext,
  nextCronRun,
  parseCrontab,
  parseLaunchdPlist,
  parseLoopTasks,
  parseSkillFrontmatter,
  Schedules,
  summary,
} from '../src/schedules.js';
import { PixelAgentsServer } from '../src/server.js';
import type { AgentState } from '../src/types.js';
import { PRIVILEGED_BROADCAST_TYPES } from '../src/usageLimits.js';

// Cron runs in local time: pin a zone with DST so the edge cases are real.
const savedTz = process.env.TZ;
beforeAll(() => {
  process.env.TZ = 'Europe/Paris';
});
afterAll(() => {
  process.env.TZ = savedTz;
});

/** Local time "YYYY-MM-DD HH:MM" of a Date. */
const local = (d: Date | null) =>
  d &&
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
const at = (y: number, mo: number, d: number, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi);

describe('nextCronRun', () => {
  // Saturday 5 Dec 2026, 10:07
  const now = at(2026, 12, 5, 10, 7);

  it('every minute, steps, ranges and lists', () => {
    expect(local(nextCronRun('* * * * *', now))).toBe('2026-12-05 10:08');
    expect(local(nextCronRun('*/15 * * * *', now))).toBe('2026-12-05 10:15');
    expect(local(nextCronRun('5/20 * * * *', now))).toBe('2026-12-05 10:25');
    expect(local(nextCronRun('0 9-17/4 * * *', now))).toBe('2026-12-05 13:00');
    expect(local(nextCronRun('0,30 8,22 * * *', now))).toBe('2026-12-05 22:00');
  });

  it('a time equal to now is not "next": strictly after', () => {
    expect(local(nextCronRun('7 10 * * *', now))).toBe('2026-12-06 10:07');
  });

  it('day of week: 0 and 7 are Sunday, names work', () => {
    expect(local(nextCronRun('0 9 * * 0', now))).toBe('2026-12-06 09:00');
    expect(local(nextCronRun('0 9 * * 7', now))).toBe('2026-12-06 09:00');
    expect(local(nextCronRun('0 9 * * mon-fri', now))).toBe('2026-12-07 09:00');
    expect(local(nextCronRun('0 9 * jan *', now))).toBe('2027-01-01 09:00');
  });

  it('day of month and day of week both set: either matches (cron(8))', () => {
    // The 15th or a Monday: Monday 7 Dec comes first.
    expect(local(nextCronRun('0 0 15 * 1', now))).toBe('2026-12-07 00:00');
    // Only the day of month set: the weekday is a wildcard.
    expect(local(nextCronRun('0 0 13 * *', now))).toBe('2026-12-13 00:00');
  });

  it('month ends and leap days', () => {
    expect(local(nextCronRun('0 0 31 * *', at(2026, 4, 1)))).toBe('2026-05-31 00:00');
    expect(local(nextCronRun('0 12 29 2 *', now))).toBe('2028-02-29 12:00');
    expect(nextCronRun('0 0 30 2 *', now)).toBeNull();
  });

  it('@aliases', () => {
    expect(local(nextCronRun('@daily', now))).toBe('2026-12-06 00:00');
    expect(local(nextCronRun('@hourly', now))).toBe('2026-12-05 11:00');
    expect(local(nextCronRun('@weekly', now))).toBe('2026-12-06 00:00');
    expect(local(nextCronRun('@monthly', now))).toBe('2027-01-01 00:00');
    expect(local(nextCronRun('@yearly', now))).toBe('2027-01-01 00:00');
  });

  it('unreadable expressions give null', () => {
    for (const bad of [
      '',
      '* * * *',
      '60 * * * *',
      '* 24 * * *',
      '*/0 * * * *',
      '5-1 * * * *',
      'x * * * *',
      '@reboot',
    ])
      expect(nextCronRun(bad, now), bad).toBeNull();
  });

  it('DST: a time in the spring gap fires when the gap ends, a fall-back hour runs once', () => {
    // Paris, 29 Mar 2026: 02:00 → 03:00. 02:30 does not exist that day: 03:00, like Vixie cron.
    expect(local(nextCronRun('30 2 * * *', at(2026, 3, 29, 0, 0)))).toBe('2026-03-29 03:00');
    expect(local(nextCronRun('30 2 * * *', at(2026, 3, 29, 3, 0)))).toBe('2026-03-30 02:30');
    expect(local(nextCronRun('0 * * * *', at(2026, 3, 29, 1, 30)))).toBe('2026-03-29 03:00');
    expect(local(nextCronRun('45 3 * * *', at(2026, 3, 29, 1, 0)))).toBe('2026-03-29 03:45');
    // 25 Oct 2026: 03:00 → 02:00, so 02:30 happens twice; once is enough.
    const first = nextCronRun('30 2 * * *', at(2026, 10, 25, 0, 0))!;
    expect(local(first)).toBe('2026-10-25 02:30');
    expect(local(nextCronRun('30 2 * * *', first))).toBe('2026-10-26 02:30');
    const later = nextCronRun('*/20 * * * *', first)!;
    expect(later.getTime()).toBeGreaterThan(first.getTime());
  });

  it('DST in New York: 8 Mar 2026 02:30 runs at 03:00 that day', () => {
    process.env.TZ = 'America/New_York';
    try {
      const next = nextCronRun('30 2 * * *', at(2026, 3, 8, 1, 0))!;
      expect(local(next)).toBe('2026-03-08 03:00');
      expect(next.toISOString()).toBe('2026-03-08T07:00:00.000Z');
      expect(local(nextCronRun('30 2 * * *', next))).toBe('2026-03-09 02:30');
    } finally {
      process.env.TZ = 'Europe/Paris';
    }
  });
});

describe('launchd', () => {
  const now = at(2026, 12, 5, 10, 7);

  it('StartCalendarInterval: dict, array (earliest wins), missing keys are wildcards', () => {
    expect(calendarToCron({ Hour: 3, Minute: 15 })).toBe('15 3 * * *');
    expect(calendarToCron({ Weekday: 7 })).toBe('* * * * 7');
    expect(launchdNext({ StartCalendarInterval: { Hour: 14, Minute: 0 } }, now)).toEqual({
      nextRunAt: at(2026, 12, 5, 14, 0).getTime(),
    });
    expect(
      launchdNext({ StartCalendarInterval: [{ Hour: 23, Minute: 0 }, { Minute: 30 }] }, now),
    ).toEqual({ nextRunAt: at(2026, 12, 5, 10, 30).getTime() });
    expect(launchdNext({ StartCalendarInterval: { Weekday: 1, Hour: 9, Minute: 0 } }, now)).toEqual(
      {
        nextRunAt: at(2026, 12, 7, 9, 0).getTime(),
      },
    );
  });

  it('StartInterval and RunAtLoad give a note', () => {
    expect(formatInterval(7200)).toBe('every 2 h');
    expect(formatInterval(86_400)).toBe('every 1 day');
    expect(formatInterval(172_800)).toBe('every 2 days');
    expect(formatInterval(900)).toBe('every 15 min');
    expect(formatInterval(90)).toBe('every 90 s');
    expect(launchdNext({ StartInterval: 3600 }, now).nextRunNote).toBe(
      'every 1 h (counted from login)',
    );
    expect(launchdNext({ RunAtLoad: true }, now).nextRunNote).toBe('at login');
    expect(launchdNext({}, now).nextRunNote).toBe('no schedule (on demand)');
  });

  it('plist JSON: only jobs running claude; marker, label, redacted summary', () => {
    const plist = {
      Label: 'com.me.nightly',
      ProgramArguments: [
        '/bin/sh',
        '-c',
        'cd ~/code && ANTHROPIC_API_KEY=sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789 claude -p "review the diff"',
      ],
      EnvironmentVariables: { AGENT_OFFICE_SCHEDULE: 'nightly review' },
      StartCalendarInterval: { Hour: 2, Minute: 0 },
    };
    const item = parseLaunchdPlist(plist, '/x/com.me.nightly.plist', now)!;
    expect(item).toMatchObject({
      id: 'launchd:com.me.nightly',
      source: 'launchd',
      name: 'nightly review',
      nextRunAt: at(2026, 12, 6, 2, 0).getTime(),
    });
    expect(item.detail!.length).toBeLessThanOrEqual(60);
    expect(item.detail).not.toContain('sk-ant');
    // No marker: the label.
    expect(parseLaunchdPlist({ ...plist, EnvironmentVariables: {} }, '/x/a.plist', now)!.name).toBe(
      'com.me.nightly',
    );
    // Program alone; Claude.app is not the CLI.
    expect(
      parseLaunchdPlist({ Label: 'a', Program: '/usr/local/bin/claude' }, 'a', now),
    ).not.toBeNull();
    expect(
      parseLaunchdPlist(
        { Label: 'b', Program: '/Applications/Claude.app/Contents/MacOS/Claude' },
        'b',
        now,
      ),
    ).toBeNull();
    expect(
      parseLaunchdPlist({ Label: 'c', ProgramArguments: ['/usr/bin/backup'] }, 'c', now),
    ).toBeNull();
    expect(parseLaunchdPlist('nope', 'd', now)).toBeNull();
  });
});

describe('parseCrontab', () => {
  const now = at(2026, 12, 5, 10, 7);
  const text = [
    '# m h dom mon dow command',
    'SHELL=/bin/bash',
    'MAILTO = me@example.com',
    '',
    '0 3 * * * cd ~/repo && AGENT_OFFICE_SCHEDULE=nightly-review claude -p "review"',
    // Fake key joined at runtime so secret scanners don't flag it.
    `*/30 * * * * /usr/local/bin/claude -p "check the deploy" --api-key=${['sk', 'live', '1234567890abcdefghij'].join('-')}`,
    '@reboot claude -p "hello"',
    '@daily AGENT_OFFICE_SCHEDULE="bad;name" claude -p x',
    '15 4 * * * /usr/bin/backup --all',
    '61 * * * * claude -p broken',
    '   # indented comment with claude',
  ].join('\n');

  it('keeps only claude jobs, with names, notes and next runs', () => {
    const items = parseCrontab(text, now);
    expect(items.map((i) => [i.id, i.name, i.nextRunAt, i.nextRunNote])).toEqual([
      ['cron:5', 'nightly-review', at(2026, 12, 6, 3, 0).getTime(), undefined],
      ['cron:6', 'crontab line 6', at(2026, 12, 5, 10, 30).getTime(), undefined],
      ['cron:7', 'crontab line 7', undefined, 'at startup (@reboot)'],
      ['cron:8', 'crontab line 8', at(2026, 12, 6, 0, 0).getTime(), undefined],
      ['cron:10', 'crontab line 10', undefined, 'schedule not readable'],
    ]);
    for (const i of items) expect(i.detail!.length).toBeLessThanOrEqual(60);
    expect(items[1].detail).not.toContain('sk-live-1234567890');
  });
});

describe('desktop SKILL.md and /loop tasks', () => {
  it('frontmatter: name + description only, never the prompt body', () => {
    const fm = parseSkillFrontmatter(
      '---\nname: nightly-review\ndescription: "Review yesterday\'s PRs"\n---\nSECRET PROMPT BODY token=abc\n',
    );
    expect(fm).toEqual({ name: 'nightly-review', description: "Review yesterday's PRs" });
    expect(JSON.stringify(fm)).not.toContain('PROMPT');
    expect(parseSkillFrontmatter('no frontmatter')).toEqual({});
    expect(parseSkillFrontmatter('---\nname: a\ndescription: >\n  long\n---\n')).toEqual({
      name: 'a',
    });
  });

  it('scheduled_tasks.json: any of the likely shapes, junk skipped, the prompt never shown', () => {
    const now = at(2026, 12, 5, 10, 7);
    const prompt = `check CI ${'x'.repeat(200)} password=hunter2hunter2`;
    const items = parseLoopTasks(
      { tasks: [{ id: 't1', cron: '*/10 * * * *', prompt }, 'junk', { schedule: 'nope' }, {}] },
      '/p/app',
      now,
    );
    expect(items).toHaveLength(3);
    expect(items[0]).toEqual({
      id: 'loop:/p/app:0',
      name: '/loop task in app',
      source: 'loop',
      detail: '*/10 * * * *',
      nextRunAt: at(2026, 12, 5, 10, 10).getTime(),
    });
    expect(JSON.stringify(items)).not.toMatch(/check CI|hunter2|t1/);
    expect(items[1]).toMatchObject({
      name: '/loop task in app',
      nextRunNote: 'schedule not readable',
    });
    expect(items[2]).toEqual({
      id: 'loop:/p/app:3',
      name: '/loop task in app',
      source: 'loop',
      nextRunNote: 'schedule unknown',
    });
    expect(parseLoopTasks([{ cron: '@hourly' }], '/p', now)).toHaveLength(1);
    expect(parseLoopTasks('x', '/p', now)).toEqual([]);
    expect(parseLoopTasks({ other: 1 }, '/p', now)).toEqual([]);
  });

  it('summary is redacted, one line, at most 60 characters', () => {
    expect(summary('a\n  b')).toBe('a b');
    const s = summary(`export GITHUB_TOKEN=ghp_${'a'.repeat(36)} && claude -p ${'y'.repeat(80)}`);
    expect(s.length).toBe(60);
    expect(s).not.toContain('ghp_aaaa');
  });
});

describe('discoverSchedules (temp HOME)', () => {
  let home: string;
  const now = () => at(2026, 12, 5, 10, 7);

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'sched-home-'));
    const task = path.join(home, '.claude', 'scheduled-tasks', 'nightly-review');
    fs.mkdirSync(task, { recursive: true });
    fs.writeFileSync(
      path.join(task, 'SKILL.md'),
      '---\nname: nightly-review\ndescription: Reviews PRs\n---\nDo the review.\n',
    );
    fs.mkdirSync(path.join(home, 'Library', 'LaunchAgents'), { recursive: true });
    fs.writeFileSync(path.join(home, 'Library', 'LaunchAgents', 'com.me.claude.plist'), 'claude');
    fs.writeFileSync(path.join(home, 'Library', 'LaunchAgents', 'com.other.plist'), 'other');
    fs.mkdirSync(path.join(home, 'proj', '.claude'), { recursive: true });
    fs.writeFileSync(
      path.join(home, 'proj', '.claude', 'scheduled_tasks.json'),
      '[{"cron":"@daily"}]',
    );
  });
  afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

  it('reads every source under that HOME; plutil only for candidate plists', async () => {
    const converted: string[] = [];
    const items = await discoverSchedules({
      home,
      configDir: '',
      projects: [path.join(home, 'proj')],
      platform: 'darwin',
      now,
      readCrontab: async () => '0 3 * * * claude -p x\n',
      plistToJson: async (file) => {
        converted.push(path.basename(file));
        return {
          Label: 'com.me.claude',
          ProgramArguments: ['claude', '-p', 'x'],
          StartInterval: 3600,
        };
      },
    });
    expect(converted).toEqual(['com.me.claude.plist']);
    expect(items.map((i) => `${i.source}:${i.name}`).sort()).toEqual([
      'cron:crontab line 1',
      'desktop:nightly-review',
      'launchd:com.me.claude',
      'loop:/loop task in proj',
    ]);
    expect(items.find((i) => i.source === 'desktop')).toMatchObject({
      detail: 'Reviews PRs',
      nextRunNote: 'next run: shown in the Claude app',
    });
  });

  it('never throws: failing crontab and plutil, other platform, missing dirs', async () => {
    const items = await discoverSchedules({
      home: path.join(home, 'missing'),
      platform: 'linux',
      now,
      readCrontab: () => Promise.reject(new Error('boom')),
      plistToJson: () => Promise.reject(new Error('boom')),
    });
    expect(items).toEqual([]);
    const mac = await discoverSchedules({
      home,
      configDir: '',
      platform: 'darwin',
      now,
      readCrontab: async () => null,
      plistToJson: () => Promise.reject(new Error('boom')),
    });
    expect(mac.map((i) => i.source)).toEqual(['desktop']);
  });

  it('a SKILL.md that is a directory is skipped', async () => {
    fs.mkdirSync(path.join(home, '.claude', 'scheduled-tasks', 'dir', 'SKILL.md'), {
      recursive: true,
    });
    const items = await discoverSchedules({
      home,
      configDir: '',
      platform: 'linux',
      now,
      readCrontab: async () => null,
    });
    expect(items.map((i) => i.name)).toEqual(['nightly-review']);
  });

  it('a huge SKILL.md is skipped', async () => {
    const big = path.join(home, '.claude', 'scheduled-tasks', 'big');
    fs.mkdirSync(big);
    fs.writeFileSync(path.join(big, 'SKILL.md'), `---\nname: big\n---\n${'x'.repeat(300_000)}`);
    const items = await discoverSchedules({
      home,
      configDir: '',
      platform: 'linux',
      now,
      readCrontab: async () => null,
    });
    expect(items.map((i) => i.name)).toEqual(['nightly-review']);
  });
});

describe('Schedules (office list, tagged runs)', () => {
  let store: AgentStateStore;
  let sent: Array<Record<string, unknown>>;
  let schedules: Schedules;

  beforeEach(() => {
    store = new AgentStateStore();
    sent = [];
    store.on('broadcast', (m) => sent.push(m));
    schedules = new Schedules(store, {
      platform: 'linux',
      readCrontab: async () => '0 3 * * * AGENT_OFFICE_SCHEDULE=nightly-review claude -p x\n',
    });
  });
  afterEach(() => schedules.dispose());

  const last = () => sent.filter((m) => m.type === 'schedules').at(-1);

  it('a marked session is a run; its job shows it running; the cloud note is there', async () => {
    await schedules.rescan();
    expect(last()).toMatchObject({
      items: [{ name: 'nightly-review' }],
      runs: [],
      notes: [CLOUD_NOTE],
    });
    schedules.noteHookEvent({
      session_id: 's1',
      hook_event_name: 'SessionStart',
      agent_office_schedule: 'nightly-review',
    });
    store.set(7, { id: 7, sessionId: 's1' } as AgentState);
    // The agent's arrival re-sends the list, before its agentCreated reaches an office.
    expect(last()).toMatchObject({ runs: [{ agentId: 7, name: 'nightly-review' }] });
    expect(schedules.message().runs).toEqual([{ agentId: 7, name: 'nightly-review' }]);
    expect(schedules.message().items[0].running).toBe(7);
  });

  it('the project list keeps the 50 most recent folders', async () => {
    const seen: string[][] = [];
    const s2 = new Schedules(store, {
      platform: 'linux',
      readCrontab: async () => null,
      home: '/nonexistent',
    });
    // Spy on discovery through the projects it is handed: rescan reads them.
    const orig = fs.promises.open;
    const opened: string[] = [];
    fs.promises.open = ((f: string, ...rest: unknown[]) => {
      opened.push(String(f));
      return (orig as (...a: unknown[]) => unknown)(f, ...rest);
    }) as typeof fs.promises.open;
    try {
      for (let i = 0; i < 60; i++) s2.noteHookEvent({ session_id: 'x', cwd: `/proj${i}` });
      s2.noteHookEvent({ session_id: 'x', cwd: '/proj5' }); // seen again: most recent
      await s2.rescan();
    } finally {
      fs.promises.open = orig;
      s2.dispose();
    }
    seen.push(opened.filter((f) => f.endsWith('scheduled_tasks.json')));
    const projects = seen[0].map((f) => f.split('/')[1]);
    expect(projects).toHaveLength(50);
    expect(projects).not.toContain('proj0');
    expect(projects).toContain('proj59');
    expect(projects.at(-1)).toBe('proj5');
  });

  it('an invalid marker is ignored', () => {
    schedules.noteHookEvent({ session_id: 's2', agent_office_schedule: 'x; rm -rf /' });
    store.set(8, { id: 8, sessionId: 's2' } as AgentState);
    expect(schedules.message().runs).toEqual([]);
  });

  it('the list is a privileged-only broadcast type', () => {
    expect(PRIVILEGED_BROADCAST_TYPES.has('schedules')).toBe(true);
  });
});

describe('scheduleMarker', () => {
  it('accepts at most 60 of [A-Za-z0-9 _.-]', () => {
    expect(scheduleMarker('nightly review_1.2-x')).toBe('nightly review_1.2-x');
    expect(scheduleMarker('a'.repeat(60))).toBe('a'.repeat(60));
    for (const bad of ['a'.repeat(61), '', '   ', 'a;b', '$(id)', 'é', 'a\nb', 42, undefined])
      expect(scheduleMarker(bad)).toBeUndefined();
  });
});

describe('schedules over /ws: tokened offices only', () => {
  type Msg = Record<string, unknown> & { type: string };
  let server: PixelAgentsServer;
  let store: AgentStateStore;
  let schedules: Schedules;
  const sockets: WebSocket[] = [];

  afterEach(() => {
    for (const ws of sockets) ws.terminate();
    sockets.length = 0;
    schedules.dispose();
    server.stop();
  });

  async function until(pred: () => boolean, what: string): Promise<void> {
    const deadline = Date.now() + 3000;
    while (!pred()) {
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  it('the owner gets the list on connect and after a scan; a --public-view viewer never', async () => {
    store = new AgentStateStore();
    schedules = new Schedules(store, {
      platform: 'linux',
      readCrontab: async () => '0 3 * * * AGENT_OFFICE_SCHEDULE=nightly claude -p x\n',
    });
    server = new PixelAgentsServer();
    const { port, token } = await server.start({
      store,
      embedded: false,
      publicView: true,
      schedules,
    });
    const connect = async (query: string) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws${query}`, {
        headers: { Origin: `http://127.0.0.1:${port}` },
      });
      sockets.push(ws);
      const received: Msg[] = [];
      ws.on('message', (d: Buffer) => received.push(JSON.parse(d.toString()) as Msg));
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', reject);
      });
      ws.send(JSON.stringify({ type: 'webviewReady' }));
      await until(() => received.some((m) => m.type === 'officeAccess'), 'handshake');
      return received;
    };
    const viewer = await connect('');
    const owner = await connect(`?token=${encodeURIComponent(token)}`);
    await until(
      () => owner.some((m) => m.type === 'schedules' && (m.items as unknown[]).length === 1),
      'the scanned list',
    );
    // A tagged run arrives while both watch.
    schedules.noteHookEvent({ session_id: 's', agent_office_schedule: 'nightly' });
    store.set(3, { id: 3, sessionId: 's' } as AgentState);
    await until(
      () => owner.some((m) => m.type === 'schedules' && (m.runs as unknown[]).length === 1),
      'the run',
    );
    await new Promise((r) => setTimeout(r, 100));
    expect(viewer.some((m) => m.type === 'schedules')).toBe(false);
  });
});
