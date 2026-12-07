import fastifyStatic from '@fastify/static';
import fastifyWebsocket from '@fastify/websocket';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import Fastify from 'fastify';

import { agentCreatedMessage } from './agentMessages.js';
import type { AgentRuntime } from './agentRuntime.js';
import type { AgentStateStore } from './agentStateStore.js';
import type { Challenges } from './challenges.js';
import { Chat, CHAT_BROADCAST_TYPES, CHAT_MAX_WS_PAYLOAD } from './chat.js';
import type {
  AssetCache,
  ReloadAssetsSideEffect,
  SetHooksEnabledSideEffect,
} from './clientMessageHandler.js';
import { handleClientMessage } from './clientMessageHandler.js';
import {
  HOOK_API_PREFIX,
  MAX_HOOK_BODY_SIZE,
  USAGE_API_PREFIX,
  WS_CLOSE_FORBIDDEN_ORIGIN,
  WS_CLOSE_UNAUTHORIZED,
  WS_REASON_HOST_NOT_ALLOWED,
  WS_REASON_TOKEN_REQUIRED,
} from './constants.js';
import { applyReportedContext } from './contextUsage.js';
import type { Debates } from './debates.js';
import type { EndedAgents } from './endedAgents.js';
import type { OfficeTeams } from './officeTeams.js';
import { hookProviderById } from './providers/index.js';
import { CONTROL_BROADCAST_TYPES, MAX_REPLY_BODY, Replies } from './replies.js';
import type { Schedules } from './schedules.js';
import { registerTerminalRoutes } from './terminal/terminalRoutes.js';
import type { TerminalSessions } from './terminal/terminalSessions.js';
import type { AgentState } from './types.js';
import {
  PRIVILEGED_BROADCAST_TYPES,
  recordUsageReport,
  usageLimitsMessage,
} from './usageLimits.js';
import {
  bearerTokenValid,
  hostAllowed,
  isAllowedWebSocketOrigin,
  privilegedHostnames,
  redactTokenQuery,
  standaloneHandshakeVerdict,
} from './wsAuth.js';

/** Options for creating the HTTP + WebSocket server. */
export interface HttpServerOptions {
  /** true = VS Code embedded mode (ephemeral port, no static, quiet logging) */
  embedded: boolean;
  /** Host to bind to. Default: '127.0.0.1' */
  host?: string;
  /** Port to listen on. Default: 0 (auto-assign) */
  port?: number;
  /** Bearer auth token for hook and WebSocket endpoints */
  token: string;
  /** AgentStateStore for WebSocket broadcast piping */
  store: AgentStateStore;
  /** Shared agent lifecycle core (for toggle side effects + standalone restore). Optional in embedded mode. */
  runtime?: AgentRuntime;
  /** Path to SPA dist directory for static serving (standalone only) */
  staticDir?: string;
  /** Cached assets loaded at startup (standalone only) */
  assetCache?: AssetCache;
  /** Callback when a hook event is received */
  onHookEvent?: (providerId: string, event: Record<string, unknown>) => void;
  /** Invoked when setHooksEnabled is toggled via WebSocket. Standalone installs/uninstalls hooks here. */
  onSetHooksEnabled?: SetHooksEnabledSideEffect;
  /** Invoked when an external asset directory is added/removed. Standalone reloads + re-broadcasts assets here. */
  onReloadAssets?: ReloadAssetsSideEffect;
  /** PTY terminals for standalone-launched agents. Absent = terminal feature off
   *  (VS Code embedded mode, where the editor owns terminals). */
  ptyManager?: TerminalSessions;
  /** Office teams + role badges (standalone): agentoffice.config.json per Directory. */
  officeTeams?: OfficeTeams;
  /** Recently ended agents (standalone): the Needs-you board's Ended section. */
  endedAgents?: EndedAgents;
  debates?: Debates;
  schedules?: Schedules;
  /** Handoffs, review verdicts and rounds (standalone): replayed on connect. */
  challenges?: Challenges;
  /** The package root holding dist/hooks/ (standalone), from which the Usage
   *  Bars toggle installs the status line bridge script. */
  packageRoot?: string;
  /** Extra Host names (beyond loopback and a specific bind address) a
   *  privileged standalone handshake may arrive under -- e.g. a reverse proxy's
   *  public name. See wsAuth.privilegedHostnames. */
  allowedHosts?: readonly string[];
  /** Standalone --allow-control: tokened clients may act on agents. Embedded
   *  (VS Code) always may -- the editor owns that surface. */
  allowControl?: boolean;
  /** Standalone --public-view: a tokenless /ws client may watch (read-only).
   *  Without it every /ws connection needs the token. */
  publicView?: boolean;
}

