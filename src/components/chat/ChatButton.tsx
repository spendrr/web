import type { ReactNode } from "react";
import { tf, useT } from "../../lib/i18n";
import { useChat } from "../../lib/chat/chatClient";
import { chatLastRead } from "../../lib/chat/chatRead";
import { ChatGlyph } from "./ChatGlyph";
import "./ChatButton.css";

// The header/dock entry point. Kept separate from ChatPanel so Dashboard can
// render it immediately while lazy-loading ChatPanel on open.
export function ChatButton({
  onOpen,
  label,
  className = "secondary small icon-btn icon-btn-chat",
  caption,
  current,
}: {
  onOpen: () => void;
  label: string;
  className?: string;
  caption?: ReactNode;
  // In the side menu of a big screen it opens a column, not a dialog; whether that column is the chat now.
  current?: boolean;
}) {
  const t = useT();
  const chat = useChat();
  const lastRead = chatLastRead();
  const unread = chat.messages.filter(
    (m) => !m.outgoing && !m.reactTo && m.createdAt > lastRead && !chat.contacts[m.peer]?.blocked,
  ).length;
  return caption ? (
    // Captioned (the home dock): the badge sits on the icon, and the name carries the unread count.
    <button
      className={className}
      onClick={onOpen}
      aria-haspopup={current === undefined ? "dialog" : undefined}
      aria-current={current ? "page" : undefined}
      aria-label={unread > 0 ? `${label}, ${tf(t("{n} nepřečtené"), { n: unread })}` : undefined}
    >
      <span className="cht-btn-icon">
        <ChatGlyph />
        {unread > 0 && (
          <span className="cht-badge" aria-hidden="true">
            {unread > 9 ? "9+" : unread}
          </span>
        )}
      </span>
      {caption}
    </button>
  ) : (
    <button className={className} onClick={onOpen} aria-label={label}>
      <ChatGlyph />
      {unread > 0 && <span className="cht-badge">{unread > 9 ? "9+" : unread}</span>}
    </button>
  );
}
