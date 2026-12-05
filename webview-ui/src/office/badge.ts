import type { AgentBadge, AgentRole } from '../../../core/src/messages.js';
import { contrast } from '../../../core/src/teamColors.js';
import {
  BADGE_NO_TEAM_FILL,
  BADGE_OUTLINE_COLOR,
  BADGE_TEXT_DARK,
  BADGE_TEXT_LIGHT,
} from '../constants.js';

/** officeState.badges key: an agent by id, a sub-agent by its parent and spawning tool. */
export const badgeKey = (id: number, parentToolId?: string): string =>
  parentToolId === undefined ? String(id) : `${id}:${parentToolId}`;

export const ROLE_BADGE_TEXT: Record<AgentRole, string> = {
  lead: 'LEAD',
  clarifier: 'CLARIFY',
  explorer: 'EXPLORE',
  builder: 'BUILD',
  tester: 'TEST',
  reviewer: 'REVIEW',
  security: 'SECURITY',
};

/** How a badge is drawn: role text + team name (never the colour alone), team colour
 *  fill, dark outline, and black or white text, whichever reads better on the fill. */
export function badgeLook(badge: AgentBadge) {
  const fill = badge.team?.color ?? BADGE_NO_TEAM_FILL;
  const textColor =
    contrast(fill, BADGE_TEXT_DARK) >= contrast(fill, BADGE_TEXT_LIGHT)
      ? BADGE_TEXT_DARK
      : BADGE_TEXT_LIGHT;
  const role = ROLE_BADGE_TEXT[badge.role] ?? badge.role.toUpperCase();
  return {
    role,
    teamName: badge.team?.name,
    fill,
    outline: BADGE_OUTLINE_COLOR,
    textColor,
    label: badge.team ? `${badge.role}, ${badge.team.name} team` : badge.role,
  };
}