/** Result of createHttpServer(). */
export interface HttpServerHandle {
  app: FastifyInstance;
  port: number;
}

const startTime = Date.now();

/**
 * Create a Fastify server with hook endpoint, health check, and WebSocket support.
 *
 * All Fastify-specific code lives in this file. The rest of the server layer is
 * framework-agnostic. If Fastify is ever replaced, only this file changes.
 */
export async function createHttpServer(options: HttpServerOptions): Promise<HttpServerHandle> {
  const app = Fastify({
    // Standalone logs every request. The privilege token rides `/ws?token=`
    // and `/terminal/:id?token=` handshakes, so the url is redacted before it
    // is written -- otherwise every (re)connect would put the secret in stdout
    // and any log file (see wsAuth.redactTokenQuery).
    logger: options.embedded ? false : { serializers: { req: serializeRequestForLog } },
    bodyLimit: MAX_HOOK_BODY_SIZE,
  });

  // No CORS: nothing cross-origin reads this server (the hook script is not a
  // browser, the SPA is same-origin), and reflecting any origin let any page read it.
  // Chat to the lead (--allow-control) sends up to 4 images over the socket: an explicit
  // cap that fits them instead of ws's 100 MiB default. Other servers keep the default.
  const chatCapable = !options.embedded && options.allowControl === true;
  await app.register(
    fastifyWebsocket,
    chatCapable ? { options: { maxPayload: CHAT_MAX_WS_PAYLOAD } } : {},
  );

  // Static SPA serving (standalone mode only)
  if (!options.embedded && options.staticDir) {
    await app.register(fastifyStatic, {
      root: options.staticDir,
      prefix: '/',
    });
    // HTML5 history fallback: serve index.html for unmatched routes
    app.setNotFoundHandler((_req, reply) => {
      reply.sendFile('index.html');
    });
  }

  // ── Routes ──────────────────────────────────────────────────

  const host = options.host ?? '127.0.0.1';
  const allowedHostnames = privilegedHostnames(host, options.allowedHosts ?? []);

  registerHealthRoute(app, options.token);
  // Answer cards exist only on a standalone server started with --allow-control.
  const replies =
    !options.embedded && options.allowControl === true ? new Replies(options.store) : undefined;
  // Chat to the lead: same gate as answer cards.
  const chat = replies && options.store ? new Chat(options.store, options.ptyManager) : undefined;
  if (replies) {
    registerReplyRoute(app, options.token, replies);
    // Before the listener closes: hand every held prompt back to its terminal.
    app.addHook('preClose', async () => replies.dispose());
  }
  if (chat) {
    registerMessageRoute(app, options.token, chat);
    app.addHook('preClose', async () => chat.dispose());
  }
  registerHookRoute(app, options, chat);
  registerUsageRoute(app, options);
  registerWebSocketRoute(app, options, allowedHostnames, replies, chat);
  registerTerminalRoutes(app, {
    token: options.token,
    allowedHostnames,
    ptyManager: options.ptyManager,
  });

  // ── Listen ──────────────────────────────────────────────────

  await app.listen({ host, port: options.port ?? 0 });
  const address = app.server.address();
  const port = typeof address === 'object' ? (address?.port ?? 0) : 0;

  return { app, port };
}

// ── Health ──────────────────────────────────────────────────────

function registerHealthRoute(app: FastifyInstance, token: string): void {
  app.get('/api/health', async (request) => ({
    status: 'ok',
    uptime: Math.floor((Date.now() - startTime) / 1000),
    // The PID only for a caller holding the token (nothing reads it today).
    ...(bearerTokenValid(request.headers.authorization, token) ? { pid: process.pid } : {}),
  }));
}

// ── Hook Events ────────────────────────────────────────────────

function registerHookRoute(
  app: FastifyInstance,
  options: HttpServerOptions,
  chat: Chat | undefined,
): void {
  app.post<{
    Params: { providerId: string };
    Body: Record<string, unknown>;
  }>(
    `${HOOK_API_PREFIX}/:providerId`,
    {
      preHandler: bearerAuth(options.token),
      schema: {
        params: {
          type: 'object',
          properties: {
            providerId: { type: 'string', pattern: '^[a-z0-9-]+$' },
          },
          required: ['providerId'],
        },
      },
    },
    async (request, reply) => {
      const { providerId } = request.params;
      const event = request.body;
      // Only providers we ship; an unknown id never reaches a provider's code paths.
      if (!hookProviderById(providerId)) return reply.code(404).send('unknown provider');
      // Cursor's CLI also runs Claude's hooks: its events come (once, allowlisted) on /cursor.
      if (providerId === 'claude' && event.cursor_version !== undefined) return reply.send('ok');

      if (event.session_id && event.hook_event_name) {
        if (providerId === 'claude') chat?.noteHook(event);
        options.onHookEvent?.(providerId, event);
      }

      reply.send('ok');
    },
  );
}

