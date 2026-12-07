#!/usr/bin/env node

/**
 * Standalone CLI entry point: `npx pixel-agents`
 *
 * Starts the Fastify server in standalone mode with SPA serving and WebSocket.
 * Loads all assets (PNGs -> SpriteData) on startup and caches in memory.
 * Each connecting WebSocket client receives the full state on webviewReady.
 */

import { spawn } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

import { PRODUCT_NAME } from '../../core/src/branding.js';
import { AgentRuntime } from './agentRuntime.js';
import { AgentStateStore } from './agentStateStore.js';
import {
  buildAssetCache,
  loadAllFurniture,
  loadAllPets,
  loadExternalCharacters,
} from './assetReload.js';
import { Challenges } from './challenges.js';
import { getCharacterProfiles, watchCharacterProfiles } from './characterProfilesPersistence.js';
import type { AssetCache, ReloadAssetsSideEffect } from './clientMessageHandler.js';
import {
  getHooksConsent,
  getHooksEnabled,
  grantHooksConsent,
  readConfig,
} from './configPersistence.js';
import {
  MAX_PORT,
  MIN_PORT,
  PTY_HOST_SCRIPT,
  TERMINAL_CONTROL_OFF_REASON,
  TERMINAL_DISABLED_BY_FLAG_REASON,
  WILDCARD_HOSTNAMES,
} from './constants.js';
import { CursorSessions } from './cursorSessions.js';
import { Debates } from './debates.js';
import { setProjectScope } from './directories.js';
import { EndedAgents } from './endedAgents.js';
import { FileStateAdapter } from './fileStateAdapter.js';
import { hostDirectory } from './hostDirectory.js';
import { OfficeTeams } from './officeTeams.js';
import { copyBundledScript } from './providers/hook/claude/bundledScripts.js';
import { hooksLackReplies } from './providers/hook/claude/claudeHookInstaller.js';
import { CONSENT_FACT_REPLIES } from './providers/hook/claude/consentCopy.js';
import { CURSOR_HOOK_SCRIPT_NAME } from './providers/hook/cursor/cursorHooksFile.js';
import {
  claudeProvider,
  copyHookScript,
  cursorProvider,
  hookProviderById,
  hookProviders,
} from './providers/index.js';
import { Schedules } from './schedules.js';
import { PixelAgentsServer } from './server.js';
import { installTeamKit } from './teamKit.js';
import {
  defaultPtyHostSocket,
  ptyHostLogFile,
  socketPathProblem,
} from './terminal/ptyHostProtocol.js';
import { PtySessionManager } from './terminal/ptySessionManager.js';
import { RemotePtySessions, startPtyHostProcess } from './terminal/remotePtySessions.js';
import { reattachTerminalAgents } from './terminal/standaloneAgentLauncher.js';
import type { TerminalSessions } from './terminal/terminalSessions.js';
import { setChallengeListener } from './transcriptParser.js';
import { isLoopbackHost, normalizeHostname } from './wsAuth.js';

/** Prefix of the lines this CLI prints for the user. */
const LOG = `[${PRODUCT_NAME}]`;

// ── Argument parsing ──────────────────────────────────────────

export interface CliArgs {
  /** Unset -> ephemeral (OS-assigned) port, so multiple standalone instances
   *  can run at once without a collision. --port picks a fixed one. */
  port?: number;
  host: string;
  /** False when --no-terminal was passed: the office only watches agents; the
   *  browser can neither launch them nor attach to their terminals. */
  terminal: boolean;
  /** --allowed-host names (repeatable): extra Host names, beyond loopback and a
   *  specific --host, that a tokened browser session is privileged under --
   *  typically a reverse proxy's public name. See wsAuth.privilegedHostnames. */
  allowedHosts: string[];
  /** --rotate-token: replace the persisted server token before starting. */
  rotateToken: boolean;
  /** --pty-host (development only): keep the agents' terminals in a separate
   *  long-lived process, so restarting the server doesn't end them. */
  ptyHost: boolean;
  /** --pty-host-socket: where that process listens (default under ~/.pixel-agents). */
  ptyHostSocket?: string;
  /** --allow-control: the browser may launch, resume and close agents, set the
   *  permission posture and use the terminal. Off by default (watch only). */
  allowControl: boolean;
  /** --public-view: a tokenless browser may watch (read-only), under an allowed
   *  Host. Off by default: every /ws connection needs the token. */
  publicView: boolean;
  /** --project <dir>: an office for that project only (resolved; checked in main). */
  project?: string;
  /** --open: open the tokened URL in the default browser once the office is up. */
  open: boolean;
}

