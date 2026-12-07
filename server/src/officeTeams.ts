/**
 * Office teams: each Directory's agentoffice.config.json (teams of specialists, roles),
 * resolved into an `agentBadge` per agent and sub-agent, plus the Teams panel's
 * read (`teamSetup`) and save.
 *
 * The file is read when an agent of its Directory appears (or the panel asks) and
 * followed with the shared jsonFileWatcher; a change re-sends every badge. Badges go
 * out through store.broadcast, so they get its redaction pass. The agentAdded listener
 * is registered at boot, before any socket's, so an agent's badge reaches every office
 * before its agentCreated (the seat picker reads the team's Areas).
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import type {
  AgentBadge,
  AgentRole,
  Directory,
  TeamConfig,
  TeamSetup,
} from '../../core/src/messages.js';
import type { HookProvider } from '../../core/src/provider.js';
import {
  agentNameFromMarkdown,
  emptyTeamConfig,
  parseTeamConfig,
  resolveTeamRole,
  TEAM_CONFIG_FILE,
} from '../../core/src/teamConfig.js';
import type { AgentStateStore } from './agentStateStore.js';
import { type HostDirectoryEntry, listDirectories, normalizeDirectoryPath } from './directories.js';
import { type JsonFileWatcher, watchJsonFile, writeJsonAtomic } from './jsonFileWatcher.js';
import { pathsMatch } from './pathKey.js';
import type { AgentState } from './types.js';

interface LoadedConfig {
  config: TeamConfig;
  problems: string[];
  watcher: JsonFileWatcher;
}

interface SubagentSeen {
  id: number;
  parentToolId: string;
  agentType: string;
}

/** Biggest config or agent .md file read; a repo could commit anything at these paths. */
const MAX_FILE_BYTES = 64 * 1024;
/** Most `.claude/agents/*.md` files read per folder. */
const MAX_AGENT_FILES = 200;

/**
 * The text of a small regular file: missing gives `{}`, anything else (a symlink, a
 * device, a FIFO, a folder, over 64 KB) gives a problem and is never read. Opened with
 * O_NOFOLLOW + O_NONBLOCK and checked on the open descriptor, so a swap after the check
 * can't sneak a link or a device in.
 */
export function readSmallFile(file: string): { text?: string; problem?: string } {
  const name = path.basename(file);
  try {
    if (fs.lstatSync(file).isSymbolicLink()) return { problem: `${name} is a link: not followed.` };
  } catch {
    return {}; // missing
  }
  const { O_RDONLY, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = fs.constants;
  let fd: number;
  try {
    fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  } catch {
    return { problem: `${name} could not be opened.` };
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { problem: `${name} is not a regular file.` };
    if (st.size > MAX_FILE_BYTES) return { problem: `${name} is larger than 64 KB: not read.` };
    const buf = Buffer.alloc(st.size);
    const n = fs.readSync(fd, buf, 0, st.size, 0);
    return { text: buf.toString('utf-8', 0, n) };
  } catch {
    return { problem: `${name} could not be read.` };
  } finally {
    fs.closeSync(fd);
  }
}

function readTeamConfigFile(file: string): { config: TeamConfig; problems: string[] } {
  const { text, problem } = readSmallFile(file);
  if (problem) return { config: emptyTeamConfig(), problems: [problem] };
  if (text === undefined) return { config: emptyTeamConfig(), problems: [] }; // no file: no teams
  try {
    return parseTeamConfig(JSON.parse(text));
  } catch {
    return { config: emptyTeamConfig(), problems: [`${TEAM_CONFIG_FILE} is not valid JSON.`] };
  }
}

/** `name:` of the `*.md` files in an agents folder (missing folder: none). */
function agentNamesIn(dir: string): string[] {
  let files: string[];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith('.md'));
  } catch {
    return [];
  }
  return files.slice(0, MAX_AGENT_FILES).flatMap((f) => {
    const { text } = readSmallFile(path.join(dir, f));
    const name = text === undefined ? undefined : agentNameFromMarkdown(text);
    return name ? [name] : [];
  });
}

/** Why `<dir>/agentoffice.config.json` must not be written, or null when it may. */
function refuseWrite(dirPath: string): string | null {
  const has = (entry: string) => {
    try {
      fs.lstatSync(path.join(dirPath, entry));
      return true;
    } catch {
      return false;
    }
  };
  if (!has('.git') && !has('.claude'))
    return 'This Directory is not a project (no .git or .claude in it): nothing was written.';
  try {
    if (!fs.lstatSync(path.join(dirPath, TEAM_CONFIG_FILE)).isFile())
      return `${TEAM_CONFIG_FILE} there is a link or not a file: nothing was written.`;
  } catch {
    // missing: a new file
  }
  return null;
}