// ── Answer cards ───────────────────────────────────────────────

/** claude-hook.js --replies: hold a permission prompt or AskUserQuestion until the
 *  owner answers from the office (replies.ts). 204 = no decision, at once unless an
 *  office is present. */
function registerReplyRoute(app: FastifyInstance, token: string, replies: Replies): void {
  app.post<{ Body: Record<string, unknown> }>(
    `${HOOK_API_PREFIX}/claude/reply`,
    { preHandler: bearerAuth(token), bodyLimit: MAX_REPLY_BODY },
    async (request, reply) => {
      const body = request.body;
      if (!body || typeof body !== 'object' || !replies.online()) return reply.code(204).send();
      // The hook gave up (Claude Code's own timeout, Esc, exit): nobody can receive an answer.
      const aborted = new AbortController();
      reply.raw.on('close', () => {
        if (!reply.raw.writableEnded) aborted.abort();
      });
      const out = await replies.handleHook(body, aborted.signal);
      if (aborted.signal.aborted) return reply;
      return out ? reply.code(200).send(out) : reply.code(204).send();
    },
  );
}

/** claude-hook.js --replies on Stop: a quick look for a message the owner queued for this
 *  lead (chat.ts). 200 = Claude Code's {decision:"block",reason}; 204 = let it stop. */
function registerMessageRoute(app: FastifyInstance, token: string, chat: Chat): void {
  app.post<{ Body: Record<string, unknown> }>(
    `${HOOK_API_PREFIX}/claude/message`,
    { preHandler: bearerAuth(token) },
    async (request, reply) => {
      const body = request.body;
      const out = body && typeof body === 'object' ? chat.stopHook(body) : null;
      return out ? reply.code(200).send(out) : reply.code(204).send();
    },
  );
}

// ── Usage reports ──────────────────────────────────────────────

/** A provider's usage bridge reports the account's plan limits here. Stored,
 *  and passed on to the office when they moved (recordUsageReport). */
function registerUsageRoute(app: FastifyInstance, options: HttpServerOptions): void {
  app.post<{ Params: { providerId: string }; Body: unknown }>(
    `${USAGE_API_PREFIX}/:providerId`,
    {
      preHandler: bearerAuth(options.token),
      schema: {
        params: {
          type: 'object',
          properties: { providerId: { type: 'string', pattern: '^[a-z0-9-]+$' } },
          required: ['providerId'],
        },
      },
    },
    async (request, reply) => {
      const provider = hookProviderById(request.params.providerId);
      if (provider && recordUsageReport(provider, request.body)) {
        options.store.broadcast({ ...usageLimitsMessage(provider.id) });
      }
      const context = provider?.usageBridge?.normalizeContext(request.body);
      if (context) applyReportedContext(options.store, context);
      reply.send('ok');
    },
  );
}

// ── WebSocket ──────────────────────────────────────────────────

