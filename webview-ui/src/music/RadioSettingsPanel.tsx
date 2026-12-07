import { useEffect, useState } from 'react';

import { Button } from '../components/ui/Button.js';
import { isBrowserRuntime } from '../runtime.js';
import { writeClipboardText } from '../terminal/clipboard.js';
import { MOOD_KEYS, MOODS, type MoodSetting } from './moods.js';
import { officeRadio } from './musicEngine.js';
import { playlistIdFrom, usePlaylist, youtubePlaylist } from './youtubePlaylist.js';

const MOOD_OPTIONS: MoodSetting[] = ['auto', ...MOOD_KEYS];
const moodName = (m: MoodSetting) => (m === 'auto' ? 'Auto' : MOODS[m].label);

/** The radio's settings panel: mood, and the song code to share a tune or play one. */
export function RadioSettingsPanel({ mood, code }: { mood: MoodSetting; code: string }) {
  const [copied, setCopied] = useState(false);
  const [entry, setEntry] = useState('');
  const [invalid, setInvalid] = useState(false);

  useEffect(() => setCopied(false), [code]);

  const play = () => {
    if (officeRadio.playCode(entry)) {
      setEntry('');
      setInvalid(false);
    } else setInvalid(true);
  };

  return (
    <div className="pixel-panel p-8 flex flex-col gap-8">
      <span className="text-xs text-text-muted leading-none">Mood</span>
      <div className="flex flex-wrap gap-4">
        {MOOD_OPTIONS.map((m) => (
          <Button
            key={m}
            size="sm"
            variant={mood === m ? 'active' : 'default'}
            onClick={() => officeRadio.setMood(m)}
            aria-pressed={mood === m}
          >
            {moodName(m)}
          </Button>
        ))}
      </div>

      <span className="text-xs text-text-muted leading-none mt-4">Song code</span>
      <div className="flex items-center gap-6">
        <span className="flex-1 min-w-0 truncate text-sm text-text select-all" title={code}>
          {code}
        </span>
        <Button
          size="sm"
          onClick={() => {
            void writeClipboardText(code).then((ok) => setCopied(ok));
          }}
        >
          {copied ? 'Copied' : 'Copy'}
        </Button>
      </div>
      <form
        className="flex items-center gap-6"
        onSubmit={(e) => {
          e.preventDefault();
          play();
        }}
      >
        <input
          value={entry}
          onChange={(e) => {
            setEntry(e.target.value);
            setInvalid(false);
          }}
          placeholder="Paste a song code"
          aria-label="Song code to play"
          aria-invalid={invalid}
          className={`flex-1 min-w-0 bg-bg-dark border-2 ${invalid ? 'border-danger' : 'border-border'} px-6 py-2 text-sm text-text rounded-none outline-none focus:border-accent`}
        />
        <Button size="sm" type="submit" disabled={!entry.trim()}>
          Play
        </Button>
      </form>
      {invalid && (
        <span className="text-2xs text-danger leading-none">
          Not a song code. They look like TOWN-5-8F3A21C0.
        </span>
      )}

      {isBrowserRuntime && <PlaylistField />}

      <div className="flex items-center justify-between gap-8 mt-4">
        <span className="text-2xs text-text-muted leading-tight">Bring it back from Settings.</span>
        <Button size="sm" onClick={() => officeRadio.setHidden(true)}>
          Hide player
        </Button>
      </div>
    </div>
  );
}

/** A YouTube Music playlist to play instead of the office tunes (the browser office only:
 *  VS Code's webview doesn't load outside players). */
function PlaylistField() {
  const playlist = usePlaylist();
  const [entry, setEntry] = useState('');
  const [invalid, setInvalid] = useState(false);
  const start = (id: string) => {
    if (officeRadio.getState().playing) void officeRadio.toggle();
    youtubePlaylist.play(id);
  };
  return (
    <>
      <span className="text-xs text-text-muted leading-none mt-4">YouTube Music playlist</span>
      <form
        className="flex items-center gap-6"
        onSubmit={(e) => {
          e.preventDefault();
          const id = playlistIdFrom(entry);
          if (!id) return setInvalid(true);
          setEntry('');
          start(id);
        }}
      >
        <input
          value={entry}
          onChange={(e) => {
            setEntry(e.target.value);
            setInvalid(false);
          }}
          placeholder="Paste a playlist link"
          aria-label="YouTube Music playlist link"
          aria-invalid={invalid}
          className={`flex-1 min-w-0 bg-bg-dark border-2 ${invalid ? 'border-danger' : 'border-border'} px-6 py-2 text-sm text-text rounded-none outline-none focus:border-accent`}
        />
        <Button size="sm" type="submit" disabled={!entry.trim()}>
          Play
        </Button>
      </form>
      {invalid && (
        <span className="text-2xs text-danger leading-none">
          Not a playlist link. Copy it from YouTube Music: Share, then Copy link.
        </span>
      )}
      {playlist.id && (
        <div className="flex items-center gap-6">
          {playlist.on ? (
            <Button size="sm" onClick={youtubePlaylist.stop}>
              Stop playlist
            </Button>
          ) : (
            <Button size="sm" onClick={() => start(playlist.id!)}>
              Play saved playlist
            </Button>
          )}
          <Button size="sm" variant="ghost" onClick={youtubePlaylist.forget}>
            Forget it
          </Button>
        </div>
      )}
    </>
  );
}
