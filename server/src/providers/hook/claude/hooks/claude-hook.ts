import * as fs from 'fs';
import * as http from 'http';
import { isDeepStrictEqual } from 'util';

import { HOOK_API_PREFIX, MAX_HOOK_BODY_SIZE } from '../../../../constants.js';
import { SCHEDULE_ENV, SCHEDULE_MARKER_FIELD, scheduleMarker } from '../../../../scheduleMarker.js';
import type { ServerTarget } from '../../../../serverConfig.js';
import { fitHookBody } from './fitHookBody.js';
import { liveServers, postToServer } from './serverRegistry.js';

/** Per-server POST timeout. */
const HOOK_POST_TIMEOUT_MS = 2000;

/** Installed with this flag, the script may wait for an answer from the office
 *  (answer cards). Without it (an install from before) it never waits. */
const REPLIES_FLAG = '--replies';
/** How long to wait for an answer: above the server's own wait (120 s / 285 s,
 *  server/src/replies.ts), below the hook's timeout (130 s / 300 s, claudeHookEntries.ts),
 *  so Claude Code always hears from us first. */
const REPLY_HTTP_TIMEOUT_MS = { permission: 125_000, question: 292_000, stop: 2000 } as const;
/** Where each kind asks: a Stop only looks for a message the owner queued (chat.ts). */
const REPLY_PATH = { permission: 'reply', question: 'reply', stop: 'message' } as const;
/** Longest Stop `reason` forwarded (server/src/chat.ts STOP_REASON_MAX). */
const STOP_REASON_MAX = 8000;

/** Which answer card this event can get, if any. */
function replyKind(data: Record<string, unknown>): keyof typeof REPLY_HTTP_TIMEOUT_MS | null {
  const tool = data.tool_name;
  // The lead's turn end only: a Stop with agent_id is an in-process teammate's.
  if (data.hook_event_name === 'Stop') return data.agent_id === undefined ? 'stop' : null;
  if (data.hook_event_name === 'PreToolUse') return tool === 'AskUserQuestion' ? 'question' : null;
  if (data.hook_event_name !== 'PermissionRequest' || typeof tool !== 'string') return null;
  return tool === 'AskUserQuestion' || tool === 'ExitPlanMode' ? null : 'permission';
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);
const hasOnlyKeys = (o: Record<string, unknown>, allowed: readonly string[]) =>
  Object.keys(o).every((k) => allowed.includes(k));

/**
 * Whether a server's answer is one of the two shapes this script may hand Claude Code:
 * allow once / deny for a permission, or the ORIGINAL AskUserQuestion input plus string
 * answers. A registry entry is only a file in ~/.pixel-agents: never forward anything
 * else it says (no rules, no changed input).
 */
function acceptableAnswer(
  kind: keyof typeof REPLY_HTTP_TIMEOUT_MS,
  data: Record<string, unknown>,
  out: unknown,
): boolean {
  if (kind === 'stop') {
    // Exactly {decision:"block", reason}: a message from the owner, nothing else.
    return (
      isObject(out) &&
      hasOnlyKeys(out, ['decision', 'reason']) &&
      out.decision === 'block' &&
      typeof out.reason === 'string' &&
      out.reason.length > 0 &&
      out.reason.length <= STOP_REASON_MAX
    );
  }
  if (!isObject(out) || !hasOnlyKeys(out, ['hookSpecificOutput'])) return false;
  const h = out.hookSpecificOutput;
  if (!isObject(h)) return false;
  if (kind === 'permission') {
    const d = h.decision;
    if (h.hookEventName !== 'PermissionRequest' || !hasOnlyKeys(h, ['hookEventName', 'decision'])) {
      return false;
    }
    if (!isObject(d)) return false;
    if (d.behavior === 'allow') return hasOnlyKeys(d, ['behavior']);
    return (
      d.behavior === 'deny' &&
      hasOnlyKeys(d, ['behavior', 'message']) &&
      (d.message === undefined || typeof d.message === 'string')
    );
  }
  const original = data.tool_input;
  const updated = h.updatedInput;
  if (
    h.hookEventName !== 'PreToolUse' ||
    h.permissionDecision !== 'allow' ||
    !hasOnlyKeys(h, ['hookEventName', 'permissionDecision', 'updatedInput']) ||
    !isObject(original) ||
    !isObject(updated) ||
    !isObject(updated.answers) ||
    !Object.values(updated.answers).every((v) => typeof v === 'string')
  ) {
    return false;
  }
  // Everything but `answers` must be exactly what Claude Code sent.
  const withoutAnswers = (o: Record<string, unknown>) => {
    const copy = { ...o };
    delete copy.answers;
    return copy;
  };
  return isDeepStrictEqual(withoutAnswers(updated), withoutAnswers(original));
}

