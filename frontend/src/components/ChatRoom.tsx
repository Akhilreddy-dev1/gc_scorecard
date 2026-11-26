import { useEffect, useRef, useState } from "react";
import type { CallParticipant, CallSignalEvent, ChatBroadcast, ChatEventType } from "../hooks/useChatWebSocket";
import { CallOverlay } from "./CallOverlay";

const QUICK_REACTIONS = ["❤️", "😂", "😮", "😢", "😡", "👍"];
const MORE_REACTIONS = [
  "🔥", "😍", "🥰", "😭", "💀", "🙌", "👏", "💯",
  "🎉", "✨", "🤩", "😎", "🥳", "🤯", "🥺", "🙏",
  "🤝", "💪", "👀", "💅", "🫡", "🫶", "😈", "🤡",
  "🫠", "🤭", "🫣", "😤", "💔", "❤️‍🔥", "💕", "👑",
  "⭐", "⚡", "🍿", "🍕", "☕", "🏆", "👻", "💩",
];

type ChatRoomProps = {
  currentUserId: string;
  currentUsername: string;
  currentAvatar: string;
  messages: ChatBroadcast[];
  connectionState: string;
  serverError: string;
  onSend: (event: {
    type: ChatEventType;
    content?: string;
    message_id?: string;
    reply_to_id?: string;
    media_url?: string;
  }) => boolean;
  typingNames: string[];
  isOwner: boolean;
  onTyping: (typing: boolean) => void;
  onClearHistory: () => Promise<boolean>;
  callParticipants: CallParticipant[];
  sendSignal: (payload: Record<string, unknown>) => boolean;
  setCallSignalListener: (listener: ((event: CallSignalEvent) => void) | null) => void;
  notificationPermission: NotificationPermission | "unsupported";
  onRequestNotifications: () => Promise<NotificationPermission | "unsupported">;
};

function savedChatTheme() {
  try { return localStorage.getItem("gc-scorecard-chat-theme") ?? "onyx"; }
  catch { return "onyx"; }
}

function previewText(message: ChatBroadcast): string {
  if (message.media_url?.startsWith("data:image/")) return "📷 Photo";
  if (message.media_url?.startsWith("data:video/")) return "🎥 Video";
  const text = message.content ?? message.type;
  return text.length > 72 ? `${text.slice(0, 72)}…` : text;
}