/** Thrown by parseArgs on an invalid --port. Kept separate from process.exit so
 *  the parsing logic stays a pure, unit-testable function -- main() is the only
 *  place that turns a bad argument into an exit code. */
export class CliArgsError extends Error {}

export function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    host: '127.0.0.1',
    terminal: true,
    allowedHosts: [],
    rotateToken: false,
    ptyHost: false,
    allowControl: false,
    publicView: false,
    open: false,
  };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--port' || argv[i] === '-p') {
      const raw = argv[i + 1];
      if (raw === undefined) {
        throw new CliArgsError(
          `Missing value for ${argv[i]}: expected an integer between ${MIN_PORT} and ${MAX_PORT}.`,
        );
      }
      const parsed = Number(raw);
      if (!Number.isInteger(parsed) || parsed < MIN_PORT || parsed > MAX_PORT) {
        throw new CliArgsError(
          `Invalid --port "${raw}": must be an integer between ${MIN_PORT} and ${MAX_PORT}.`,
        );
      }
      args.port = parsed;
      i++;
    } else if (argv[i] === '--host' && argv[i + 1]) {
      args.host = argv[i + 1];
      i++;
    } else if (argv[i] === '--allowed-host') {
      const raw = argv[i + 1];
      const name = normalizeHostname(raw);
      if (name === null || (WILDCARD_HOSTNAMES as readonly string[]).includes(name)) {
        throw new CliArgsError(
          raw === undefined
            ? 'Missing value for --allowed-host: expected a host name, e.g. my-mac.tailnet.ts.net.'
            : `Invalid --allowed-host "${raw}": expected a host name, e.g. my-mac.tailnet.ts.net.`,
        );
      }
      args.allowedHosts.push(raw as string);
      i++;
    } else if (argv[i] === '--rotate-token') {
      args.rotateToken = true;
    } else if (argv[i] === '--no-terminal') {
      args.terminal = false;
    } else if (argv[i] === '--allow-control') {
      args.allowControl = true;
    } else if (argv[i] === '--public-view') {
      args.publicView = true;
    } else if (argv[i] === '--open') {
      args.open = true;
    } else if (argv[i] === '--project') {
      const raw = argv[i + 1];
      if (!raw || raw.startsWith('-'))
        throw new CliArgsError('Missing value for --project: expected a project folder.');
      args.project = path.resolve(raw);
      i++;
    } else if (argv[i] === '--pty-host') {
      args.ptyHost = true;
    } else if (argv[i] === '--pty-host-socket') {
      const raw = argv[i + 1];
      if (!raw) throw new CliArgsError('Missing value for --pty-host-socket: expected a path.');
      args.ptyHost = true;
      args.ptyHostSocket = path.resolve(raw);
      i++;
    } else if (!argv[i].startsWith('-')) {
      // Commands come first (`pixel-agents init-team`); a stray word is a typo, not a no-op.
      throw new CliArgsError(
        `Unknown argument "${argv[i]}". Commands go first: pixel-agents here, pixel-agents init-team [dir]. See --help.`,
      );
    } else if (argv[i] === '--help') {
      console.log(`${PRODUCT_NAME} (built on Pixel Agents)

Usage: pixel-agents [options]

Options:
  --port, -p <number>   Port to listen on (default: OS-assigned ephemeral port)
  --host <string>       Host to bind to (default: 127.0.0.1)
  --allowed-host <name> Also accept the tokened URL at this host name, e.g. a
                        reverse proxy's (Tailscale Serve). Repeatable. Without
                        it, only localhost and a specific --host are privileged
  --rotate-token        Replace the server token. Every URL that carried the
                        old one (bookmarks, other devices) stops working
  --allow-control       Let the tokened browser act on agents: launch, resume,
                        close, skip-permissions mode, embedded terminal.
                        Off by default (watch only; hooks setup still works)
  --public-view         Let browsers WITHOUT the token watch (read-only), at
                        localhost, a specific --host or an --allowed-host name.
                        Off by default: every connection needs the token
  --open                Open the office in the default browser
  --project <dir>       An office for that project only: its sessions and their
                        sub-agents, never other folders' (Watch All Sessions is
                        off there). Run one per project, each on its own --port
  --no-terminal         Disable the embedded terminal (watch agents only; no
                        launching or attaching from the browser)
  --pty-host            Development only: run agents' terminals in a separate
                        process that outlives the server, so restarting it
                        (e.g. to update it) leaves agents running
  --pty-host-socket <path>
                        That process's socket (implies --pty-host)
  --help                Show this help message

Commands:
  here [options]        This folder's own office, opened in the browser:
                        --project . --allow-control --open (add other options)
  init-team [dir]       Add a ready team of specialist agents to a project
                        (default: the current folder): .claude/agents/*.md,
                        a team rule and agentoffice.config.json. Existing
                        files are never changed`);
      process.exit(0);
    }
  }
  return args;
}

