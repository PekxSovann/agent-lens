/**
 * Throughput guard: 1,000+ hook events (several sessions, sub-agents, tools,
 * permissions, turn ends) through the runtime entry point, with the office's
 * badge and challenge listeners attached as in server/src/cli.ts. Bounds are
 * generous (CI runners are slow); they catch an O(n^2) path or a broadcast storm,
 * not a few milliseconds.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, expect, it } from 'vitest';

import { AgentRuntime } from '../src/agentRuntime.js';
import { AgentStateStore } from '../src/agentStateStore.js';
import { Challenges } from '../src/challenges.js';
import { removeUserDirectory, saveUserDirectory } from '../src/directories.js';
import { OfficeTeams } from '../src/officeTeams.js';
import { claudeProvider } from '../src/providers/hook/claude/claude.js';
import { processTranscriptLine, setChallengeListener } from '../src/transcriptParser.js';

const SESSIONS = 5;
const ROUNDS = 25;

let cleanup: () => void = () => {};
afterEach(() => cleanup());

it('1,000+ hook events stay fast and broadcast a bounded number of messages', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'throughput-')));
  fs.writeFileSync(
    path.join(dir, 'agentoffice.config.json'),
    JSON.stringify({
      version: 1,
      teams: [{ id: 'be', name: 'Backend', color: '#0072b2', members: ['backend-dev'] }],
      roles: {},
    }),
  );
  saveUserDirectory({ name: 'proj', path: dir });
  const projectDir = claudeProvider.getSessionDirs!(dir)[0];
  fs.mkdirSync(projectDir, { recursive: true });

  const store = new AgentStateStore();
  const runtime = new AgentRuntime(store, claudeProvider);
  runtime.watchAllSessions.current = true;
  const teams = new OfficeTeams(store, () => [], claudeProvider);
  const challenges = new Challenges(store, claudeProvider, (id, n) => teams.roleOf(id, n));
  setChallengeListener(challenges);
  cleanup = () => {
    setChallengeListener(null);
    challenges.dispose();
    teams.dispose();
    runtime.dispose();
    removeUserDirectory(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  };
  let broadcasts = 0;
  store.on('broadcast', () => broadcasts++);

  let events = 0;
  const hook = (e: Record<string, unknown>) => {
    events++;
    runtime.handleHookEvent('claude', e);
  };
  const line = (id: number, record: Record<string, unknown>) =>
    processTranscriptLine(
      id,
      JSON.stringify(record),
      store,
      runtime.waitingTimers,
      runtime.permissionTimers,
    );

  const start = performance.now();
  const leads: Array<{ sid: string; id: number }> = [];
  for (let s = 0; s < SESSIONS; s++) {
    const sid = `perf-${s}`;
    const transcript = path.join(projectDir, `${sid}.jsonl`);
    fs.writeFileSync(transcript, '');
    hook({
      hook_event_name: 'SessionStart',
      session_id: sid,
      transcript_path: transcript,
      cwd: dir,
    });
    hook({ hook_event_name: 'Stop', session_id: sid });
    leads.push({ sid, id: [...store.keys()].at(-1)! });
  }
  expect(store.size).toBe(SESSIONS);

  for (let r = 0; r < ROUNDS; r++) {
    for (const { sid, id } of leads) {
      const spawnId = `toolu_${sid}_${r}`;
      line(id, {
        type: 'assistant',
        message: {
          content: [
            {
              type: 'tool_use',
              id: spawnId,
              name: 'Agent',
              input: { subagent_type: 'backend-dev' },
            },
          ],
        },
      });
      hook({ hook_event_name: 'PreToolUse', session_id: sid, tool_name: 'Agent' });
      hook({ hook_event_name: 'SubagentStart', session_id: sid, agent_type: 'backend-dev' });
      for (const tool of ['Read', 'Edit', 'Bash']) {
        hook({
          hook_event_name: 'PreToolUse',
          session_id: sid,
          tool_name: tool,
          tool_input: { file_path: 'src/a.ts', command: 'npm test' },
        });
        hook({ hook_event_name: 'PostToolUse', session_id: sid, tool_name: tool });
      }
      hook({
        hook_event_name: 'Notification',
        session_id: sid,
        notification_type: 'permission_prompt',
      });
      hook({ hook_event_name: 'PostToolUseFailure', session_id: sid, tool_name: 'Bash' });
      hook({
        hook_event_name: 'SubagentStop',
        session_id: sid,
        agent_type: 'backend-dev',
        last_assistant_message: 'done',
      });
      line(id, {
        type: 'user',
        message: { content: [{ type: 'tool_result', tool_use_id: spawnId, content: 'ok' }] },
      });
      hook({ hook_event_name: 'Stop', session_id: sid });
    }
  }
  const ms = performance.now() - start;

  console.info(
    `[throughput] ${events} hook events, ${broadcasts} broadcasts (${(broadcasts / events).toFixed(2)}/event) in ${ms.toFixed(0)} ms`,
  );
  expect(events).toBeGreaterThanOrEqual(1000);
  expect(ms).toBeLessThan(2000);
  // Each event sends a handful of messages; a storm (per-event fan-out over every
  // agent or tool seen so far) would grow with the event count instead.
  expect(broadcasts / events).toBeLessThan(5);
});
