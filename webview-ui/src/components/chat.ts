/**
 * Chat to the lead: pure helpers (the React part is ChatComposer.tsx). The server
 * (server/src/chat.ts) checks everything again: these only spare a round trip.
 */
import type { ChatMessage } from '../../../core/src/messages.js';

export const CHAT_MAX_CHARS = 8000;
export const CHAT_MAX_IMAGES = 4;
export const CHAT_MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const CHAT_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

/** Which of `files` may be added to `current` images, and why the rest may not. */
export function acceptImages(
  current: number,
  files: ReadonlyArray<{ type: string; size: number; name: string }>,
): { accepted: number[]; error: string | null } {
  const accepted: number[] = [];
  let error: string | null = null;
  files.forEach((f, i) => {
    if (!CHAT_IMAGE_TYPES.includes(f.type)) error = `${f.name}: only PNG, JPEG, GIF or WebP.`;
    else if (f.size > CHAT_MAX_IMAGE_BYTES) error = `${f.name} is over 5 MB.`;
    else if (current + accepted.length >= CHAT_MAX_IMAGES)
      error = `At most ${CHAT_MAX_IMAGES} images per message.`;
    else accepted.push(i);
  });
  return { accepted, error };
}

/** A status in words (the icon beside it is decoration, never the only cue). */
export function chatStatusText(m: ChatMessage, who: string): { icon: string; text: string } {
  switch (m.status) {
    case 'delivered':
      return { icon: '✓', text: 'Delivered' };
    case 'expired':
      return { icon: '⌛', text: 'Expired: not delivered within 30 minutes' };
    case 'failed':
      return { icon: '✕', text: `Failed: ${m.reason ?? 'unknown reason'}` };
    default:
      if (m.via === 'terminal')
        return { icon: '⏳', text: `Queued: typed into ${who}'s terminal when it is idle` };
      return m.idleAtSend
        ? {
            icon: '⏳',
            text: `Will be delivered when ${who} finishes its next turn — or type it in Claude Code now.`,
          }
        : { icon: '⏳', text: `Queued: delivered when ${who} finishes its current turn` };
  }
}

/** Enter sends; Shift+Enter is a newline; never while an IME is composing. */
export const isSendKey = (e: {
  key: string;
  shiftKey: boolean;
  isComposing?: boolean;
  keyCode?: number;
}): boolean => e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229;