// ── Hooks consent ─────────────────────────────────────────────
// First-run consent is asked IN THE APP, not here: the server sends a
// hooksConsentRequest to privileged (tokened) connections during the
// webviewReady handshake (clientMessageHandler.ts), and the browser renders
// the dialog — the same UX the VS Code webview shows. The CLI itself never
// prompts; a headless run just starts without hooks until consent is granted
// through the UI. The one exception that needs no dialog is the silent-grant
// migration below (our hooks already installed by a pre-consent version).

/**
 * Copy the bundled hook script into ~/.pixel-agents/hooks/, reporting failure.
 *
 * Callers run this BEFORE installing the settings.json entries and abort when
 * it returns false: an entry whose command points at a missing script makes
 * Claude Code spawn a dead `node` process for every event, which is strictly
 * worse than no hooks at all.
 */
function copyHookScriptOrReport(packageRoot: string, context = ''): boolean {
  if (copyHookScript(packageRoot)) return true;
  console.error(`${LOG} Hooks NOT installed${context}: hook script missing.`);
  return false;
}

// ── Terminal status reporting ─────────────────────────────────

/**
 * Log one clear line about terminal availability, plus a security warning when
 * a working terminal is bound to a non-loopback address.
 *
 * The reason string matters: the most likely failure (npm >=11.16 gating
 * node-pty's install scripts, so it imports but can't spawn) is invisible
 * otherwise -- the user would just see a + Agent button that does nothing.
 *
 * Opting out with --no-terminal is not a failure, so it gets a quiet
 * confirmation instead of the reinstall hint, and skips the non-loopback shell
 * warning (there is no shell surface to warn about).
 */
