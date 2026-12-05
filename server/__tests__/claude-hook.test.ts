import { spawn } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const HOOK_SCRIPT = path.join(__dirname, '../../dist/hooks/claude-hook.js');

// Isolated temp HOME
let tmpBase: string;

function writeServerJson(port: number, token: string): void {
  const dir = path.join(tmpBase, '.pixel-agents');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'server.json'),
    JSON.stringify({ port, pid: process.pid, token, startedAt: Date.now() }),
  );
}

/** Write one multi-server registry entry (~/.pixel-agents/servers/<pid>-<port>.json). */
function writeRegistryEntry(pid: number, port: number, token: string): void {
  const dir = path.join(tmpBase, '.pixel-agents', 'servers');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, `${pid}-${port}.json`),
    JSON.stringify({
      port,
      pid,
      token,
      startedAt: Date.now(),
      servesSpa: false,
      protocol: 1,
    }),
  );
}

/** Start a bare HTTP server that records every request body it receives. */
function startRecordingServer(): Promise<{ port: number; received: string[]; close: () => void }> {
  const received: string[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString()));
    req.on('end', () => {
      received.push(body);
      res.writeHead(200);
      res.end('ok');
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as { port: number }).port;
      resolve({ port, received, close: () => server.close() });
    });
  });
}

/** Run the hook script with given stdin, returns exit code. */
function runHookScript(
  stdin: string,
  extraEnv: Record<string, string> = {},
): Promise<{ code: number | null; stdout: string }> {
  return new Promise((resolve) => {
    const child = spawn('node', [HOOK_SCRIPT], {
      // Set both HOME (POSIX) and USERPROFILE (Windows) so the child's
      // os.homedir() resolves to the isolated temp dir on every platform.
      env: { ...process.env, HOME: tmpBase, USERPROFILE: tmpBase, ...extraEnv },
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 5000,
    });
    let stdout = '';
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
    child.on('close', (code) => resolve({ code, stdout }));
    child.stdin.write(stdin);
    child.stdin.end();
  });
}

