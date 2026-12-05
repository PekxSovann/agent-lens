import { useId, useState } from 'react';

import type { ChatMessage } from '../../../core/src/messages.js';
import { ChatComposer, type ChatSendPayload } from './ChatComposer.js';
import { Button } from './ui/Button.js';

interface ChatToggleProps {
  agentId: number;
  who: string;
  messages: ChatMessage[];
  onSend: (payload: ChatSendPayload) => void;
  /** Start open (e.g. a lone panel for the selected character). */
  defaultOpen?: boolean;
}

/** "Message <lead>" button that opens the composer under it (aria-expanded). */
export function ChatToggle({
  agentId,
  who,
  messages,
  onSend,
  defaultOpen = false,
}: ChatToggleProps) {
  const [open, setOpen] = useState(defaultOpen);
  const id = useId();
  const queued = messages.filter((m) => m.status === 'queued').length;
  return (
    <div className="pl-16">
      <Button
        type="button"
        size="sm"
        variant="ghost"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen((v) => !v)}
      >
        <span aria-hidden="true">✉ </span>
        {open ? 'Hide message box' : `Message ${who}`}
        {queued > 0 && ` (${queued} queued)`}
      </Button>
      {/* Always rendered, so aria-controls points at a real element. */}
      <div id={id} hidden={!open}>
        {open && <ChatComposer agentId={agentId} who={who} messages={messages} onSend={onSend} />}
      </div>
    </div>
  );
}