function reportTerminalStatus(
  ptyManager: TerminalSessions,
  host: string,
  enabledByFlag: boolean,
): void {
  if (!enabledByFlag) {
    console.log(
      `${LOG} Terminal disabled (--no-terminal): agents can be watched but not launched from the browser.`,
    );
    return;
  }

  if (!ptyManager.isAvailable()) {
    console.warn(
      `${LOG} Terminal disabled: ${ptyManager.unavailableReason()}\n` +
        `${LOG} The office still works; you just can't launch agents from the browser.\n` +
        `${LOG} To enable it, reinstall so the optional PTY module is present.`,
    );
    return;
  }

  console.log(`${LOG} Terminal enabled (via ${ptyManager.moduleId()})`);

  if (!isLoopbackHost(host)) {
    console.warn(
      `${LOG} WARNING: bound to ${host}, not loopback. The terminal is a shell:\n` +
        `${LOG} anyone who can reach this port AND has the auth token can run commands\n` +
        `${LOG} as you, and plain HTTP sends that token unencrypted. Behind a reverse\n` +
        `${LOG} proxy (e.g. Tailscale Serve), keep --host 127.0.0.1 and pass the proxy's\n` +
        `${LOG} name with --allowed-host instead.`,
    );
  }
}

// ── PTY host (development only) ───────────────────────────────

/** Connect to the PTY host, starting one (dist/pty-host.js) if none runs. */
async function connectPtyHost(distRoot: string, socketPath: string): Promise<RemotePtySessions> {
  const problem = socketPathProblem(socketPath);
  if (problem) throw new Error(problem);
  const sessions = await RemotePtySessions.connect({
    socketPath,
    startHost: () =>
      startPtyHostProcess(path.join(distRoot, PTY_HOST_SCRIPT), socketPath, ptyHostLogFile()),
  });
  const running = sessions.survivors().length;
  console.log(
    `${LOG} PTY host (pid ${sessions.hostPid}) on ${socketPath}: ${running} running terminal(s). ` +
      `Restarting this server leaves them running; stopping the host ends them.`,
  );
  return sessions;
}

/**
 * The terminals for agents this server launches. Construction is cheap -- the
 * native module is resolved (and probed) lazily on first use, so a user who
 * never opens a terminal never pays for it. With --no-terminal, a disabled
 * manager reports "unavailable" through the same plumbing (availability
 * broadcast, session route, launcher), so nothing downstream special-cases it.
 *
 * --pty-host (development only) moves them into a separate process that
 * outlives this one, so a restart leaves running agents alone. Throws when no
 * PTY host can be reached.
 */
async function openTerminalSessions(args: CliArgs, distRoot: string): Promise<TerminalSessions> {
  if (!args.terminal) return PtySessionManager.disabled(TERMINAL_DISABLED_BY_FLAG_REASON);
  if (!args.allowControl) return PtySessionManager.disabled(TERMINAL_CONTROL_OFF_REASON);
  if (args.ptyHost) {
    return connectPtyHost(distRoot, args.ptyHostSocket ?? defaultPtyHostSocket());
  }
  return new PtySessionManager();
}

// ── Main ──────────────────────────────────────────────────────