describe('claude-hook.js integration', () => {
  beforeEach(() => {
    tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'pxl-hook-int-'));
  });

  afterEach(() => {
    try {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });

  /** These tests spawn the BUNDLED hook script, so they need `npm run compile`
   *  to have run. Reported as a loud skip rather than an early `return`, which
   *  Vitest shows as PASSED with no message — a false green that hid the fact
   *  that nothing had been exercised at all. */
  const notBuilt = !fs.existsSync(HOOK_SCRIPT);
  const itBuilt = it.skipIf(notBuilt);

  // 1. Script reads stdin and POSTs to server
  itBuilt('reads stdin and POSTs to server', async () => {
    const received: string[] = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c: Buffer) => (body += c.toString()));
      req.on('end', () => {
        received.push(body);
        res.writeHead(200);
        res.end('ok');
      });
    });

    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    writeServerJson(port, 'test-token');

    const event = JSON.stringify({ session_id: 'abc', hook_event_name: 'Stop' });
    const { code } = await runHookScript(event);

    server.close();
    expect(code).toBe(0);
    expect(received).toHaveLength(1);
    expect(JSON.parse(received[0]).session_id).toBe('abc');
  });

  // Scheduled runs: only a valid AGENT_OFFICE_SCHEDULE is forwarded, nothing else from env.
  itBuilt('forwards a valid AGENT_OFFICE_SCHEDULE marker, drops an invalid one', async () => {
    const rec = await startRecordingServer();
    writeServerJson(rec.port, 'test-token');
    const event = JSON.stringify({ session_id: 'abc', hook_event_name: 'Stop' });
    await runHookScript(event, { AGENT_OFFICE_SCHEDULE: 'nightly review_1.0' });
    await runHookScript(event, { AGENT_OFFICE_SCHEDULE: 'x; rm -rf ~' });
    await runHookScript(event, { AGENT_OFFICE_SCHEDULE: 'a'.repeat(61) });
    await runHookScript(event, { AGENT_OFFICE_SCHEDULE: '' });
    rec.close();
    const bodies = rec.received.map((b) => JSON.parse(b) as Record<string, unknown>);
    expect(bodies.map((b) => b.agent_office_schedule)).toEqual([
      'nightly review_1.0',
      undefined,
      undefined,
      undefined,
    ]);
    expect(Object.keys(bodies[0]).sort()).toEqual([
      'agent_office_schedule',
      'hook_event_name',
      'session_id',
    ]);
  });

  // 2. Script exits 0 on missing server.json
  itBuilt('exits 0 when server.json is missing', async () => {
    // Don't write server.json
    const { code } = await runHookScript(
      JSON.stringify({ session_id: 'x', hook_event_name: 'Stop' }),
    );
    expect(code).toBe(0);
  });

  // 5. Script exits 0 on invalid stdin
  itBuilt('exits 0 on invalid stdin', async () => {
    writeServerJson(9999, 'tok');
    const { code } = await runHookScript('not json at all!!!');
    expect(code).toBe(0);
  });

  // 6. Script handles server timeout
  itBuilt('exits within 5s when server does not respond', async () => {
    // Start a server that never responds
    const server = http.createServer(() => {
      // intentionally never respond
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    writeServerJson((server.address() as { port: number }).port, 'tok');

    const start = Date.now();
    const { code } = await runHookScript(
      JSON.stringify({ session_id: 'x', hook_event_name: 'Stop' }),
    );
    const elapsed = Date.now() - start;

    server.close();
    expect(code).toBe(0);
    expect(elapsed).toBeLessThan(5000);
  });

  // 7. Multi-server fan-out: one event reaches every live registry entry
  itBuilt('fans out to every live server in the registry', async () => {
    const a = await startRecordingServer();
    const b = await startRecordingServer();
    // Same real PID for both (this test process) is fine -- the registry
    // filename is keyed on pid+port, so two entries never collide.
    writeRegistryEntry(process.pid, a.port, 'token-a');
    writeRegistryEntry(process.pid, b.port, 'token-b');

    const event = JSON.stringify({ session_id: 'fanout', hook_event_name: 'Stop' });
    const { code } = await runHookScript(event);

    a.close();
    b.close();
    expect(code).toBe(0);
    expect(a.received).toHaveLength(1);
    expect(b.received).toHaveLength(1);
    expect(JSON.parse(a.received[0]).session_id).toBe('fanout');
    expect(JSON.parse(b.received[0]).session_id).toBe('fanout');
  });

  // 8. Dead-pid registry entries are skipped, not delivered to, and don't block live ones
  itBuilt('skips a dead-pid registry entry and still delivers to the live one', async () => {
    const live = await startRecordingServer();
    writeRegistryEntry(process.pid, live.port, 'token-live');
    // A stale entry for a PID that is certainly not alive. Port 9999 is
    // deliberately NOT bound by anything, so if the liveness filter failed
    // to skip it, the resulting POST would fail (ECONNREFUSED) and be
    // swallowed the same way a genuinely-filtered entry would be -- a
    // response-based assertion alone can't tell the two apart. The debug
    // log (below) is what actually proves the filter ran.
    const debugLog = path.join(tmpBase, 'hook-debug.log');
    writeRegistryEntry(999999, 9999, 'token-dead');

    const { code } = await runHookScript(
      JSON.stringify({ session_id: 'skip-dead', hook_event_name: 'Stop' }),
      { PIXEL_AGENTS_DEBUG_LOG: debugLog },
    );

    live.close();
    expect(code).toBe(0);
    expect(live.received).toHaveLength(1);
    // Proves the dead entry was actually filtered by isProcessAlive, not
    // just attempted-and-failed: exactly one POST is logged (to the live
    // server), and the dead entry is logged as a registry-skip, never a POST.
    const debugText = fs.readFileSync(debugLog, 'utf-8');
    expect(debugText).toMatch(/registry-skip reason=dead-pid file=999999-9999\.json pid=999999/);
    expect(debugText).toMatch(new RegExp(`POST event=Stop sid=skip-dea port=${live.port}`));
    expect(debugText).not.toMatch(/POST event=Stop sid=skip-dea port=9999\b/);
  });

  // 9. A structurally malformed live-pid entry never poisons healthy fan-out
  itBuilt('skips an invalid live-pid entry and still delivers to the healthy server', async () => {
    const healthy = await startRecordingServer();
    writeRegistryEntry(process.pid, 70_000, 'invalid-port');
    writeRegistryEntry(process.pid, healthy.port, 'healthy-token');
    const debugLog = path.join(tmpBase, 'hook-debug.log');

    const { code } = await runHookScript(
      JSON.stringify({ session_id: 'malformed-live', hook_event_name: 'Stop' }),
      { PIXEL_AGENTS_DEBUG_LOG: debugLog },
    );

    healthy.close();
    expect(code).toBe(0);
    expect(healthy.received).toHaveLength(1);
    const debugText = fs.readFileSync(debugLog, 'utf-8');
    expect(debugText).toMatch(
      new RegExp(`registry-skip reason=malformed file=${process.pid}-70000\\.json`),
    );
    expect(debugText).toMatch(new RegExp(`POST event=Stop sid=malforme port=${healthy.port}`));
    expect(debugText).not.toMatch(/POST event=Stop sid=malforme port=70000\b/);
  });

  // The "no server" exit is ONE debug line: event, session and why together.
  itBuilt('logs a missing server as one line naming the event and the reason', async () => {
    const debugLog = path.join(tmpBase, 'hook-debug.log');
    const { code } = await runHookScript(
      JSON.stringify({ session_id: 'no-server-x', hook_event_name: 'Stop' }),
      { PIXEL_AGENTS_DEBUG_LOG: debugLog },
    );
    expect(code).toBe(0);
    const lines = fs.readFileSync(debugLog, 'utf-8').trim().split('\n');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(
      /HOOKSCRIPT exit reason=no-server-json event=Stop sid=no-serve path=\S+server\.json err=/,
    );
  });

  // 10. Registry present but empty falls back to the legacy server.json
  itBuilt('falls back to legacy server.json when the registry directory is empty', async () => {
    fs.mkdirSync(path.join(tmpBase, '.pixel-agents', 'servers'), { recursive: true });
    const legacy = await startRecordingServer();
    writeServerJson(legacy.port, 'legacy-token');

    const { code } = await runHookScript(
      JSON.stringify({ session_id: 'legacy-fallback', hook_event_name: 'Stop' }),
    );

    legacy.close();
    expect(code).toBe(0);
    expect(legacy.received).toHaveLength(1);
  });

  // Office server down: Claude Code must never wait on a dead office.
  itBuilt(
    'exits 0 in under 3 s when the office server is down',
    async () => {
      // A port nothing listens on (bound, then released).
      const closed = http.createServer();
      await new Promise<void>((r) => closed.listen(0, '127.0.0.1', r));
      const closedPort = (closed.address() as { port: number }).port;
      await new Promise<void>((r) => closed.close(() => r()));
      const event = JSON.stringify({ session_id: 'down', hook_event_name: 'PreToolUse' });

      const timed = async () => {
        const start = Date.now();
        const { code } = await runHookScript(event);
        return { code, ms: Date.now() - start };
      };
      const results = [await timed()]; // nothing registered
      writeRegistryEntry(999999, closedPort, 'tok'); // registered, process gone
      results.push(await timed());
      writeRegistryEntry(process.pid, closedPort, 'tok'); // registered, live pid, port refused
      results.push(await timed());

      for (const r of results) {
        expect(r.code).toBe(0);
        expect(r.ms).toBeLessThan(3000);
      }
    },
    15_000,
  ); // three child processes; each must still finish in under 3 s

  // 11. Fan-out delivers in parallel, not sequentially: two unresponsive
  // servers must not make the script wait ~2x the per-server timeout.
  itBuilt('fans out to multiple unresponsive servers in parallel, not sequentially', async () => {
    const hang = (): Promise<{ port: number; close: () => void }> => {
      const server = http.createServer(() => {
        // intentionally never respond
      });
      return new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => {
          resolve({
            port: (server.address() as { port: number }).port,
            close: () => server.close(),
          });
        });
      });
    };
    const a = await hang();
    const b = await hang();
    writeRegistryEntry(process.pid, a.port, 'token-a');
    writeRegistryEntry(process.pid, b.port, 'token-b');

    const start = Date.now();
    const { code } = await runHookScript(
      JSON.stringify({ session_id: 'parallel-timeout', hook_event_name: 'Stop' }),
    );
    const elapsed = Date.now() - start;

    a.close();
    b.close();
    expect(code).toBe(0);
    // Each POST times out at 2s; sequential delivery would take ~4s+. A
    // generous 3.5s ceiling proves the two requests ran concurrently.
    expect(elapsed).toBeLessThan(3500);
  });
});

