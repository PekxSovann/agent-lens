import { useEffect, useId, useRef, useState } from 'react';

import type { ChatMessage } from '../../../core/src/messages.js';
import {
  acceptImages,
  CHAT_IMAGE_TYPES,
  CHAT_MAX_CHARS,
  chatStatusText,
  isSendKey,
} from './chat.js';
import { Button } from './ui/Button.js';

/** A File's bytes as base64 (no data: prefix). */
function fileToBase64(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ''));
    r.onerror = () => reject(r.error ?? new Error('read failed'));
    r.readAsDataURL(file);
  });
}

export interface ChatSendPayload {
  agentId: number;
  text: string;
  clientId: string;
  images: Array<{ data: string }>;
}

interface ChatComposerProps {
  agentId: number;
  /** The lead, as its board row or character names it. */
  who: string;
  /** This lead's messages, oldest first. */
  messages: ChatMessage[];
  onSend: (payload: ChatSendPayload) => void;
}

const SHOWN = 3;

/**
 * Message a lead: a textarea (Enter sends, Shift+Enter newline), images by drop, paste
 * or file pick with thumbnails and remove buttons, and each message's status in words.
 */
export function ChatComposer({ agentId, who, messages, onSend }: ChatComposerProps) {
  const uid = useId();
  const [text, setText] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const textRef = useRef<HTMLTextAreaElement>(null);
  const pickRef = useRef<HTMLInputElement>(null);
  const [urls, setUrls] = useState<string[]>([]);

  useEffect(() => {
    const next = files.map((f) => URL.createObjectURL(f));
    setUrls(next);
    return () => next.forEach((u) => URL.revokeObjectURL(u));
  }, [files]);

  const add = (list: File[]) => {
    if (list.length === 0) return;
    const { accepted, error: why } = acceptImages(files.length, list);
    setFiles((prev) => [...prev, ...accepted.map((i) => list[i])]);
    setError(why);
  };

  const send = async () => {
    if (busy || (!text.trim() && files.length === 0)) return;
    setBusy(true);
    try {
      const images = await Promise.all(files.map(async (f) => ({ data: await fileToBase64(f) })));
      onSend({ agentId, text, images, clientId: Math.random().toString(36).slice(2, 12) });
      setText('');
      setFiles([]);
      setError(null);
    } catch {
      setError('An image could not be read.');
    } finally {
      setBusy(false);
      textRef.current?.focus();
    }
  };

  const shown = messages.slice(-SHOWN);

  return (
    <form
      className="mt-2 flex flex-col gap-2 border-2 border-border bg-bg-dark px-6 py-4 text-sm"
      aria-label={`Message to ${who}`}
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes('Files')) e.preventDefault();
      }}
      onDrop={(e) => {
        if (e.dataTransfer.files.length === 0) return;
        e.preventDefault();
        add([...e.dataTransfer.files]);
      }}
    >
      <label htmlFor={`${uid}-text`}>Message to {who}</label>
      <textarea
        id={`${uid}-text`}
        ref={textRef}
        rows={2}
        maxLength={CHAT_MAX_CHARS}
        value={text}
        aria-describedby={`${uid}-hint`}
        className="w-full bg-bg border-2 border-border px-4 py-1 text-sm text-text focus-visible:outline-2 focus-visible:outline-accent-bright"
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (isSendKey({ ...e, isComposing: e.nativeEvent.isComposing })) {
            e.preventDefault();
            void send();
          }
        }}
        onPaste={(e) => {
          const pasted = [...e.clipboardData.files];
          if (pasted.length === 0) return; // plain text pastes as usual
          e.preventDefault();
          add(pasted);
        }}
      />
      <p id={`${uid}-hint`} className="m-0 text-text-muted">
        Enter sends, Shift+Enter adds a line. Drop, paste or add up to 4 images (5 MB each). If you
        are typing in {who}&apos;s terminal, your draft there is sent along with this message.{' '}
        {text.length > CHAT_MAX_CHARS - 500 && `${CHAT_MAX_CHARS - text.length} characters left.`}
      </p>
      {files.length > 0 && (
        <ul className="list-none m-0 p-0 flex flex-wrap gap-4" aria-label="Attached images">
          {files.map((f, i) => (
            <li key={`${f.name}-${i}`} className="flex flex-col items-center gap-1">
              <img
                src={urls[i]}
                alt={f.name}
                className="w-48 h-48 object-cover border-2 border-border"
              />
              <Button
                type="button"
                size="sm"
                variant="ghost"
                aria-label={`Remove image ${i + 1}, ${f.name}`}
                onClick={() => {
                  setFiles((prev) => prev.filter((_, j) => j !== i));
                  textRef.current?.focus();
                }}
              >
                Remove
              </Button>
            </li>
          ))}
        </ul>
      )}
      {error && (
        <p role="alert" className="m-0 text-status-error">
          <span aria-hidden="true">✕ </span>
          {error}
        </p>
      )}
      <div className="flex items-center gap-4">
        <Button type="submit" size="sm" disabled={busy || (!text.trim() && files.length === 0)}>
          Send
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={() => pickRef.current?.click()}>
          Add image
        </Button>
        <input
          ref={pickRef}
          type="file"
          accept={CHAT_IMAGE_TYPES.join(',')}
          multiple
          hidden
          aria-label="Add image"
          tabIndex={-1}
          onChange={(e) => {
            add([...(e.target.files ?? [])]);
            e.target.value = '';
          }}
        />
      </div>
      <ul
        className="list-none m-0 p-0 flex flex-col gap-1"
        aria-live="polite"
        aria-label="Sent messages"
      >
        {shown.map((m) => {
          const s = chatStatusText(m, who);
          return (
            <li key={m.id}>
              <span aria-hidden="true">{s.icon} </span>
              <span className="text-text-muted">
                {m.preview
                  ? `“${m.preview.slice(0, 60)}${m.preview.length > 60 ? '…' : ''}”`
                  : 'Images'}
                {m.images > 0 && ` + ${m.images} image${m.images > 1 ? 's' : ''}`}:{' '}
              </span>
              {s.text}
            </li>
          );
        })}
      </ul>
    </form>
  );
}