export class OfficeTeams {
  private readonly loaded = new Map<string, LoadedConfig>(); // by Directory path
  private readonly seen = new Map<string, Set<string>>(); // live member names, by Directory path
  private readonly subagents = new Map<string, SubagentSeen>(); // by `${id}:${parentToolId}`

  constructor(
    private readonly store: AgentStateStore,
    private readonly hostDirectories: () => HostDirectoryEntry[],
    private readonly provider: Pick<HookProvider, 'getSessionDirs'>,
  ) {
    store.on('agentAdded', this.onAgentAdded);
    store.on('agentRemoved', this.onAgentRemoved);
    store.on('broadcast', this.onBroadcast);
  }

  dispose(): void {
    this.store.off('agentAdded', this.onAgentAdded);
    this.store.off('agentRemoved', this.onAgentRemoved);
    this.store.off('broadcast', this.onBroadcast);
    for (const entry of this.loaded.values()) entry.watcher.dispose();
    this.loaded.clear();
  }

  /** Every current badge: agents first, then sub-agents (sent on connect, before existingAgents). */
  badges(): AgentBadge[] {
    const out: AgentBadge[] = [];
    for (const [id, agent] of this.store) out.push(this.agentBadge(id, agent));
    for (const sub of this.subagents.values()) {
      const agent = this.store.get(sub.id);
      if (agent) out.push(this.subagentBadge(agent, sub));
    }
    return out;
  }

  /** The Teams panel's data for one of `directories` (the ones the office lists;
   *  default: the first). */
  setup(directories: Directory[], directoryPath?: string): TeamSetup {
    const dir =
      directoryPath === undefined
        ? directories[0]
        : this.knownDirectory(directoryPath, directories);
    if (!dir) {
      return {
        type: 'teamSetup',
        directories,
        config: emptyTeamConfig(),
        problems: [],
        candidates: [],
        ...(directoryPath === undefined ? {} : { error: 'Not a known Directory.' }),
      };
    }
    const { config, problems } = this.load(dir.path);
    return {
      type: 'teamSetup',
      directories,
      directoryPath: dir.path,
      config,
      problems,
      candidates: this.candidates(dir.path, config),
    };
  }

  /**
   * Write `<Directory>/agentoffice.config.json`. The guarantee: the path is one of the
   * Directories the office lists (its stored path, never the client's string), the folder
   * holds a `.git` or `.claude` (a Directory alone can be any folder the owner typed), the
   * target isn't a link, and the config validates with no problems.
   */
  save(directories: Directory[], directoryPath: string, raw: unknown): TeamSetup {
    const dir = this.knownDirectory(directoryPath, directories);
    if (!dir) {
      return { ...this.setup(directories), error: 'Not a known Directory: nothing was written.' };
    }
    const refusal = refuseWrite(dir.path);
    if (refusal) return { ...this.setup(directories, dir.path), error: refusal };
    const { config, problems } = parseTeamConfig(raw);
    if (problems.length > 0) {
      return { ...this.setup(directories, dir.path), error: problems.join(' ') };
    }
    const entry = this.load(dir.path);
    try {
      writeJsonAtomic(path.join(dir.path, TEAM_CONFIG_FILE), config);
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      return {
        ...this.setup(directories, dir.path),
        error: `Could not write ${TEAM_CONFIG_FILE}: ${why}`,
      };
    }
    entry.config = config;
    entry.problems = [];
    this.rebroadcast();
    return { ...this.setup(directories, dir.path), saved: true };
  }

  /** Every Directory (the host's too, shown or not: its agents keep their teams). Stops
   *  following the config of a Directory that was removed. */
  private directories(): Directory[] {
    const directories = listDirectories(this.hostDirectories());
    for (const [dirPath, entry] of this.loaded) {
      if (directories.some((d) => d.path === dirPath)) continue;
      entry.watcher.dispose();
      this.loaded.delete(dirPath);
    }
    return directories;
  }

  private knownDirectory(dirPath: string, directories: Directory[]): Directory | undefined {
    const key = normalizeDirectoryPath(dirPath);
    return directories.find((d) => normalizeDirectoryPath(d.path) === key);
  }

  /** The Directory an agent runs in: the one its transcript folder (or hooks-only cwd)
   *  belongs to. By path only: two Directories may share a name. */
  private directoryOf(agent: AgentState): Directory | undefined {
    return this.directories().find(
      (d) =>
        pathsMatch(d.path, agent.projectDir) ||
        (this.provider.getSessionDirs?.(d.path) ?? []).some((s) => pathsMatch(s, agent.projectDir)),
    );
  }