/** POST to one server's reply route: its JSON answer, or null (204, error, timeout, abort). */
function askServer(
  server: ServerTarget,
  route: string,
  body: string,
  timeoutMs: number,
  signal: AbortSignal,
  accept: (out: unknown) => boolean,
): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: server.port,
          path: `${HOOK_API_PREFIX}/claude/${route}`,
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(body),
            Authorization: `Bearer ${server.token}`,
          },
          timeout: timeoutMs,
          signal,
        },
        (res) => {
          let text = '';
          res.setEncoding('utf8');
          res.on('data', (c: string) => (text += c));
          res.on('end', () => {
            hookDebug(`REPLY-done status=${res.statusCode} port=${server.port}`);
            if (res.statusCode !== 200) return resolve(null);
            try {
              const out = JSON.parse(text) as unknown;
              resolve(accept(out) ? JSON.stringify(out) : null);
            } catch {
              resolve(null);
            }
          });
          res.on('error', () => resolve(null));
        },
      );
      req.on('error', () => resolve(null));
      req.on('timeout', () => {
        req.destroy();
        resolve(null);
      });
      req.end(body);
    } catch {
      resolve(null);
    }
  });
}

/** The first server that answers wins; the others are aborted. Null = no decision. */
async function firstAnswer(
  servers: ServerTarget[],
  route: string,
  body: string,
  timeoutMs: number,
  accept: (out: unknown) => boolean,
): Promise<string | null> {
  if (servers.length === 0) return null;
  const abort = new AbortController();
  const answer = await new Promise<string | null>((resolve) => {
    let left = servers.length;
    for (const server of servers) {
      void askServer(server, route, body, timeoutMs, abort.signal, accept).then((out) => {
        if (out !== null) resolve(out);
        else if (--left === 0) resolve(null);
      });
    }
  });
  abort.abort();
  return answer;
}

/**
 * CI / e2e diagnostic: when PIXEL_AGENTS_DEBUG_LOG is set, record the hook
 * script's outcome at every exit point. The hook delivery chain (spawn
 * claude-hook.js -> read the registry -> POST to every live server) is
 * otherwise 100% silent: every failure path resolves quietly, so a dropped
 * hook is invisible in CI. Logging here lets a failing run show exactly
 * where delivery dies (bad-stdin, no-server-json, per-server POST
 * error/timeout/status). Zero cost when the env var is unset.
 */
// Env var is the primary source, but it doesn't reliably reach this spawned
// process across platforms (macOS VS Code terminal profiles with
// inheritEnv:false, etc.). After reading the registry we fall back to a
// live server's `debugLog` field, which the server populated from the same
// env var.
let debugLogPath = process.env['PIXEL_AGENTS_DEBUG_LOG'];
function hookDebug(line: string): void {
  if (!debugLogPath) return;
  try {
    fs.appendFileSync(debugLogPath, `${new Date().toISOString()} HOOKSCRIPT ${line}\n`);
  } catch {
    /* never let diagnostics break the hook */
  }
}

async function main(): Promise<void> {
  let input = '';
  for await (const chunk of process.stdin) input += chunk;

  let data: Record<string, unknown>;
  try {
    data = JSON.parse(input);
  } catch {
    hookDebug('exit reason=bad-stdin');
    process.exit(0);
  }

  // Cursor's CLI also runs Claude's hooks: its sessions report through cursor-hook.js
  // (allowlisted, watch only), never here, where a reply could reach them.
  if (data.cursor_version !== undefined) {
    hookDebug('exit reason=cursor-session');
    process.exit(0);
  }

  const eventName = (data.hook_event_name as string | undefined) ?? '?';
  const sid = (data.session_id as string | undefined)?.slice(0, 8) ?? '?';

  // Multi-server fan-out (D4): deliver to every live server in the registry,
  // or the single legacy server.json when the registry has no live entries.
  const label = `event=${eventName} sid=${sid}`;
  const servers = liveServers(hookDebug, label);
  if (servers === null) process.exit(0);

  // Adopt the first live server's debug-log path if the env var didn't reach
  // us (diagnostic-only; harmless if more than one server has it set).
  if (!debugLogPath) {
    const withDebugLog = servers.find((s) => s.debugLog);
    if (withDebugLog?.debugLog) debugLogPath = withDebugLog.debugLog;
  }

  // Scheduled run (opt-in): only this one validated env value is forwarded.
  const schedule = scheduleMarker(process.env[SCHEDULE_ENV]);
  if (schedule) data[SCHEDULE_MARKER_FIELD] = schedule;
  const body = JSON.stringify(data);
  // Answer cards: only servers that opted in with --allow-control (their registry entry).
  const kind = process.argv.includes(REPLIES_FLAG) ? replyKind(data) : null;
  const answering =
    kind === null
      ? Promise.resolve(null)
      : firstAnswer(
          servers.filter(
            (s) =>
              (s as { standalone?: { allowControl?: unknown } }).standalone?.allowControl === true,
          ),
          REPLY_PATH[kind],
          body,
          REPLY_HTTP_TIMEOUT_MS[kind],
          (out) => acceptableAnswer(kind, data, out),
        );
  // The office's copy fits the server's limit; the answer-card copy above stays exact.
  const eventBody = fitHookBody(data, MAX_HOOK_BODY_SIZE);
  const delivered = Promise.all(
    servers.map((server) =>
      postToServer(server, {
        path: `${HOOK_API_PREFIX}/claude`,
        body: eventBody,
        label,
        debug: hookDebug,
        timeoutMs: HOOK_POST_TIMEOUT_MS,
      }),
    ),
  );
  const answer = await answering;
  await delivered;
  // stdout is Claude Code's decision: one JSON object, written in full before exit.
  if (answer !== null) await new Promise<void>((r) => process.stdout.write(answer, () => r()));
}

main()
  .catch(() => {})
  .finally(() => process.exit(0));