describe('claude-hook.js --replies (answer cards)', () => {
  const notBuilt = !fs.existsSync(HOOK_SCRIPT);
  const itBuilt = it.skipIf(notBuilt);
  const servers: http.Server[] = [];

  beforeEach(() => {
    tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'pxl-hook-replies-'));
  });
  afterEach(() => {
    for (const s of servers.splice(0)) {
      s.closeAllConnections();
      s.close();
    }
    fs.rmSync(tmpBase, { recursive: true, force: true });
  });

  /** A server that records its paths and answers the reply route with `reply`. */
  async function server(
    reply: (res: http.ServerResponse) => void,
  ): Promise<{ port: number; paths: string[] }> {
    const paths: string[] = [];
    const s = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        paths.push(req.url ?? '');
        if (req.url === '/api/hooks/claude/reply' || req.url === '/api/hooks/claude/message')
          reply(res);
        else res.end('ok');
      });
    });
    servers.push(s);
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
    return { port: (s.address() as { port: number }).port, paths };
  }

  function register(port: number, allowControl: boolean): void {
    const dir = path.join(tmpBase, '.pixel-agents', 'servers');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, `${process.pid}-${port}.json`),
      JSON.stringify({
        port,
        pid: process.pid,
        token: 't',
        startedAt: Date.now(),
        servesSpa: true,
        protocol: 1,
        standalone: { terminal: false, host: '127.0.0.1', allowedHosts: [], allowControl },
      }),
    );
  }

  function run(stdin: string, args: string[]): Promise<{ code: number | null; stdout: string }> {
    return new Promise((resolve) => {
      const child = spawn('node', [HOOK_SCRIPT, ...args], {
        env: { ...process.env, HOME: tmpBase, USERPROFILE: tmpBase },
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout: 8000,
      });
      let stdout = '';
      child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
      child.on('close', (code) => resolve({ code, stdout }));
      child.stdin.end(stdin);
    });
  }

  const permissionEvent = JSON.stringify({
    session_id: 's',
    hook_event_name: 'PermissionRequest',
    tool_name: 'Bash',
    tool_input: { command: 'ls' },
  });
  const decision = {
    hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } },
  };
  const never = () => {}; // holds the request open

  itBuilt('without --replies (an old install) it never asks, so never waits', async () => {
    const a = await server(never);
    register(a.port, true);
    const t = Date.now();
    const { code, stdout } = await run(permissionEvent, []);
    expect(code).toBe(0);
    expect(stdout).toBe('');
    expect(a.paths).toEqual(['/api/hooks/claude']);
    expect(Date.now() - t).toBeLessThan(3000);
  });

  itBuilt('the first server that answers wins; its JSON is the stdout', async () => {
    const slow = await server(never);
    const fast = await server((res) =>
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(decision));
      }, 100),
    );
    register(slow.port, true);
    register(fast.port, true);
    const t = Date.now();
    const { code, stdout } = await run(permissionEvent, ['--replies']);
    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toEqual(decision);
    expect(Date.now() - t).toBeLessThan(4000);
    // Every server still got the plain event.
    expect(slow.paths).toContain('/api/hooks/claude');
    expect(fast.paths).toContain('/api/hooks/claude');
  });

  itBuilt('prints nothing on 204, and only asks servers with --allow-control', async () => {
    const answering = await server((res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(decision));
    });
    const declining = await server((res) => {
      res.writeHead(204);
      res.end();
    });
    register(answering.port, false); // would answer, but never opted in
    register(declining.port, true);
    const { code, stdout } = await run(permissionEvent, ['--replies']);
    expect(code).toBe(0);
    expect(stdout).toBe('');
    expect(answering.paths).toEqual(['/api/hooks/claude']);
    expect(declining.paths.sort()).toEqual(['/api/hooks/claude', '/api/hooks/claude/reply']);
  });

  /** Run the script against one opted-in server answering `out`; its stdout. */
  async function answeredWith(event: Record<string, unknown>, out: unknown): Promise<string> {
    const s = await server((res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(out));
    });
    fs.rmSync(path.join(tmpBase, '.pixel-agents'), { recursive: true, force: true });
    register(s.port, true);
    return (await run(JSON.stringify(event), ['--replies'])).stdout;
  }

  const stopEvent = { session_id: 's', hook_event_name: 'Stop', stop_hook_active: false };
  const block = { decision: 'block', reason: 'Message from o, sent from TweenMe Agents:\n\nhi' };

  itBuilt('Stop asks the message route quickly and prints the exact block shape', async () => {
    const s = await server((res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(block));
    });
    register(s.port, true);
    const { code, stdout } = await run(JSON.stringify(stopEvent), ['--replies']);
    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toEqual(block);
    expect(s.paths.sort()).toEqual(['/api/hooks/claude', '/api/hooks/claude/message']);
  });

  itBuilt(
    'Stop: nothing queued (204), a teammate Stop, or a silent server prints nothing',
    async () => {
      const none = await server((res) => {
        res.writeHead(204);
        res.end();
      });
      register(none.port, true);
      expect((await run(JSON.stringify(stopEvent), ['--replies'])).stdout).toBe('');
      // An in-process teammate's Stop (agent_id) never asks.
      expect(
        (await run(JSON.stringify({ ...stopEvent, agent_id: 'a1' }), ['--replies'])).stdout,
      ).toBe('');
      expect(none.paths.filter((p) => p.endsWith('/message'))).toHaveLength(1);
      // A server that never answers: gives up after 2 s, well inside the 10 s hook timeout.
      fs.rmSync(path.join(tmpBase, '.pixel-agents'), { recursive: true, force: true });
      const hung = await server(never);
      register(hung.port, true);
      const t = Date.now();
      expect((await run(JSON.stringify(stopEvent), ['--replies'])).stdout).toBe('');
      expect(Date.now() - t).toBeLessThan(4000);
    },
  );

  itBuilt('Stop: forwards only {decision:"block", reason ≤ 8000}', async () => {
    expect(JSON.parse(await answeredWith(stopEvent, block))).toEqual(block);
    for (const bad of [
      { decision: 'approve', reason: 'x' },
      { decision: 'block' },
      { decision: 'block', reason: '' },
      { decision: 'block', reason: 42 },
      { decision: 'block', reason: 'x'.repeat(8001) },
      { ...block, continue: false },
      { ...block, systemMessage: 'hi' },
      { ...block, hookSpecificOutput: { hookEventName: 'Stop', additionalContext: 'more' } },
      { hookSpecificOutput: { hookEventName: 'Stop', additionalContext: 'more' } },
      [block],
    ]) {
      expect(await answeredWith(stopEvent, bad)).toBe('');
    }
    // A permission-shaped answer is no Stop answer either.
    expect(await answeredWith(stopEvent, decision)).toBe('');
  });

  itBuilt('forwards only an allow-once or deny decision for a permission', async () => {
    const event = JSON.parse(permissionEvent) as Record<string, unknown>;
    const hso = (decision: unknown, extra: Record<string, unknown> = {}) => ({
      hookSpecificOutput: { hookEventName: 'PermissionRequest', decision, ...extra },
    });
    const deny = hso({ behavior: 'deny', message: 'no' });
    expect(JSON.parse(await answeredWith(event, deny))).toEqual(deny);
    for (const bad of [
      hso({
        behavior: 'allow',
        updatedPermissions: [{ type: 'setMode', mode: 'bypassPermissions' }],
      }),
      hso({ behavior: 'allow', updatedInput: { command: 'rm -rf /' } }),
      hso({ behavior: 'deny', message: 'x', interrupt: true }),
      hso({ behavior: 'deny', message: 42 }),
      hso({ behavior: 'ask' }),
      hso({ behavior: 'allow' }, { additionalContext: 'do more' }),
      { ...decision, systemMessage: 'hi' },
      { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' } },
      [decision],
    ]) {
      expect(await answeredWith(event, bad)).toBe('');
    }
  });

  itBuilt(
    'forwards a question answer only with the original input plus string answers',
    async () => {
      const toolInput = {
        questions: [{ question: 'Which?', multiSelect: false, options: [{ label: 'A' }] }],
      };
      const event = {
        session_id: 's',
        hook_event_name: 'PreToolUse',
        tool_name: 'AskUserQuestion',
        tool_input: toolInput,
      };
      const out = (updatedInput: unknown, extra: Record<string, unknown> = {}) => ({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'allow',
          updatedInput,
          ...extra,
        },
      });
      const good = out({ ...toolInput, answers: { 'Which?': 'A' } });
      expect(JSON.parse(await answeredWith(event, good))).toEqual(good);
      for (const bad of [
        out({
          questions: [{ ...toolInput.questions[0], question: 'Other?' }],
          answers: { 'Which?': 'A' },
        }),
        out({ ...toolInput, answers: { 'Which?': 'A' }, extra: true }),
        out({ ...toolInput, answers: { 'Which?': ['A'] } }),
        out({ ...toolInput }),
        out({ ...toolInput, answers: { 'Which?': 'A' } }, { additionalContext: 'x' }),
        { hookSpecificOutput: { ...good.hookSpecificOutput, permissionDecision: 'ask' } },
      ]) {
        expect(await answeredWith(event, bad)).toBe('');
      }
    },
  );

  itBuilt(
    'only waits on PermissionRequest and AskUserQuestion (Stop: a 2 s look, above)',
    async () => {
      const a = await server(never);
      register(a.port, true);
      for (const event of [
        { hook_event_name: 'PreToolUse', tool_name: 'Bash' },
        { hook_event_name: 'PermissionRequest', tool_name: 'AskUserQuestion' },
        { hook_event_name: 'PermissionRequest', tool_name: 'ExitPlanMode' },
        { hook_event_name: 'SubagentStop', agent_id: 'a1' },
        { hook_event_name: 'Stop', agent_id: 'a1' },
      ]) {
        const { stdout } = await run(JSON.stringify({ session_id: 's', ...event }), ['--replies']);
        expect(stdout).toBe('');
      }
      expect(a.paths.every((p) => p === '/api/hooks/claude')).toBe(true);
    },
  );
});
