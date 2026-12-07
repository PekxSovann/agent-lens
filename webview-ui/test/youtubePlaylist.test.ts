import { describe, expect, it } from 'vitest';

import { playlistEmbedUrl, playlistIdFrom } from '../src/music/youtubePlaylist.js';

const ID = 'PLx0sYbCqOb8TBPRdmBHs5Iftvv9TPboYG';

describe('playlistIdFrom', () => {
  it('reads the playlist from YouTube Music and YouTube links, or a bare id', () => {
    expect(playlistIdFrom(`https://music.youtube.com/playlist?list=${ID}&si=abc`)).toBe(ID);
    expect(playlistIdFrom(`https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=${ID}`)).toBe(ID);
    expect(playlistIdFrom(`  ${ID} `)).toBe(ID);
  });

  it('refuses anything else, so nothing but an id reaches the player URL', () => {
    expect(playlistIdFrom('https://music.youtube.com/watch?v=dQw4w9WgXcQ')).toBeNull();
    expect(playlistIdFrom(`https://evil.example/playlist?list=${ID}`)).toBeNull();
    expect(playlistIdFrom(`http://music.youtube.com/playlist?list=${ID}`)).toBeNull();
    expect(playlistIdFrom(`https://music.youtube.com/playlist?list=${ID}"><script>`)).toBeNull();
    expect(playlistIdFrom('hello')).toBeNull();
  });

  it('plays it in the privacy-enhanced player', () => {
    expect(playlistEmbedUrl(ID)).toBe(
      `https://www.youtube-nocookie.com/embed/videoseries?list=${ID}&autoplay=1`,
    );
  });
});
