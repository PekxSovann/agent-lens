/**
 * Opt-in marker of a scheduled run: a session started with AGENT_OFFICE_SCHEDULE=<job name>
 * in its environment (a crontab line, a launchd plist's EnvironmentVariables). The hook
 * script forwards that one value as SCHEDULE_MARKER_FIELD; the server checks it again.
 * Kept apart from schedules.ts so the bundled hook script stays small.
 */

export const SCHEDULE_ENV = 'AGENT_OFFICE_SCHEDULE';
export const SCHEDULE_MARKER_FIELD = 'agent_office_schedule';
const MARKER = /^[A-Za-z0-9 _.-]{1,60}$/;

/** The job name if `value` is a valid marker (at most 60 of [A-Za-z0-9 _.-], not blank). */
export function scheduleMarker(value: unknown): string | undefined {
  if (typeof value !== 'string' || !MARKER.test(value)) return undefined;
  return value.trim() === '' ? undefined : value;
}