  private load(dirPath: string): LoadedConfig {
    const existing = this.loaded.get(dirPath);
    if (existing) return existing;
    const file = path.join(dirPath, TEAM_CONFIG_FILE);
    const entry: LoadedConfig = {
      ...readTeamConfigFile(file),
      // shortcut: a deleted file keeps its last teams until restart (the watcher reports only changes to an existing file).
      watcher: watchJsonFile(
        file,
        TEAM_CONFIG_FILE,
        () => {
          Object.assign(entry, readTeamConfigFile(file));
          this.rebroadcast();
        },
        undefined,
        () => null, // read with readSmallFile above, never by the watcher
      ),
    };
    this.loaded.set(dirPath, entry);
    return entry;
  }

  private configOf(agent: AgentState, liveName?: string): TeamConfig {
    const dir = this.directoryOf(agent);
    if (!dir) return emptyTeamConfig();
    if (liveName) {
      const names = this.seen.get(dir.path) ?? new Set();
      names.add(liveName);
      this.seen.set(dir.path, names);
    }
    return this.load(dir.path).config;
  }

  private candidates(dirPath: string, config: TeamConfig): string[] {
    const names = new Set([
      ...agentNamesIn(path.join(dirPath, '.claude', 'agents')),
      ...agentNamesIn(path.join(os.homedir(), '.claude', 'agents')),
      ...(this.seen.get(dirPath) ?? []),
      ...config.teams.flatMap((t) => t.members),
      ...Object.keys(config.roles),
    ]);
    return [...names].sort((a, b) => a.localeCompare(b));
  }

  private agentBadge(id: number, agent: AgentState): AgentBadge {
    // A teammate has a name (or a lead); the session's own agent has neither.
    const isMain = !agent.agentName && agent.leadAgentId === undefined;
    const config = this.configOf(agent, agent.agentName);
    return {
      type: 'agentBadge',
      id,
      ...resolveTeamRole(config, { isMain, name: agent.agentName }),
    };
  }

  private subagentBadge(agent: AgentState, sub: SubagentSeen): AgentBadge {
    const config = this.configOf(agent, sub.agentType);
    return {
      type: 'agentBadge',
      id: sub.id,
      parentToolId: sub.parentToolId,
      ...resolveTeamRole(config, { isMain: false, name: sub.agentType }),
      // Free text from the hook: capped so a long name can't stretch the badges.
      ...(sub.agentType ? { agentType: sub.agentType.slice(0, 32) } : {}),
    };
  }

  /** The role `name` (a sub-agent type or teammate name) has in agent `agentId`'s Directory. */
  roleOf(agentId: number, name: string): AgentRole | undefined {
    const agent = this.store.get(agentId);
    return agent && resolveTeamRole(this.configOf(agent), { isMain: false, name }).role;
  }

  private rebroadcast(): void {
    for (const badge of this.badges()) this.store.broadcast({ ...badge });
  }

  // Listeners never throw into the store's emit: a bad config must not stop an agent appearing.
  private readonly onAgentAdded = (id: number, agent: AgentState): void => {
    try {
      this.store.broadcast({ ...this.agentBadge(id, agent) });
    } catch (err) {
      console.error('[Pixel Agents] Office teams: badge failed:', err);
    }
  };

  private readonly onAgentRemoved = (id: number): void => {
    for (const [key, sub] of this.subagents) if (sub.id === id) this.subagents.delete(key);
  };

  private readonly onBroadcast = (message: Record<string, unknown>): void => {
    try {
      const id = message.id;
      if (typeof id !== 'number') return;
      const agent = this.store.get(id);
      if (message.type === 'subagentToolStart' && typeof message.agentType === 'string') {
        const parentToolId = String(message.parentToolId);
        const sub = { id, parentToolId, agentType: message.agentType };
        this.subagents.set(`${id}:${parentToolId}`, sub);
        if (agent) this.store.broadcast({ ...this.subagentBadge(agent, sub) });
      } else if (message.type === 'subagentClear') {
        this.subagents.delete(`${id}:${String(message.parentToolId)}`);
      } else if (message.type === 'agentTeamInfo' && agent) {
        // Team info arrives after creation for some teammates: their name decides the badge.
        this.store.broadcast({ ...this.agentBadge(id, agent) });
      }
    } catch (err) {
      console.error('[Pixel Agents] Office teams: badge failed:', err);
    }
  };
}
