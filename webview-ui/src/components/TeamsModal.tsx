import { useEffect, useMemo, useState } from 'react';

import type { AgentRole, OfficeTeam, TeamConfig, TeamSetup } from '../../../core/src/messages.js';
import { checkTeamColors, SUGGESTED_TEAM_COLORS } from '../../../core/src/teamColors.js';
import { AGENT_ROLES, guessRole, roleFor } from '../../../core/src/teamConfig.js';
import { TEAM_COLOR_BACKGROUNDS } from '../constants.js';
import { transport } from '../transport/index.js';
import { Button } from './ui/Button.js';
import { Checkbox } from './ui/Checkbox.js';
import { Modal } from './ui/Modal.js';
import { PixelIcon } from './ui/PixelIcon.js';

interface TeamsModalProps {
  isOpen: boolean;
  onClose: () => void;
  /** The layout's Area labels: a team's room is one or more of them. */
  areas: string[];
}

const FIELD =
  'text-xs py-2 px-4 bg-bg-dark border-2 border-border rounded-none text-text focus-visible:outline-2 focus-visible:outline-accent-bright';

function newTeam(teams: OfficeTeam[]): OfficeTeam {
  let n = teams.length + 1;
  while (teams.some((t) => t.id === `team-${n}`)) n++;
  const color =
    SUGGESTED_TEAM_COLORS.find((c) => !teams.some((t) => t.color === c.toLowerCase())) ??
    SUGGESTED_TEAM_COLORS[0];
  return { id: `team-${n}`, name: '', color: color.toLowerCase(), members: [], areas: [] };
}

const toggle = (list: string[], item: string) =>
  list.includes(item) ? list.filter((x) => x !== item) : [...list, item];

/**
 * The Teams panel: the owner groups agents of one Directory into teams of specialists
 * (name, colour, members, room) and sets their roles; saving writes the Directory's
 * agentoffice.config.json on the server. Privileged offices only (App gates it).
 */
