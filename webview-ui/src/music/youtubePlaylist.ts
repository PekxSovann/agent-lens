// A YouTube Music (or YouTube) playlist the office can play instead of its own tunes, in
// YouTube's embedded player. Per browser: the link is remembered in localStorage.

import { useSyncExternalStore } from 'react';

const STORAGE_KEY = 'agent-office.ytPlaylist';
const ID = /^[A-Za-z0-9_-]{10,64}$/;
const HOSTS = new Set([
  'music.youtube.com',
  'www.youtube.com',
  'youtube.com',
  'm.youtube.com',
  'youtu.be',
]);

/** The playlist id in a YouTube Music / YouTube link (its `list=`), or a bare id; null otherwise. */
export function playlistIdFrom(input: string): string | null {
  const raw = input.trim();
  if (ID.test(raw)) return raw;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || !HOSTS.has(url.hostname)) return null;
    const list = url.searchParams.get('list');
    return list && ID.test(list) ? list : null;
  } catch {
    return null;
  }
}

/** The privacy-enhanced embed that plays the whole playlist (ids are validated above). */
export const playlistEmbedUrl = (id: string): string =>
  `https://www.youtube-nocookie.com/embed/videoseries?list=${id}&autoplay=1`;

export interface PlaylistState {
  /** The remembered playlist, if any. */
  id: string | null;
  /** Whether its player is on (it replaces the office tunes while it is). */
  on: boolean;
}

let state: PlaylistState = { id: load(), on: false };
const listeners = new Set<() => void>();

function load(): string | null {
  try {
    const v = localStorage.getItem(STORAGE_KEY);
    return v && ID.test(v) ? v : null;
  } catch {
    return null;
  }
}

function set(next: PlaylistState): void {
  state = next;
  try {
    if (next.id) localStorage.setItem(STORAGE_KEY, next.id);
    else localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Not remembered; it still plays for this visit.
  }
  for (const fn of listeners) fn();
}

export const youtubePlaylist = {
  subscribe(fn: () => void): () => void {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
  get: (): PlaylistState => state,
  play: (id: string): void => set({ id, on: true }),
  stop: (): void => set({ ...state, on: false }),
  forget: (): void => set({ id: null, on: false }),
};

export const usePlaylist = (): PlaylistState =>
  useSyncExternalStore(youtubePlaylist.subscribe, youtubePlaylist.get);
