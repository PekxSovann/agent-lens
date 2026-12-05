// agentoffice.config.json: the owner's teams of specialists and agent roles, per Directory.
// Pure: parsing, role guessing and team resolution. The server reads and writes the file.

import type { AgentRole, OfficeTeam, TeamConfig } from './messages.js';
import { isHexColor } from './teamColors.js';

export const TEAM_CONFIG_FILE = 'agentoffice.config.json';

export const AGENT_ROLES: readonly AgentRole[] = [
  'lead',
  'clarifier',
  'explorer',
  'builder',
  'tester',
  'reviewer',
  'security',
];

/** Longest team name kept: it is drawn on a badge above a 16 px character. */
export const MAX_TEAM_NAME_LENGTH = 40;

export const emptyTeamConfig = (): TeamConfig => ({ version: 1, teams: [], roles: {} });

const isRole = (v: unknown): v is AgentRole =>
  typeof v === 'string' && (AGENT_ROLES as readonly string[]).includes(v);

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Trimmed non-empty strings of an array, or null when it isn't an array of strings. */
function stringList(v: unknown): string[] | null {
  if (v === undefined) return [];
  if (!Array.isArray(v) || !v.every((s) => typeof s === 'string')) return null;
  return [...new Set(v.map((s) => s.trim()).filter(Boolean))];
}

/**
 * Validate a parsed agentoffice.config.json. Never throws: a bad entry is skipped and reported
 * in `problems` (shown in the Teams panel), the rest is kept. Unknown fields are ignored.
 */
export function parseTeamConfig(raw: unknown): { config: TeamConfig; problems: string[] } {
  const problems: string[] = [];
  const config = emptyTeamConfig();
  if (!isObject(raw)) return { config, problems: ['The file is not a JSON object.'] };
  if (raw.version !== 1) {
    return {
      config,
      problems: [`Unsupported version ${JSON.stringify(raw.version)} (expected 1).`],
    };
  }

  if (raw.teams !== undefined && !Array.isArray(raw.teams)) problems.push('"teams" is not a list.');
  const teams = Array.isArray(raw.teams) ? raw.teams : [];
  teams.forEach((t: unknown, i) => {
    const where = `Team ${i + 1}`;
    if (!isObject(t)) return void problems.push(`${where} is not an object.`);
    const id = typeof t.id === 'string' ? t.id.trim() : '';
    const name = typeof t.name === 'string' ? t.name.trim() : '';
    const color = typeof t.color === 'string' ? t.color.trim().toLowerCase() : '';
    const members = stringList(t.members);
    const areas = stringList(t.areas);
    const bad = [
      !id && 'no id',
      id && config.teams.some((o) => o.id === id) && `duplicate id "${id}"`,
      !name && 'no name',
      name.length > MAX_TEAM_NAME_LENGTH && `name longer than ${MAX_TEAM_NAME_LENGTH}`,
      !isHexColor(color) && 'colour is not #rrggbb',
      !members && '"members" is not a list of names',
      !areas && '"areas" is not a list of Area labels',
    ].filter(Boolean);
    if (bad.length > 0 || !members || !areas) {
      return void problems.push(`${where}${name ? ` (${name})` : ''} skipped: ${bad.join(', ')}.`);
    }
    config.teams.push({ id, name, color, members, areas });
  });

  if (raw.roles !== undefined && !isObject(raw.roles)) problems.push('"roles" is not an object.');
  for (const [key, role] of Object.entries(isObject(raw.roles) ? raw.roles : {})) {
    if (!key.trim()) problems.push('A role has an empty agent name.');
    else if (!isRole(role))
      problems.push(
        `Role of "${key}" skipped: ${JSON.stringify(role)} is not one of ${AGENT_ROLES.join(', ')}.`,
      );
    else config.roles[key.trim()] = role;
  }

  if (raw.leadTeam !== undefined) {
    if (typeof raw.leadTeam === 'string' && config.teams.some((t) => t.id === raw.leadTeam))
      config.leadTeam = raw.leadTeam;
    else problems.push(`"leadTeam" ${JSON.stringify(raw.leadTeam)} is not a team id.`);
  }
  return { config, problems };
}

/** A role from an agent's name, for agents the config doesn't list. */
export function guessRole(name: string): AgentRole {
  const n = name.toLowerCase();
  if (n.includes('explor')) return 'explorer';
  if (/review|critic|audit/.test(n)) return 'reviewer';
  if (/test|qa/.test(n)) return 'tester';
  if (n.includes('secur')) return 'security';
  if (/clarif|think|plan/.test(n)) return 'clarifier';
  return 'builder';
}

const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** The role the config gives `name`, else the guess. */
export function roleFor(config: TeamConfig, name: string): AgentRole {
  const key = Object.keys(config.roles).find((k) => sameName(k, name));
  return key ? config.roles[key] : guessRole(name);
}

/**
 * An agent's role and team. The session's main agent is always lead, in `leadTeam` if set;
 * any other agent (sub-agent type or teammate name) is in the team listing it as a member.
 */
export function resolveTeamRole(
  config: TeamConfig,
  who: { isMain: boolean; name?: string },
): { role: AgentRole; team?: OfficeTeam } {
  if (who.isMain) {
    return { role: 'lead', team: config.teams.find((t) => t.id === config.leadTeam) };
  }
  if (!who.name) return { role: 'builder' };
  const name = who.name;
  return {
    role: roleFor(config, name),
    team: config.teams.find((t) => t.members.some((m) => sameName(m, name))),
  };
}

/** Member names declared in `.claude/agents/*.md`: the frontmatter `name:` of a file's text. */
export function agentNameFromMarkdown(text: string): string | undefined {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  const line = fm?.[1].split(/\r?\n/).find((l) => /^name\s*:/.test(l));
  const name = line
    ?.replace(/^name\s*:/, '')
    .trim()
    .replace(/^(['"])(.*)\1$/, '$2')
    .trim();
  return name || undefined;
}