export function ChatRoom({
  currentUserId,
  currentUsername,
  currentAvatar,
  messages,
  connectionState,
  serverError,
  onSend,
  typingNames,
  isOwner,
  onTyping,
  onClearHistory,
  callParticipants,
  sendSignal,
  setCallSignalListener,
  notificationPermission,
  onRequestNotifications,
}: ChatRoomProps) {
  const [text, setText] = useState("");
  const [uploadError, setUploadError] = useState("");
  const [historyError, setHistoryError] = useState("");
  const [openPickerFor, setOpenPickerFor] = useState<string | null>(null);
  const [showMoreEmojis, setShowMoreEmojis] = useState(false);
  const [replyTo, setReplyTo] = useState<ChatBroadcast | null>(null);
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const [swipeState, setSwipeState] = useState<{ id: string; dx: number } | null>(null);
  const [callMode, setCallMode] = useState<"audio" | "video" | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const lastTapRef = useRef<{ id: string; time: number } | null>(null);
  const touchStartRef = useRef<{ id: string; x: number; y: number } | null>(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages.length]);

  useEffect(() => {
    if (!openPickerFor) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpenPickerFor(null);
        setShowMoreEmojis(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [openPickerFor]);

  const sendReaction = (messageId: string | undefined, emoji: string) => {
    if (!messageId) return;
    onSend({ type: "reaction", content: emoji, message_id: messageId });
    setOpenPickerFor(null);
    setShowMoreEmojis(false);
  };

  const selectReply = (message: ChatBroadcast) => {
    setReplyTo(message);
    window.setTimeout(() => inputRef.current?.focus(), 40);
  };

  const jumpToMessage = (messageId: string) => {
    const el = document.getElementById(`msg-${messageId}`);
    if (!el) return;
    el.scrollIntoView({ behavior: "smooth", block: "center" });
    setHighlightedId(messageId);
    window.setTimeout(() => setHighlightedId((cur) => (cur === messageId ? null : cur)), 1400);
  };

  const sendText = () => {
    const content = text.trim();
    if (!content) return;
    if (onSend({ type: "text", content, reply_to_id: replyTo?.message_id })) {
      setText("");
      setReplyTo(null);
      onTyping(false);
    } else {
      setUploadError("Chat is reconnecting. Try sending again in a moment.");
    }
  };

  const uploadMedia = (file?: File) => {
    if (!file) return;
    setUploadError("");
    if (!file.type.startsWith("image/") && !file.type.startsWith("video/")) {
      setUploadError("Choose an image or video file.");
      return;
    }
    if (file.size > 2 * 1024 * 1024) {
      setUploadError("Files must be 2 MB or smaller.");
      return;
    }

    const reader = new FileReader();
    reader.onload = () => {
      const sent = onSend({
        type: "media",
        content: file.name,
        media_url: String(reader.result),
        reply_to_id: replyTo?.message_id,
      });
      if (sent) setReplyTo(null);
      else setUploadError("Chat is reconnecting. Try uploading again in a moment.");
    };
    reader.onerror = () => setUploadError("The file could not be read.");
    reader.readAsDataURL(file);
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  // Enforce one reaction per user per message in local lookup as well
  const reactionsByMessage = new Map<string, Map<string, { users: string[]; includesMe: boolean }>>();
  const myReactionByMessage = new Map<string, string>();
  const messagesById = new Map<string, ChatBroadcast>();

  for (const item of messages) {
    if (item.message_id && item.type !== "reaction") {
      messagesById.set(item.message_id, item);
    }
    if (item.type === "reaction" && item.target_message_id && item.content) {
      let emojiMap = reactionsByMessage.get(item.target_message_id);
      if (!emojiMap) {
        emojiMap = new Map();
        reactionsByMessage.set(item.target_message_id, emojiMap);
      }
      const entry = emojiMap.get(item.content) ?? { users: [], includesMe: false };
      entry.users.push(item.username ?? item.user_id.slice(0, 8));
      if (item.user_id === currentUserId) {
        entry.includesMe = true;
        myReactionByMessage.set(item.target_message_id, item.content);
      }
      emojiMap.set(item.content, entry);
    }
  }
  const displayMessages = messages.filter(
    (item) => !(item.type === "reaction" && item.target_message_id),
  );

  return (
    <section className="glass-panel placeholder-panel" aria-labelledby="chat-room-title">
      <fieldset className="theme-options">
        <legend>Chat theme</legend>
        <label><input type="radio" name="chat-theme" value="onyx" defaultChecked={savedChatTheme() === "onyx"} onChange={() => localStorage.setItem("gc-scorecard-chat-theme", "onyx")} /><span>Onyx</span></label>
        <label><input type="radio" name="chat-theme" value="garnet" defaultChecked={savedChatTheme() === "garnet"} onChange={() => localStorage.setItem("gc-scorecard-chat-theme", "garnet")} /><span>Garnet</span></label>
        <label><input type="radio" name="chat-theme" value="pine" defaultChecked={savedChatTheme() === "pine"} onChange={() => localStorage.setItem("gc-scorecard-chat-theme", "pine")} /><span>Pine</span></label>
        <label><input type="radio" name="chat-theme" value="turquoise" defaultChecked={savedChatTheme() === "turquoise"} onChange={() => localStorage.setItem("gc-scorecard-chat-theme", "turquoise")} /><span>Turquoise</span></label>
      </fieldset>
      <div className="section-heading">
        <div>
          <h2 id="chat-room-title">Group chat</h2>
        </div>
        <div className="chat-heading-actions">
          <button
            type="button"
            className={`call-pill-btn${callMode === "audio" ? " active" : ""}`}
            disabled={connectionState !== "open"}
            aria-label="Start voice call"
            title="Start voice call"
            onClick={() => setCallMode((m) => (m === "audio" ? null : "audio"))}
          >
            <svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor" aria-hidden="true">
              <path d="M6.62 10.79a15.05 15.05 0 0 0 6.59 6.59l2.2-2.2a1 1 0 0 1 1.01-.24c1.12.37 2.33.57 3.58.57a1 1 0 0 1 1 1V20a1 1 0 0 1-1 1C10.61 21 3 13.39 3 4a1 1 0 0 1 1-1h3.5a1 1 0 0 1 1 1c0 1.25.2 2.46.57 3.58a1 1 0 0 1-.25 1.01l-2.2 2.2z" />
            </svg>
            <span>Voice</span>
          </button>
          <button
            type="button"
            className={`call-pill-btn${callMode === "video" ? " active" : ""}`}
            disabled={connectionState !== "open"}
            aria-label="Start video call"
            title="Start video call"
            onClick={() => setCallMode((m) => (m === "video" ? null : "video"))}
          >
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <polygon points="23 7 16 12 23 17 23 7" />
              <rect x="1" y="5" width="15" height="14" rx="2" ry="2" />
            </svg>
            <span>Video</span>
          </button>
          {notificationPermission !== "unsupported" && (
            <button
              type="button"
              className={`call-pill-btn notify-btn${notificationPermission === "granted" ? " active" : ""}`}
              aria-label="Toggle notifications"
              title={notificationPermission === "granted" ? "Notifications enabled" : "Enable chat & call notifications"}
              onClick={() => { void onRequestNotifications(); }}
            >
              <span>{notificationPermission === "granted" ? "🔔 On" : "🔔 Alerts"}</span>
            </button>
          )}
          <span className={`status-dot status-${connectionState}`} aria-label={`Connection ${connectionState}`} />
        </div>
      </div>

      <CallOverlay
        currentUserId={currentUserId}
        currentUsername={currentUsername}
        currentAvatar={currentAvatar}
        participants={callParticipants}
        activeMode={callMode}
        onStartOrJoin={(mode) => setCallMode(mode)}
        onLeave={() => setCallMode(null)}
        sendSignal={sendSignal}
        setCallSignalListener={setCallSignalListener}
      />

      {isOwner && <div className="owner-history-actions"><button className="ghost-button" type="button" onClick={async () => {
        if (!window.confirm("Delete all group chat history for everyone? This cannot be undone.")) return;
        setHistoryError("");
        if (!await onClearHistory()) setHistoryError("Could not delete chat history. Please try again.");
      }}>Delete chat history</button>{historyError && <span className="error-message" role="alert">{historyError}</span>}</div>}

      <div className="message-list" aria-live="polite" onClick={() => { if (openPickerFor) { setOpenPickerFor(null); setShowMoreEmojis(false); } }}>
        {displayMessages.map((message, index) => {
          const msgId = message.message_id;
          if (message.type === "call_event") {
            const isVideo = message.content?.toLowerCase().includes("video");
            return (
              <div className="call-event-row" key={msgId ?? `call-${index}`}>
                <span className="call-event-pill">
                  <span>{isVideo ? "📹" : "📞"}</span>
                  <span>{message.content}</span>
                  {message.sent_at && <time>{new Date(message.sent_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</time>}
                </span>
              </div>
            );
          }
          const isOwn = message.user_id === currentUserId;
          const msgReactions = msgId ? reactionsByMessage.get(msgId) : undefined;
          const reactionEntries = msgReactions ? [...msgReactions.entries()] : [];
          const myReaction = msgId ? myReactionByMessage.get(msgId) : undefined;
          const pickerOpen = Boolean(msgId && openPickerFor === msgId);
          const quotedMessage = message.reply_to_id ? messagesById.get(message.reply_to_id) : undefined;
          const swipeDx = msgId && swipeState?.id === msgId ? swipeState.dx : 0;

          return (
            <div
              id={msgId ? `msg-${msgId}` : undefined}
              className={`message-row${isOwn ? " is-own" : ""}${msgId && highlightedId === msgId ? " is-highlighted" : ""}`}
              key={msgId ?? `${message.user_id}-${index}`}
              onTouchStart={(event) => {
                if (!msgId || message.type === "reaction") return;
                const touch = event.touches[0];
                touchStartRef.current = { id: msgId, x: touch.clientX, y: touch.clientY };
              }}
              onTouchMove={(event) => {
                const start = touchStartRef.current;
                if (!start || start.id !== msgId) return;
                const touch = event.touches[0];
                const dx = touch.clientX - start.x;
                const dy = Math.abs(touch.clientY - start.y);
                if (dx > 10 && dy < 30) {
                  setSwipeState({ id: msgId, dx: Math.min(dx, 68) });
                }
              }}
              onTouchEnd={() => {
                const start = touchStartRef.current;
                touchStartRef.current = null;
                if (swipeState && swipeState.id === msgId && swipeState.dx >= 44) {
                  setSwipeState(null);
                  selectReply(message);
                  return;
                }
                setSwipeState(null);
                // Double-tap for quick ❤️ reaction on touch devices
                if (start && msgId && message.type !== "reaction") {
                  const now = Date.now();
                  if (lastTapRef.current && lastTapRef.current.id === msgId && now - lastTapRef.current.time < 300) {
                    lastTapRef.current = null;
                    sendReaction(msgId, "❤️");
                  } else {
                    lastTapRef.current = { id: msgId, time: now };
                  }
                }
              }}
            >
              <div
                className="bubble-wrapper"
                style={swipeDx ? { transform: `translateX(${swipeDx}px)`, transition: "none" } : undefined}
              >
                {swipeDx > 16 && <span className="swipe-reply-hint" aria-hidden="true">↩</span>}
                <article
                  className={`chat-bubble${isOwn ? " own-bubble" : ""}`}
                  onDoubleClick={() => { if (message.type !== "reaction") sendReaction(msgId, "❤️"); }}
                  title={message.type !== "reaction" ? "Swipe right to reply · Double-tap to ❤️" : undefined}
                >
                  <div className="bubble-meta">
                    <strong>{message.username ?? message.user_id.slice(0, 8)}</strong>
                    {isOwner && message.sent_at && <time>{new Date(message.sent_at).toLocaleTimeString()}</time>}
                  </div>
                  {message.reply_to_id && (
                    <button
                      type="button"
                      className="quoted-reply"
                      onClick={(event) => {
                        event.stopPropagation();
                        if (message.reply_to_id) jumpToMessage(message.reply_to_id);
                      }}
                    >
                      <span className="quoted-author">{quotedMessage?.username ?? "Original message"}</span>
                      <span className="quoted-text">{quotedMessage ? previewText(quotedMessage) : "Message unavailable"}</span>
                    </button>
                  )}
                  {message.media_url?.startsWith("data:image/") ? (
                    <img className="shared-media" src={message.media_url} alt={message.content ?? "Shared image"} />
                  ) : message.media_url?.startsWith("data:video/") ? (
                    <video className="shared-media" src={message.media_url} controls aria-label={message.content ?? "Shared video"} />
                  ) : (
                    <p>{message.content ?? message.media_url ?? message.type}</p>
                  )}
                </article>
                {message.type !== "reaction" && msgId && (
                  <div className="bubble-actions">
                    <button
                      className="react-trigger"
                      type="button"
                      aria-label="Reply to message"
                      title="Reply"
                      onClick={(event) => {
                        event.stopPropagation();
                        selectReply(message);
                      }}
                    >
                      ↩
                    </button>
                    <button
                      className={`react-trigger${pickerOpen ? " open" : ""}`}
                      type="button"
                      aria-label="React to message"
                      title="React"
                      onClick={(event) => {
                        event.stopPropagation();
                        if (pickerOpen) {
                          setOpenPickerFor(null);
                          setShowMoreEmojis(false);
                        } else {
                          setOpenPickerFor(msgId);
                          setShowMoreEmojis(false);
                        }
                      }}
                    >
                      ☺
                    </button>
                  </div>
                )}
                {pickerOpen && msgId && (
                  <div className={`ig-reaction-popover${index < 2 ? " below" : ""}`} role="dialog" aria-label="Choose reaction" onClick={(event) => event.stopPropagation()}>
                    <div className="ig-quick-bar">
                      {QUICK_REACTIONS.map((emoji) => (
                        <button
                          key={emoji}
                          type="button"
                          className={`ig-emoji-btn${myReaction === emoji ? " selected" : ""}`}
                          aria-label={`React with ${emoji}`}
                          onClick={() => sendReaction(msgId, emoji)}
                        >
                          {emoji}
                        </button>
                      ))}
                      <button
                        type="button"
                        className={`ig-emoji-btn ig-more-btn${showMoreEmojis ? " active" : ""}`}
                        aria-label="More reactions"
                        title="More emojis"
                        onClick={() => setShowMoreEmojis((open) => !open)}
                      >
                        +
                      </button>
                    </div>
                    {showMoreEmojis && (
                      <div className="ig-more-grid" role="list">
                        {MORE_REACTIONS.map((emoji) => (
                          <button
                            key={emoji}
                            type="button"
                            className={`ig-emoji-btn${myReaction === emoji ? " selected" : ""}`}
                            aria-label={`React with ${emoji}`}
                            onClick={() => sendReaction(msgId, emoji)}
                          >
                            {emoji}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
              {reactionEntries.length > 0 && (
                <div className="reaction-pills" aria-label="Message reactions">
                  {reactionEntries.map(([emoji, info]) => (
                    <button
                      key={emoji}
                      type="button"
                      className={`reaction-pill${info.includesMe ? " is-mine" : ""}`}
                      title={info.users.join(", ")}
                      aria-label={`${emoji} ${info.users.length} (${info.users.join(", ")})`}
                      onClick={(event) => {
                        event.stopPropagation();
                        sendReaction(msgId, emoji);
                      }}
                    >
                      <span>{emoji}</span>
                      {info.users.length > 1 && <span className="reaction-count">{info.users.length}</span>}
                    </button>
                  ))}
                </div>
              )}
            </div>
          );
        })}
        <div ref={bottomRef} aria-hidden="true" />
      </div>

      {serverError && <p className="error-message" role="alert">{serverError}</p>}
      {isOwner && typingNames.length > 0 && <div className="typing-pill">{typingNames.join(", ")} {typingNames.length === 1 ? "is" : "are"} typing...</div>}

      {replyTo && (
        <div className="reply-bar" role="status">
          <div className="reply-bar-info">
            <span className="reply-bar-label">Replying to <strong>{replyTo.username ?? "Member"}</strong></span>
            <span className="reply-bar-preview">{previewText(replyTo)}</span>
          </div>
          <button
            type="button"
            className="reply-bar-close"
            aria-label="Cancel reply"
            onClick={() => setReplyTo(null)}
          >
            ×
          </button>
        </div>
      )}

      <form className="composer" onSubmit={(event) => { event.preventDefault(); sendText(); }}>
        <label className="sr-only" htmlFor="message-input">Message</label>
        <input
          ref={inputRef}
          id="message-input"
          value={text}
          onChange={(event) => { setText(event.target.value); onTyping(Boolean(event.target.value)); }}
          placeholder={replyTo ? `Reply to ${replyTo.username ?? "message"}…` : "Write a message…"}
        />
        <button className="send-button" type="submit" disabled={connectionState !== "open"} aria-label="Send message" title="Send message"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21.5 2.5 14.8 21a1 1 0 0 1-1.9.05l-3.4-7.3-7.3-3.4a1 1 0 0 1 .05-1.9l18.5-6.7a.6.6 0 0 1 .75.75ZM9.5 13.5l4.2 1.95 3.8-10.45L7.05 8.8 9 13l6-5.5-5.5 6Z" /></svg></button>
        <input
          ref={fileInputRef}
          className="sr-only"
          type="file"
          accept="image/*,video/*"
          onChange={(event) => uploadMedia(event.target.files?.[0])}
        />
        <button className="media-button" type="button" disabled={connectionState !== "open"} onClick={() => fileInputRef.current?.click()} aria-label="Add photo or video" title="Add photo or video">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg>
        </button>
      </form>
      {uploadError && <p className="error-message" role="alert">{uploadError}</p>}
      <p className="muted media-note">Images and videos up to 2 MB are shared with the room.</p>
    </section>
  );
}
