import { describe, expect, it } from 'vitest';

import type { ChatMessage } from '../../core/src/messages.js';
import { acceptImages, chatStatusText, isSendKey } from '../src/components/chat.js';

const msg = (over: Partial<ChatMessage>): ChatMessage => ({
  type: 'chatMessage',
  id: 'm',
  agentId: 1,
  preview: 'hi',
  chars: 2,
  images: 0,
  via: 'stop',
  status: 'queued',
  createdAt: 0,
  ...over,
});

describe('chat helpers', () => {
  it('Enter sends; Shift+Enter and IME composition do not', () => {
    expect(isSendKey({ key: 'Enter', shiftKey: false })).toBe(true);
    expect(isSendKey({ key: 'Enter', shiftKey: true })).toBe(false);
    expect(isSendKey({ key: 'Enter', shiftKey: false, isComposing: true })).toBe(false);
    expect(isSendKey({ key: 'Enter', shiftKey: false, keyCode: 229 })).toBe(false);
  });

  it('accepts PNG/JPEG/GIF/WebP up to 5 MB, 4 at most', () => {
    const f = (type: string, size = 10, name = 'a') => ({ type, size, name });
    expect(acceptImages(0, [f('image/png'), f('image/svg+xml', 10, 'x.svg')])).toEqual({
      accepted: [0],
      error: 'x.svg: only PNG, JPEG, GIF or WebP.',
    });
    expect(acceptImages(0, [f('image/gif', 6 * 1024 * 1024, 'big')]).error).toBe(
      'big is over 5 MB.',
    );
    expect(acceptImages(3, [f('image/webp'), f('image/jpeg')]).accepted).toEqual([0]);
  });

  it('says each status in words, and when an idle external lead gets it', () => {
    expect(chatStatusText(msg({ idleAtSend: true }), 'Lead').text).toBe(
      'Will be delivered when Lead finishes its next turn — or type it in Claude Code now.',
    );
    expect(chatStatusText(msg({ via: 'terminal' }), 'Lead').text).toMatch(
      /terminal when it is idle/,
    );
    expect(chatStatusText(msg({ status: 'delivered' }), 'L').text).toBe('Delivered');
    expect(chatStatusText(msg({ status: 'failed', reason: 'The lead closed.' }), 'L').text).toBe(
      'Failed: The lead closed.',
    );
    expect(chatStatusText(msg({ status: 'expired' }), 'L').text).toMatch(/^Expired/);
  });
});
