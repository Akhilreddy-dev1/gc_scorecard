import { Fragment, useEffect, useRef, useState } from "react";
import type { CallParticipant, CallSignalEvent, ChatBroadcast, ChatEventType } from "../hooks/useChatWebSocket";
import { CallOverlay } from "./CallOverlay";
import { MediaLightbox } from "./MediaLightbox";
import { MessageBubble, previewText } from "./MessageBubble";

export type ChatTheme = "onyx" | "garnet" | "pine" | "turquoise";
const THEMES: { id: ChatTheme; label: string }[] = [
  { id: "onyx", label: "Onyx" },
  { id: "garnet", label: "Garnet" },
  { id: "pine", label: "Pine" },
  { id: "turquoise", label: "Turquoise" },
];

type ChatRoomProps = {
  token: string;
  theme: ChatTheme;
  onChangeTheme: (theme: ChatTheme) => void;
  currentUserId: string;
  currentUsername: string;
  currentAvatar: string;
  messages: ChatBroadcast[];
  connectionState: string;
  serverError: string;
  loadingHistory: boolean;
  loadingOlder: boolean;
  hasOlderMessages: boolean;
  onLoadOlder: () => Promise<void>;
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
  onUnsend: (messageId: string) => Promise<boolean>;
  onUploadMedia: (file: File) => Promise<{ media_url: string; filename: string } | { error: string }>;
  callParticipants: CallParticipant[];
  sendSignal: (payload: Record<string, unknown>) => boolean;
  setCallSignalListener: (listener: ((event: CallSignalEvent) => void) | null) => void;
  notificationPermission: NotificationPermission | "unsupported";
  onRequestNotifications: () => Promise<NotificationPermission | "unsupported">;
};

function formatDateLabel(iso?: string): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const now = new Date();
  const todayKey = now.toDateString();
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (d.toDateString() === todayKey) return "Today";
  if (d.toDateString() === yesterday.toDateString()) return "Yesterday";
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric", year: d.getFullYear() !== now.getFullYear() ? "numeric" : undefined });
}

function sameCluster(a?: ChatBroadcast, b?: ChatBroadcast): boolean {
  if (!a || !b) return false;
  if (a.type === "call_event" || b.type === "call_event") return false;
  if (a.user_id !== b.user_id) return false;
  if (!a.sent_at || !b.sent_at) return true;
  const diff = Math.abs(new Date(b.sent_at).getTime() - new Date(a.sent_at).getTime());
  return diff <= 2 * 60 * 1000;
}