function registerWebSocketRoute(
  app: FastifyInstance,
  options: HttpServerOptions,
  allowedHostnames: ReadonlySet<string>,
  replies: Replies | undefined,
  chat: Chat | undefined,
): void {
  app.get('/ws', { websocket: true }, (socket, request) => {
    // CONNECTION gate. Embedded (VS Code) requires the Bearer token.
    // Standalone requires a same-origin handshake (isAllowedWebSocketOrigin),
    // then the server token AND a Host in the allow-list -- watching included,
    // so a DNS-rebound page gets nothing. --public-view lets a tokenless client
    // watch (read-only), still only under an allowed Host.
    if (options.embedded) {
      if (!bearerTokenValid(request.headers.authorization, options.token)) {
        socket.close(WS_CLOSE_UNAUTHORIZED, 'unauthorized');
        return;
      }
    } else if (!isAllowedWebSocketOrigin(request.headers.origin, request.headers.host)) {
      socket.close(WS_CLOSE_FORBIDDEN_ORIGIN, 'forbidden origin');
      return;
    }

    // Both modes prove privilege with the SAME out-of-band secret, differently
    // carried: embedded sends the Bearer token it was handed in-process;
    // standalone sends the `?token=` the CLI printed in the local URL and the
    // SPA forwarded on this handshake, and it must arrive under an allowed Host
    // -- the same verdict the terminal socket applies. A network POSITION
    // never grants privilege, because every position is reproducible by a
    // forwarder; the Host allowlist can only take it away.
    let privileged = options.embedded;
    if (!options.embedded) {
      const verdict = standaloneHandshakeVerdict(
        request.url,
        request.headers.host,
        options.token,
        allowedHostnames,
      );
      // Token first, so an untokened probe learns nothing about the allowlist.
      if (verdict === 'bad-token' && !options.publicView) {
        socket.close(WS_CLOSE_UNAUTHORIZED, WS_REASON_TOKEN_REQUIRED);
        return;
      }
      if (!hostAllowed(request.headers.host, allowedHostnames)) {
        // The operator may have the right URL but reached us under a name they
        // never listed (typically a reverse proxy). Say how to fix it.
        console.warn(
          `[Pixel Agents] Refused a /ws connection via Host "${request.headers.host ?? ''}": restart with --allowed-host <that name> to allow it.`,
        );
        socket.close(WS_CLOSE_FORBIDDEN_ORIGIN, WS_REASON_HOST_NOT_ALLOWED);
        return;
      }
      privileged = verdict === 'privileged';
    }

    const { store } = options;

    // Pipe store events to WebSocket client
    const onAgentAdded = (id: number, agent: AgentState) => {
      safeSend(socket, agentCreatedMessage(id, agent));
    };

    const onAgentRemoved = (id: number) => {
      safeSend(socket, { type: 'agentClosed', id });
    };

    const onBroadcast = (message: Record<string, unknown>) => {
      // The operator's account usage is not for read-only viewers.
      if (!privileged && PRIVILEGED_BROADCAST_TYPES.has(String(message.type))) return;
      // Answer cards: only tokened sockets of a control-allowed server (never viewers).
      if (!(privileged && replies) && CONTROL_BROADCAST_TYPES.has(String(message.type))) return;
      if (!(privileged && chat) && CHAT_BROADCAST_TYPES.has(String(message.type))) return;
      safeSend(socket, message);
    };

    store.on('agentAdded', onAgentAdded);
    store.on('agentRemoved', onAgentRemoved);
    store.on('broadcast', onBroadcast);

    // Handle incoming client messages
    socket.on('message', (data: Buffer | string) => {
      try {
        const msg = JSON.parse(data.toString()) as Record<string, unknown>;
        if (!options.embedded && msg.type) {
          console.log('[Pixel Agents] WS client message:', msg.type);
        }
        handleClientMessage(msg, (m) => safeSend(socket, m), {
          store,
          runtime: options.runtime,
          cache: options.assetCache ?? null,
          onSetHooksEnabled: options.onSetHooksEnabled,
          onReloadAssets: options.onReloadAssets,
          packageRoot: options.packageRoot,
          privileged,
          allowControl: options.embedded || options.allowControl === true,
          ptyManager: options.ptyManager,
          officeTeams: options.officeTeams,
          endedAgents: options.endedAgents,
          debates: options.debates,
          schedules: options.schedules,
          challenges: options.challenges,
          replies,
          chat,
        });
      } catch {
        // Malformed JSON, ignore
      }
    });

    socket.on('close', () => {
      store.off('agentAdded', onAgentAdded);
      store.off('agentRemoved', onAgentRemoved);
      store.off('broadcast', onBroadcast);
    });
  });
}

// ── Auth Helper ────────────────────────────────────────────────

function bearerAuth(expectedToken: string) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    if (!bearerTokenValid(request.headers.authorization, expectedToken)) {
      reply.code(401).send('unauthorized');
    }
  };
}

// ── Logging ────────────────────────────────────────────────────

/** Fastify's default request serializer, minus the token query. Exported so a
 *  test can pin that the secret never reaches the log line. */
export function serializeRequestForLog(request: FastifyRequest): Record<string, unknown> {
  return {
    method: request.method,
    url: redactTokenQuery(request.url),
    hostname: request.hostname,
    remoteAddress: request.ip,
    remotePort: request.socket.remotePort,
  };
}

// ── Utilities ──────────────────────────────────────────────────

function safeSend(
  socket: { send: (data: string) => void; readyState: number },
  message: Record<string, unknown>,
): void {
  // WebSocket.OPEN = 1
  if (socket.readyState === 1) {
    socket.send(JSON.stringify(message));
  }
}