export function TeamsModal({ isOpen, onClose, areas }: TeamsModalProps) {
  const [setup, setSetup] = useState<TeamSetup | null>(null);
  const [draft, setDraft] = useState<TeamConfig | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  // Edits not saved yet: switching Directory asks before dropping them.
  const [dirty, setDirty] = useState(false);
  const edit: typeof setDraft = (next) => {
    setDirty(true);
    setStatus(null);
    setDraft(next);
  };

  useEffect(() => {
    if (!isOpen) return;
    const off = transport.onMessage((msg) => {
      if (msg.type !== 'teamSetup') return;
      setSetup(msg);
      if (msg.error) {
        setStatus(msg.error);
        return; // keep the owner's edits after a refused save
      }
      setDraft(msg.config);
      setDirty(false);
      setStatus(msg.saved ? 'Saved.' : null);
    });
    transport.send({ type: 'requestTeamSetup' });
    return off;
  }, [isOpen]);

  const teams = useMemo(() => draft?.teams ?? [], [draft]);
  const { warnings, suggestions } = useMemo(
    () =>
      checkTeamColors(
        teams.map((t, i) => ({ ...t, name: t.name || `Team ${i + 1}` })),
        [...TEAM_COLOR_BACKGROUNDS],
      ),
    [teams],
  );
  const names = useMemo(
    () =>
      [...new Set([...(setup?.candidates ?? []), ...teams.flatMap((t) => t.members)])].sort(
        (a, b) => a.localeCompare(b),
      ),
    [setup, teams],
  );

  const setTeam = (id: string, patch: Partial<OfficeTeam>) =>
    edit((d) => d && { ...d, teams: d.teams.map((t) => (t.id === id ? { ...t, ...patch } : t)) });

  const setRole = (name: string, role: AgentRole) =>
    edit((d) => {
      if (!d) return d;
      // Keys match case-insensitively, as the server reads them.
      const roles = Object.fromEntries(
        Object.entries(d.roles).filter(([k]) => k.toLowerCase() !== name.toLowerCase()),
      );
      // Only what differs from the guess is written: the guess stays live for the rest.
      if (role !== guessRole(name)) roles[name] = role;
      return { ...d, roles };
    });

  const save = () => {
    if (!draft || !setup?.directoryPath) return;
    setStatus('Saving…');
    transport.send({ type: 'saveTeamConfig', directoryPath: setup.directoryPath, config: draft });
  };

  return (
    <Modal isOpen={isOpen} onClose={onClose} title="Teams" className="w-[min(640px,100%)]">
      {!setup || !draft ? (
        <p className="px-10 py-4 text-sm">Loading…</p>
      ) : (
        <div className="flex flex-col gap-10 px-10 pb-8 text-sm">
          <label className="flex flex-col gap-2">
            Directory
            <select
              className={FIELD}
              value={setup.directoryPath ?? ''}
              onChange={(e) => {
                if (dirty && !window.confirm('Discard the unsaved changes to these teams?')) return;
                transport.send({ type: 'requestTeamSetup', directoryPath: e.target.value });
              }}
            >
              {setup.directories.map((d) => (
                <option key={d.path} value={d.path}>
                  {d.name} ({d.path})
                </option>
              ))}
            </select>
          </label>
          {setup.directories.length === 0 && (
            <p className="m-0">No Directory yet: add one from the launch drawer first.</p>
          )}

          {setup.problems.length > 0 && (
            <div role="alert" className="text-xs text-status-permission">
              <p className="m-0 flex items-center gap-4">
                <PixelIcon name="warning" /> The file on disk has entries that were skipped:
              </p>
              <ul className="m-0 pl-16">
                {setup.problems.map((p) => (
                  <li key={p}>{p}</li>
                ))}
              </ul>
            </div>
          )}

          {areas.length === 0 && (
            <p className="m-0 text-xs text-text-muted">
              No Areas in this office yet. To give a team its own room, open the Layout editor,
              choose the Areas tool, paint the room's tiles and name the Area; it shows up here.
            </p>
          )}

          {teams.map((team, i) => {
            const teamWarnings = warnings.filter((w) => w.teamId === team.id);
            const suggestion = suggestions[team.id];
            return (
              <fieldset key={team.id} className="border-2 border-border p-8 flex flex-col gap-6">
                <legend className="px-4">Team {i + 1}</legend>
                <div className="flex flex-wrap items-end gap-8">
                  <label className="flex flex-col gap-2 flex-1 min-w-[160px]">
                    Name
                    <input
                      className={FIELD}
                      value={team.name}
                      maxLength={40}
                      placeholder="Backend"
                      onChange={(e) => setTeam(team.id, { name: e.target.value })}
                    />
                  </label>
                  <label className="flex flex-col gap-2">
                    Colour
                    <span className="flex items-center gap-4">
                      <input
                        type="color"
                        className="w-32 h-24 p-0 border-2 border-border focus-visible:outline-2 focus-visible:outline-accent-bright"
                        value={team.color}
                        onChange={(e) => setTeam(team.id, { color: e.target.value })}
                      />
                      <span className="text-xs">{team.color}</span>
                    </span>
                  </label>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() =>
                      edit(
                        (d) =>
                          d && {
                            ...d,
                            teams: d.teams.filter((t) => t.id !== team.id),
                            leadTeam: d.leadTeam === team.id ? undefined : d.leadTeam,
                          },
                      )
                    }
                  >
                    Remove team
                  </Button>
                </div>
                {teamWarnings.map((w) => (
                  <p
                    key={w.message}
                    className="m-0 flex items-center gap-4 text-xs text-status-permission"
                  >
                    <PixelIcon name="warning" /> {w.message}
                  </p>
                ))}
                {suggestion && (
                  <Button
                    variant="default"
                    size="sm"
                    className="self-start"
                    onClick={() => setTeam(team.id, { color: suggestion.toLowerCase() })}
                  >
                    <span className="inline-flex items-center gap-4">
                      <span
                        aria-hidden
                        className="inline-block w-12 h-12 border-2 border-border"
                        style={{ background: suggestion }}
                      />
                      Use suggested colour {suggestion}
                    </span>
                  </Button>
                )}
                <div
                  role="group"
                  aria-label={`Members of team ${i + 1}`}
                  className="flex flex-col gap-2"
                >
                  <span>Members</span>
                  {names.length === 0 && (
                    <span className="text-xs text-text-muted">
                      No agents found in .claude/agents/ yet, and none seen live.
                    </span>
                  )}
                  <div className="flex flex-wrap gap-x-12 gap-y-4">
                    {names.map((name) => (
                      <Checkbox
                        key={name}
                        variant="inline"
                        label={name}
                        checked={team.members.includes(name)}
                        onChange={() => setTeam(team.id, { members: toggle(team.members, name) })}
                      />
                    ))}
                  </div>
                </div>
                {areas.length > 0 && (
                  <div
                    role="group"
                    aria-label={`Room of team ${i + 1}`}
                    className="flex flex-col gap-2"
                  >
                    <span>Room (Areas)</span>
                    <div className="flex flex-wrap gap-x-12 gap-y-4">
                      {areas.map((label) => (
                        <Checkbox
                          key={label}
                          variant="inline"
                          label={label}
                          checked={team.areas.includes(label)}
                          onChange={() => setTeam(team.id, { areas: toggle(team.areas, label) })}
                        />
                      ))}
                    </div>
                  </div>
                )}
              </fieldset>
            );
          })}

          <Button
            variant="default"
            size="sm"
            className="self-start"
            onClick={() => edit((d) => d && { ...d, teams: [...d.teams, newTeam(d.teams)] })}
          >
            Add team
          </Button>

          {teams.length > 0 && (
            <label className="flex flex-col gap-2">
              The main agent (lead) belongs to
              <select
                className={FIELD}
                value={draft.leadTeam ?? ''}
                onChange={(e) => edit((d) => d && { ...d, leadTeam: e.target.value || undefined })}
              >
                <option value="">No team</option>
                {teams.map((t, i) => (
                  <option key={t.id} value={t.id}>
                    {t.name || `Team ${i + 1}`}
                  </option>
                ))}
              </select>
            </label>
          )}

          {names.length > 0 && (
            <div role="group" aria-label="Roles" className="flex flex-col gap-4">
              <span>Roles (prefilled with a guess from the name)</span>
              {names.map((name) => (
                <label key={name} className="flex items-center justify-between gap-8">
                  <span className="text-xs">{name}</span>
                  <select
                    className={FIELD}
                    value={roleFor(draft, name)}
                    onChange={(e) => setRole(name, e.target.value as AgentRole)}
                  >
                    {AGENT_ROLES.map((r) => (
                      <option key={r} value={r}>
                        {r}
                      </option>
                    ))}
                  </select>
                </label>
              ))}
            </div>
          )}

          <div className="flex items-center justify-end gap-8 pt-4">
            {/* Always mounted so screen readers hear each change of its text. */}
            <span role="status" className="text-xs mr-auto">
              {status ?? (dirty ? 'Unsaved changes.' : '')}
            </span>
            <Button variant="ghost" onClick={onClose}>
              Close
            </Button>
            <Button variant="accent" onClick={save} disabled={!setup.directoryPath}>
              Save to agentoffice.config.json
            </Button>
          </div>
        </div>
      )}
    </Modal>
  );
}