export function ChatRoom({
  token,
  theme,
  onChangeTheme,
  currentUserId,
  currentUsername,
  currentAvatar,
  messages,
  connectionState,
  serverError,
  loadingHistory,
  loadingOlder,
  hasOlderMessages,
  onLoadOlder,
  onSend,
  typingNames,
  isOwner,
  onTyping,
  onClearHistory,
  onUnsend,
  onUploadMedia,
  callParticipants,
  sendSignal,
  setCallSignalListener,
  notificationPermission,
  onRequestNotifications,
}: ChatRoomProps) {
  const [text, setText] = useState("");
  const [uploadError, setUploadError] = useState("");
  const [uploading, setUploading] = useState(false);
  const [historyError, setHistoryError] = useState("");
  const [openPickerFor, setOpenPickerFor] = useState<string | null>(null);
  const [showMoreEmojis, setShowMoreEmojis] = useState(false);
  const [replyTo, setReplyTo] = useState<ChatBroadcast | null>(null);
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const [swipeState, setSwipeState] = useState<{ id: string; dx: number } | null>(null);
  const [callMode, setCallMode] = useState<"audio" | "video" | null>(null);
  const [unreadCount, setUnreadCount] = useState(0);
  const [lightbox, setLightbox] = useState<{ src: string; alt: string } | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const isNearBottomRef = useRef(true);
  const prevLatestKeyRef = useRef<string | null>(null);
  const lastTapRef = useRef<{ id: string; time: number } | null>(null);
  const touchStartRef = useRef<{ id: string; x: number; y: number } | null>(null);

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

  // Smart auto-scroll: only trigger when newest non-reaction message changes
  const latestMsg = displayMessages[displayMessages.length - 1];
  const latestKey = latestMsg ? (latestMsg.message_id ?? `${latestMsg.user_id}:${latestMsg.sent_at}`) : "";

  useEffect(() => {
    if (!latestKey) {
      prevLatestKeyRef.current = "";
      return;
    }
    const wasInitial = prevLatestKeyRef.current === null || prevLatestKeyRef.current === "";
    if (prevLatestKeyRef.current === latestKey) return;
    prevLatestKeyRef.current = latestKey;

    const sentByMe = latestMsg?.user_id === currentUserId;
    if (wasInitial || sentByMe || isNearBottomRef.current) {
      bottomRef.current?.scrollIntoView({ behavior: wasInitial ? "auto" : "smooth", block: "end" });
      setUnreadCount(0);
    } else {
      setUnreadCount((count) => count + 1);
    }
  }, [latestKey, latestMsg?.user_id, currentUserId]);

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

  const scrollToBottom = () => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
    setUnreadCount(0);
  };

  const handleListScroll = () => {
    const el = listRef.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
    isNearBottomRef.current = nearBottom;
    if (nearBottom && unreadCount > 0) setUnreadCount(0);
  };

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

  const handleUnsend = async (messageId?: string) => {
    if (!messageId) return;
    if (!window.confirm("Unsend this message for everyone?")) return;
    setUploadError("");
    const ok = await onUnsend(messageId);
    if (!ok) {
      setUploadError("Could not unsend message. Please try again.");
      return;
    }
    if (replyTo?.message_id === messageId) setReplyTo(null);
    if (openPickerFor === messageId) {
      setOpenPickerFor(null);
      setShowMoreEmojis(false);
    }
  };

  const uploadMedia = async (file?: File) => {
    if (!file) return;
    setUploadError("");
    if (!file.type.startsWith("image/") && !file.type.startsWith("video/")) {
      setUploadError("Choose an image or video file.");
      if (fileInputRef.current) fileInputRef.current.value = "";
      return;
    }
    if (file.size > 20 * 1024 * 1024) {
      setUploadError("Files must be 20 MB or smaller.");
      if (fileInputRef.current) fileInputRef.current.value = "";
      return;
    }

    setUploading(true);
    try {
      const result = await onUploadMedia(file);
      if ("error" in result) {
        setUploadError(result.error);
        return;
      }
      const sent = onSend({
        type: "media",
        content: result.filename,
        media_url: result.media_url,
        reply_to_id: replyTo?.message_id,
      });
      if (sent) setReplyTo(null);
      else setUploadError("Chat is reconnecting. Try uploading again in a moment.");
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  };

  return (
    <section className="glass-panel placeholder-panel" aria-labelledby="chat-room-title">
      <fieldset className="theme-options">
        <legend>Chat theme</legend>
        {THEMES.map((item) => (
          <label key={item.id}>
            <input
              type="radio"
              name="chat-theme"
              value={item.id}
              checked={theme === item.id}
              onChange={() => onChangeTheme(item.id)}
            />
            <span>{item.label}</span>
          </label>
        ))}
      </fieldset>

      <div className="section-heading">
        <div className="heading-title-wrap">
          <h2 id="chat-room-title">Group chat</h2>
          {connectionState !== "open" && (
            <span className="reconnect-pill" role="status">
              {connectionState === "connecting" ? "Connecting…" : "Reconnecting…"}
            </span>
          )}
        </div>
        <div className="chat-heading-actions">
          <button
            type="button"
            className={`call-pill-btn icon-only${callMode === "audio" ? " active" : ""}`}
            disabled={connectionState !== "open"}
            aria-label="Start voice call"
            title="Start voice call"
            onClick={() => setCallMode((m) => (m === "audio" ? null : "audio"))}
          >
            <svg viewBox="0 0 24 24" width="17" height="17" fill="currentColor" aria-hidden="true">
              <path d="M6.62 10.79a15.05 15.05 0 0 0 6.59 6.59l2.2-2.2a1 1 0 0 1 1.01-.24c1.12.37 2.33.57 3.58.57a1 1 0 0 1 1 1V20a1 1 0 0 1-1 1C10.61 21 3 13.39 3 4a1 1 0 0 1 1-1h3.5a1 1 0 0 1 1 1c0 1.25.2 2.46.57 3.58a1 1 0 0 1-.25 1.01l-2.2 2.2z" />
            </svg>
          </button>
          <button
            type="button"
            className={`call-pill-btn icon-only${callMode === "video" ? " active" : ""}`}
            disabled={connectionState !== "open"}
            aria-label="Start video call"
            title="Start video call"
            onClick={() => setCallMode((m) => (m === "video" ? null : "video"))}
          >
            <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <polygon points="23 7 16 12 23 17 23 7" />
              <rect x="1" y="5" width="15" height="14" rx="2" ry="2" />
            </svg>
          </button>
          {notificationPermission !== "unsupported" && (
            <button
              type="button"
              className={`call-pill-btn icon-only notify-btn${notificationPermission === "granted" ? " active" : ""}`}
              aria-label="Toggle notifications"
              title={notificationPermission === "granted" ? "Notifications enabled" : "Enable chat & call notifications"}
              onClick={() => { void onRequestNotifications(); }}
            >
              {notificationPermission === "granted" ? (
                <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9" />
                  <path d="M13.73 21a2 2 0 0 1-3.46 0" />
                </svg>
              ) : (
                <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M13.73 21a2 2 0 0 1-3.46 0" />
                  <path d="M18.63 13A17.89 17.89 0 0 1 18 8" />
                  <path d="M6.26 6.26A5.86 5.86 0 0 0 6 8c0 7-3 9-3 9h14" />
                  <path d="M18 8a6 6 0 0 0-9.33-5" />
                  <line x1="1" y1="1" x2="23" y2="23" />
                </svg>
              )}
            </button>
          )}
          <span className={`status-dot status-${connectionState}`} aria-label={`Connection ${connectionState}`} />
        </div>
      </div>

      <CallOverlay
        token={token}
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

      {isOwner && (
        <div className="owner-history-actions">
          <button
            className="ghost-button"
            type="button"
            onClick={async () => {
              if (!window.confirm("Delete all group chat history for everyone? This cannot be undone.")) return;
              setHistoryError("");
              if (!(await onClearHistory())) setHistoryError("Could not delete chat history. Please try again.");
            }}
          >
            Delete chat history
          </button>
          {historyError && <span className="error-message" role="alert">{historyError}</span>}
        </div>
      )}

      <div
        ref={listRef}
        className="message-list"
        aria-live="polite"
        onScroll={handleListScroll}
        onClick={() => {
          if (openPickerFor) {
            setOpenPickerFor(null);
            setShowMoreEmojis(false);
          }
        }}
      >
        {hasOlderMessages && (
          <div className="load-older-row">
            <button
              type="button"
              className="ghost-button load-older-btn"
              disabled={loadingOlder}
              onClick={() => { void onLoadOlder(); }}
            >
              {loadingOlder ? "Loading older messages…" : "↑ Load older messages"}
            </button>
          </div>
        )}

        {loadingHistory && displayMessages.length === 0 ? (
          <div className="skeleton-list" aria-busy="true" aria-label="Loading chat history">
            <div className="skeleton-bubble" />
            <div className="skeleton-bubble wide" />
            <div className="skeleton-bubble own" />
            <div className="skeleton-bubble" />
          </div>
        ) : !loadingHistory && displayMessages.length === 0 ? (
          <div className="empty-state chat-empty" role="status">
            <p className="empty-title">The room is quiet</p>
            <p className="muted">Drop a message, share a photo, or start a call to kick things off.</p>
          </div>
        ) : (
          displayMessages.map((message, index) => {
            const msgId = message.message_id;
            const prev = displayMessages[index - 1];
            const next = displayMessages[index + 1];
            const dateLabel = formatDateLabel(message.sent_at);
            const prevDateLabel = formatDateLabel(prev?.sent_at);
            const showDateDivider = Boolean(dateLabel && dateLabel !== prevDateLabel);

            if (message.type === "call_event") {
              const isVideo = message.content?.toLowerCase().includes("video");
              return (
                <Fragment key={msgId ?? `call-${index}`}>
                  {showDateDivider && (
                    <div className="date-divider" role="separator">
                      <span>{dateLabel}</span>
                    </div>
                  )}
                  <div className="call-event-row">
                    <span className="call-event-pill">
                      <span>{isVideo ? "📹" : "📞"}</span>
                      <span>{message.content}</span>
                      {message.sent_at && <time>{new Date(message.sent_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</time>}
                    </span>
                  </div>
                </Fragment>
              );
            }

            const isOwn = message.user_id === currentUserId;
            const isFirstInCluster = showDateDivider || !sameCluster(prev, message);
            const isLastInCluster = !sameCluster(message, next);
            const msgReactions = msgId ? reactionsByMessage.get(msgId) : undefined;
            const reactionEntries = msgReactions ? [...msgReactions.entries()] : [];
            const myReaction = msgId ? myReactionByMessage.get(msgId) : undefined;
            const pickerOpen = Boolean(msgId && openPickerFor === msgId);
            const quotedMessage = message.reply_to_id ? messagesById.get(message.reply_to_id) : undefined;
            const swipeDx = msgId && swipeState?.id === msgId ? swipeState.dx : 0;

            return (
              <Fragment key={msgId ?? `${message.user_id}-${index}`}>
                {showDateDivider && (
                  <div className="date-divider" role="separator">
                    <span>{dateLabel}</span>
                  </div>
                )}
                <MessageBubble
                  message={message}
                  index={index}
                  isOwn={isOwn}
                  canUnsend={isOwn || isOwner}
                  isFirstInCluster={isFirstInCluster}
                  isLastInCluster={isLastInCluster}
                  isHighlighted={Boolean(msgId && highlightedId === msgId)}
                  quotedMessage={quotedMessage}
                  reactionEntries={reactionEntries}
                  myReaction={myReaction}
                  pickerOpen={pickerOpen}
                  showMoreEmojis={showMoreEmojis}
                  swipeDx={swipeDx}
                  onTogglePicker={() => {
                    if (!msgId) return;
                    if (pickerOpen) {
                      setOpenPickerFor(null);
                      setShowMoreEmojis(false);
                    } else {
                      setOpenPickerFor(msgId);
                      setShowMoreEmojis(false);
                    }
                  }}
                  onToggleMoreEmojis={() => setShowMoreEmojis((open) => !open)}
                  onSendReaction={(emoji) => sendReaction(msgId, emoji)}
                  onSelectReply={() => selectReply(message)}
                  onUnsend={() => { void handleUnsend(msgId); }}
                  onJumpToMessage={jumpToMessage}
                  onOpenImage={(src, alt) => setLightbox({ src, alt })}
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
                />
              </Fragment>
            );
          })
        )}
        <div ref={bottomRef} aria-hidden="true" />
      </div>

      {unreadCount > 0 && (
        <div className="unread-pill-wrap">
          <button type="button" className="unread-pill" onClick={scrollToBottom}>
            ↓ {unreadCount} new {unreadCount === 1 ? "message" : "messages"}
          </button>
        </div>
      )}

      {serverError && <p className="error-message" role="alert">{serverError}</p>}
      {typingNames.length > 0 && (
        <div className="typing-pill" role="status">
          {typingNames.join(", ")} {typingNames.length === 1 ? "is" : "are"} typing…
        </div>
      )}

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
        <button className="send-button" type="submit" disabled={connectionState !== "open"} aria-label="Send message" title="Send message">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21.5 2.5 14.8 21a1 1 0 0 1-1.9.05l-3.4-7.3-7.3-3.4a1 1 0 0 1 .05-1.9l18.5-6.7a.6.6 0 0 1 .75.75ZM9.5 13.5l4.2 1.95 3.8-10.45L7.05 8.8 9 13l6-5.5-5.5 6Z" /></svg>
        </button>
        <input
          ref={fileInputRef}
          className="sr-only"
          type="file"
          accept="image/*,video/*"
          onChange={(event) => { void uploadMedia(event.target.files?.[0]); }}
        />
        <button className="media-button" type="button" disabled={connectionState !== "open" || uploading} onClick={() => fileInputRef.current?.click()} aria-label={uploading ? "Uploading media" : "Add photo or video"} title={uploading ? "Uploading…" : "Add photo or video"}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg>
        </button>
      </form>
      {uploading && <p className="uploading-pill" role="status">Uploading media…</p>}
      {uploadError && <p className="error-message" role="alert">{uploadError}</p>}
      <p className="muted media-note">Images and videos up to 20 MB are shared with the room.</p>

      {lightbox && (
        <MediaLightbox
          src={lightbox.src}
          alt={lightbox.alt}
          onClose={() => setLightbox(null)}
        />
      )}
    </section>
  );
}