/** `init-team [dir]`: install the team kit and say what was written and what was kept. */
function runInitTeam(dir: string | undefined): never {
  if (dir?.startsWith('-')) {
    console.log('Usage: pixel-agents init-team [dir]   (dir defaults to the current folder)');
    process.exit(dir === '--help' ? 0 : 1);
  }
  const root = path.resolve(dir ?? process.cwd());
  try {
    const { written, kept } = installTeamKit(root);
    for (const f of written) console.log(`${LOG} Added ${path.relative(root, f)}`);
    for (const f of kept)
      console.log(`${LOG} Kept your ${path.relative(root, f)} (already exists)`);
    console.log(
      `${LOG} Team kit ready in ${root}. Agent teams (peer messages) are optional and experimental:` +
        ` set CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1 in that project's .claude/settings.json "env" to try them.`,
    );
    process.exit(0);
  } catch (err) {
    console.error(`${LOG} ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

async function main(): Promise<void> {
  if (process.argv[2] === 'init-team') runInitTeam(process.argv[3]);
  let args: CliArgs;
  try {
    args = parseArgs(cliArgv(process.argv.slice(2), process.cwd()));
  } catch (err) {
    console.error(`${LOG} ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
  if (args.project) {
    // Everything keyed on "the folder the office was started from" (the scanned project,
    // the host Directory, launches) follows the project.
    try {
      if (!fs.statSync(args.project).isDirectory()) throw new Error('not a folder');
      // One office per real folder: a symlink or other casing names the same project.
      args.project = fs.realpathSync.native(args.project);
      process.chdir(args.project);
      setProjectScope(args.project);
    } catch {
      console.error(`${LOG} --project ${args.project}: not a folder this user can open.`);
      process.exit(1);
    }
  }

  // dist/ contains both the CLI bundle and the assets/ + webview/ directories
  const distRoot = __dirname;
  const packageRoot = path.dirname(distRoot);
  const staticDir = path.join(distRoot, 'webview');

  // ── Load assets on startup (same pipeline as VS Code extension) ──
  // External asset directories are merged at startup too, so directories added
  // in a previous session survive a restart. buildAssetCache is the shared
  // loader used by both the standalone server and the VS Code adapter.
  console.log(`${LOG} Loading assets...`);
  const assetCache: AssetCache = await buildAssetCache(
    distRoot,
    readConfig().externalAssetDirectories,
  );
  const profileCount = getCharacterProfiles().length;
  const charCount = assetCache.characters.characters.length;
  const petCount = assetCache.pets?.pets.length ?? 0;
  const furnitureCount = assetCache.furniture?.catalog.length ?? 0;
  console.log(
    `${LOG} Assets loaded: ${profileCount} character profiles, ${charCount} external characters, ${petCount} pets, ${furnitureCount} furniture items`,
  );

  // ── Store + adapter (shared settings + standalone-scoped agents/seats) ──
  const store = new AgentStateStore();
  const adapter = new FileStateAdapter({
    namespace: 'standalone',
    ...(args.project ? { stateName: projectStateName(args.project) } : {}),
  });
  store.setAdapter(adapter);

  // characters.json is shared with the VS Code surface (and hand-editable): follow it.
  const characterProfilesWatcher = watchCharacterProfiles(
    (message) => store.broadcast(message),
    store,
  );

  // ── Create server ──
  const server = new PixelAgentsServer();

  // Terminals for agents this server launches.
  const ptyManager = await openTerminalSessions(args, distRoot).catch((err: unknown) => {
    console.error(`${LOG} --pty-host: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });

  try {
    // Create runtime first (before server.start, so we can pass it in)
    const runtime = new AgentRuntime(store, claudeProvider);
    // Cursor agents: hooks only, this office's folder (or every folder with Watch All Sessions).
    const cursorSessions = new CursorSessions(store, runtime, process.cwd());
    // Before any agent appears (reattach below) or socket connects: badges precede agentCreated.
    const officeTeams = new OfficeTeams(store, () => [hostDirectory()], claudeProvider);
    const endedAgents = new EndedAgents(store);
    const challenges = new Challenges(store, claudeProvider, (id, name) =>
      officeTeams.roleOf(id, name),
    );
    setChallengeListener(challenges);
    const debates = new Debates(store, claudeProvider);
    const schedules = new Schedules(store);

    // Agents whose terminals outlived the last server (--pty-host): back in
    // the office before any browser connects.
    const reattached = reattachTerminalAgents({
      store,
      runtime,
      ptyManager,
      provider: claudeProvider,
    });
    if (reattached.length > 0) {
      console.log(`${LOG} Reattached ${reattached.length} running agent(s)`);
    }

    // Wire hook events: HTTP POST -> runtime -> hookEventHandler -> agents
    server.onHookEvent((providerId, event) => {
      if (providerId === cursorProvider.id) return cursorSessions.handle(event);
      // First: a scheduled run's agent is tagged before the event creates it.
      schedules.noteHookEvent(event);
      runtime.handleHookEvent(providerId, event);
    });

    // onSetHooksEnabled side effect: install/uninstall the named provider's
    // hooks when the user toggles in the UI (or answers the consent ask).
    // Captures config from the outer scope after server.start().
    let currentConfig: { port: number; token: string } | null = null;
    const onSetHooksEnabled = async (providerId: string, enabled: boolean): Promise<void> => {
      if (!currentConfig) return;
      const provider = hookProviderById(providerId);
      if (!provider) return; // unknown id: nothing to install into
      if (enabled) {
        // An explicit toggle in the UI IS the consent to modify the
        // provider's settings file. The bundled claude-hook.js script belongs
        // to the Claude provider alone; another provider's install must
        // neither copy it nor be blocked by it.
        grantHooksConsent(provider.id);
        if (
          provider.id === claudeProvider.id &&
          !copyHookScriptOrReport(packageRoot, ' (user toggle)')
        ) {
          return;
        }
        if (
          provider.id === cursorProvider.id &&
          !copyBundledScript(packageRoot, CURSOR_HOOK_SCRIPT_NAME)
        ) {
          console.error(`${LOG} Cursor hook script missing: run npm run build.`);
          return;
        }
        try {
          await provider.installHooks(
            `http://127.0.0.1:${currentConfig.port}`,
            currentConfig.token,
          );
        } catch (err) {
          console.error(`${LOG} ${err instanceof Error ? err.message : String(err)}`);
          return;
        }
        console.log(`${LOG} Hooks installed (user toggle)`);
      } else {
        try {
          await provider.uninstallHooks();
          console.log(`${LOG} Hooks uninstalled (user toggle)`);
        } catch (err) {
          console.error(`${LOG} ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    };

    // onReloadAssets side effect: re-run the shared loaders (bundled + external
    // dirs) after an external-asset-directory change, then re-broadcast the
    // updated sprites to the requesting client. Mutates the assetCache object in
    // place so already-open sockets (which captured the same reference) and
    // future webviewReady handshakes both observe the new assets. Only
    // characters/pets/furniture can come from external dirs, so only those three
    // are reloaded and re-sent (mirrors the VS Code reload path).
    const onReloadAssets: ReloadAssetsSideEffect = async (send): Promise<void> => {
      const externalDirs = readConfig().externalAssetDirectories;
      const [characters, pets, furniture] = await Promise.all([
        loadExternalCharacters(externalDirs),
        loadAllPets(distRoot, externalDirs),
        loadAllFurniture(distRoot, externalDirs),
      ]);
      assetCache.characters = characters;
      assetCache.pets = pets;
      assetCache.furniture = furniture;
      send({ type: 'characterSpritesLoaded', characters: characters.characters });
      if (pets) {
        send({
          type: 'petSpritesLoaded',
          pets: pets.pets,
          petNames: pets.manifests.map((m) => m.name),
        });
      }
      if (furniture) {
        send({
          type: 'furnitureAssetsLoaded',
          catalog: furniture.catalog,
          sprites: Object.fromEntries(furniture.sprites),
        });
      }
      console.log(`${LOG} Assets reloaded (external directory change)`);
    };

    const config = await server.start({
      store,
      runtime,
      embedded: false,
      host: args.host,
      port: args.port,
      staticDir,
      assetCache,
      onSetHooksEnabled,
      onReloadAssets,
      ptyManager,
      officeTeams,
      endedAgents,
      debates,
      schedules,
      challenges,
      packageRoot,
      allowedHosts: args.allowedHosts,
      rotateToken: args.rotateToken,
      allowControl: args.allowControl,
      publicView: args.publicView,
      project: args.project,
    });
    currentConfig = { port: config.port, token: config.token };
    if (args.rotateToken) {
      console.log(
        `${LOG} Server token rotated: URLs carrying the old token no longer grant access. Open the new URL below on each device.`,
      );
    }

    console.log(
      args.allowControl
        ? `${LOG} Control ON (--allow-control): the tokened browser can launch, resume and close agents.`
        : `${LOG} Control OFF: the browser can watch agents but not launch, resume or close them. Restart with --allow-control to turn it on.`,
    );
    if (args.publicView) {
      console.log(
        `${LOG} Public view ON (--public-view): browsers without the token can watch (read-only).`,
      );
    }
    // Control off already said the terminal is off (the line above).
    if (args.allowControl) reportTerminalStatus(ptyManager, args.host, args.terminal);

    // An installed usage bridge runs the script from ~/.pixel-agents/hooks/:
    // bring it up to this version's copy.
    for (const provider of hookProviders) provider.usageBridge?.refreshScript(packageRoot);

    // Sync runtime refs with persisted settings BEFORE first scan tick. The
    // runtime's single hooksEnabled ref follows the Claude provider until the
    // scanners grow per-provider awareness alongside the Settings UI.
    runtime.hooksEnabled.current = getHooksEnabled(claudeProvider.id);
    runtime.projectOnly = args.project !== undefined;
    runtime.watchAllSessions.current =
      !runtime.projectOnly && adapter.getSetting('pixel-agents.watchAllSessions', false);

    // Cursor: refresh our script and entries when the owner already said yes.
    if (
      getHooksConsent(cursorProvider.id) === 'granted' &&
      getHooksEnabled(cursorProvider.id) &&
      copyBundledScript(packageRoot, CURSOR_HOOK_SCRIPT_NAME)
    ) {
      try {
        await cursorProvider.installHooks('', '');
        console.log(`${LOG} Cursor hooks installed`);
      } catch (err) {
        console.error(`${LOG} ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // Install hooks on startup if the persisted setting says so — gated on the
    // one-time consent to modify ~/.claude/settings.json.
    if (runtime.hooksEnabled.current) {
      let consent = getHooksConsent(claudeProvider.id) === 'granted';
      if (!consent && (await claudeProvider.areHooksInstalled())) {
        // Our hooks are already installed and already firing — a pre-consent
        // version put them there. Grant and continue with NO prompt: the
        // install below is the 14 -> 12 migration, and it only ever REDUCES
        // scope (it drops UserPromptSubmit and TaskCreated, the two events that
        // forwarded prompt text and were consumed by nothing). Asking would buy
        // this user no protection they do not already have, so they are not
        // asked. A fresh install still is, in full — in the browser UI, when a
        // tokened client connects (clientMessageHandler's webviewReady).
        grantHooksConsent(claudeProvider.id);
        consent = true;
      }
      if (!consent) {
        console.log(
          args.allowControl
            ? `${LOG} Hooks not installed: modifying ~/.claude/settings.json needs one-time approval — open the URL below to review and approve it.`
            : `${LOG} Hooks not installed: approving them writes ~/.claude/settings.json, so it needs control. Run pixel-agents here (or add --allow-control) once to approve.`,
        );
      } else if (copyHookScriptOrReport(packageRoot)) {
        try {
          // An install from before answer cards gains hooks that may wait: say so once.
          const upgradesToReplies = hooksLackReplies();
          await claudeProvider.installHooks(`http://127.0.0.1:${config.port}`, config.token);
          console.log(`${LOG} Hooks installed`);
          if (upgradesToReplies) console.log(`${LOG} Hooks updated. ${CONSENT_FACT_REPLIES}`);
        } catch (err) {
          console.error(`${LOG} ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    } else {
      // Without this line, a persisted hooks-off makes startup skip the entire
      // consent/install flow with zero output — indistinguishable from a bug.
      console.log(
        `${LOG} Hooks disabled — enable "Instant Detection (Hooks)" in the UI settings to install them.`,
      );
    }

    // Start scanning for external sessions (Claude running in user's terminal)
    const cwd = process.cwd();
    const dirs = claudeProvider.getSessionDirs?.(cwd);
    if (dirs && dirs[0]) {
      const projectDir = dirs[0];
      console.log(`${LOG} Scanning project dir: ${projectDir}`);
      runtime.startProjectScan(projectDir);
      runtime.startExternalScanning(projectDir);
      runtime.startStaleCheck();
    }

    // The URL the operator opens has to be REACHABLE (a wildcard bind address
    // is a bind target, not an address you can browse to — `--host 0.0.0.0`
    // used to print a dead `http://0.0.0.0:PORT`) and has to carry the token,
    // which is what makes the session it loads privileged enough to approve a
    // hook install (see standaloneTokenValid in httpServer.ts). Under `--host
    // 0.0.0.0` the office stays readable from the LAN at this machine's own
    // address; only the consent-bearing toggle needs the token.
    const displayHost =
      args.host === '0.0.0.0' || args.host === '::' || args.host === '' ? '127.0.0.1' : args.host;
    console.log(
      `\n  ${PRODUCT_NAME} server running at http://${displayHost}:${config.port}/?token=${config.token}\n`,
    );
    if (args.open) openInBrowser(`http://${displayHost}:${config.port}/?token=${config.token}`);

    // ── Graceful shutdown ──
    let shuttingDown = false;
    async function shutdown(): Promise<void> {
      if (shuttingDown) return;
      shuttingDown = true;
      console.log('\nShutting down...');
      // In process: kill child terminals and wait for them (each exit closes
      // its agent): exiting now would cancel the SIGKILL escalation and leave
      // a child that ignores SIGHUP orphaned on a dead server. With the PTY
      // host: just disconnect; the agents keep running.
      await ptyManager.shutdown();
      characterProfilesWatcher.dispose();
      officeTeams.dispose();
      cursorSessions.dispose();
      endedAgents.dispose();
      setChallengeListener(null);
      challenges.dispose();
      debates.dispose();
      schedules.dispose();
      // With the PTY host, stop, not dispose: the saved list keeps whoever is
      // still running, for the next server to reattach. In process, dispose:
      // every terminal is gone, and the next server starts with no agents.
      if (args.ptyHost) runtime.stop();
      else runtime.dispose();
      server.stop();
      process.exit(0);
    }

    process.on('SIGINT', () => void shutdown());
    process.on('SIGTERM', () => void shutdown());
  } catch (err) {
    console.error('Failed to start server:', err);
    process.exit(1);
  }
}

// Only auto-run when this file is executed directly (`node dist/cli.js`), not
// when it's imported for its exports (e.g. `parseArgs` in tests) -- importing
// it unconditionally used to start a real server and install real Claude
// hooks as a side effect of module load.
if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

/** `standalone-<folder>-<hash>`: one saved-agents file per project office. */
export function projectStateName(project: string): string {
  const slug =
    path
      .basename(project)
      .replace(/[^A-Za-z0-9_-]/g, '_')
      .slice(0, 40) || 'root';
  const hash = crypto.createHash('sha256').update(project).digest('hex').slice(0, 8);
  return `standalone-${slug}-${hash}`;
}

/** `pixel-agents here [options]`: this folder's own office, with control on, opened in the
 *  browser. Every other argument list passes through unchanged. */
export function cliArgv(argv: string[], cwd: string): string[] {
  if (argv[0] !== 'here') return argv;
  return ['--project', cwd, '--allow-control', '--open', ...argv.slice(1)];
}

/** Best effort: the URL still printed above if no browser opens. */
function openInBrowser(url: string): void {
  const [cmd, cmdArgs] =
    process.platform === 'darwin'
      ? ['open', [url]]
      : process.platform === 'win32'
        ? ['cmd', ['/c', 'start', '', url]]
        : ['xdg-open', [url]];
  try {
    const child = spawn(cmd, cmdArgs, { stdio: 'ignore', detached: true });
    child.on('error', () => console.log(`${LOG} Could not open a browser: open the URL above.`));
    child.unref();
  } catch {
    console.log(`${LOG} Could not open a browser: open the URL above.`);
  }
}
