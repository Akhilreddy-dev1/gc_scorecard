import { members } from "../config/membersConfig";
import type { ChatBroadcast } from "../hooks/useChatWebSocket";

export const QUICK_REACTIONS = ["❤️", "😂", "😮", "😢", "😡", "👍"];
export const MORE_REACTIONS = [
  "🔥", "😍", "🥰", "😭", "💀", "🙌", "👏", "💯",
  "🎉", "✨", "🤩", "😎", "🥳", "🤯", "🥺", "🙏",
  "🤝", "💪", "👀", "💅", "🫡", "🫶", "😈", "🤡",
  "🫠", "🤭", "🫣", "😤", "💔", "❤️‍🔥", "💕", "👑",
  "⭐", "⚡", "🍿", "🍕", "☕", "🏆", "👻", "💩",
];

const memberByName = new Map(members.map((m) => [m.name.toLowerCase(), m]));

export function previewText(message: ChatBroadcast): string {
  if (message.media_url?.startsWith("data:image/")) return "📷 Photo";
  if (message.media_url?.startsWith("data:video/")) return "🎥 Video";
  const text = message.content ?? message.type;
  return text.length > 72 ? `${text.slice(0, 72)}…` : text;
}

type ReactionEntry = [string, { users: string[]; includesMe: boolean }];

type MessageBubbleProps = {
  message: ChatBroadcast;
  index: number;
  isOwn: boolean;
  isFirstInCluster: boolean;
  isLastInCluster: boolean;
  isHighlighted: boolean;
  quotedMessage?: ChatBroadcast;
  reactionEntries: ReactionEntry[];
  myReaction?: string;
  pickerOpen: boolean;
  showMoreEmojis: boolean;
  swipeDx: number;
  onTogglePicker: () => void;
  onToggleMoreEmojis: () => void;
  onSendReaction: (emoji: string) => void;
  onSelectReply: () => void;
  onJumpToMessage: (messageId: string) => void;
  onOpenImage: (src: string, alt: string) => void;
  onTouchStart: (event: React.TouchEvent) => void;
  onTouchMove: (event: React.TouchEvent) => void;
  onTouchEnd: () => void;
};

export function MessageBubble({
  message,
  index,
  isOwn,
  isFirstInCluster,
  isLastInCluster,
  isHighlighted,
  quotedMessage,
  reactionEntries,
  myReaction,
  pickerOpen,
  showMoreEmojis,
  swipeDx,
  onTogglePicker,
  onToggleMoreEmojis,
  onSendReaction,
  onSelectReply,
  onJumpToMessage,
  onOpenImage,
  onTouchStart,
  onTouchMove,
  onTouchEnd,
}: MessageBubbleProps) {
  const msgId = message.message_id;
  const senderName = message.username ?? message.user_id.slice(0, 8);
  const senderMember = memberByName.get(senderName.toLowerCase());
  const formattedTime = message.sent_at
    ? new Date(message.sent_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : "";

  const clusterClass = `${isFirstInCluster ? " cluster-first" : ""}${isLastInCluster ? " cluster-last" : ""}`;

  return (
    <div
      id={msgId ? `msg-${msgId}` : undefined}
      className={`message-row${isOwn ? " is-own" : ""}${clusterClass}${isHighlighted ? " is-highlighted" : ""}`}
      onTouchStart={onTouchStart}
      onTouchMove={onTouchMove}
      onTouchEnd={onTouchEnd}
    >
      <div
        className="bubble-wrapper"
        style={swipeDx ? { transform: `translateX(${swipeDx}px)`, transition: "none" } : undefined}
      >
        {!isOwn && (
          <div className="sender-avatar-slot" aria-hidden="true">
            {isLastInCluster && (
              <span className="avatar-frame tiny">
                {senderMember ? (
                  <img className={`member-avatar crop-${senderMember.id}`} src={senderMember.avatar} alt="" />
                ) : (
                  <span className="avatar-monogram">{senderName.slice(0, 1)}</span>
                )}
              </span>
            )}
          </div>
        )}

        {swipeDx > 16 && <span className="swipe-reply-hint" aria-hidden="true">↩</span>}

        <article
          className={`chat-bubble${isOwn ? " own-bubble" : ""}${clusterClass}`}
          onDoubleClick={() => { if (message.type !== "reaction") onSendReaction("❤️"); }}
          title={message.type !== "reaction" ? "Swipe right to reply · Double-tap to ❤️" : undefined}
        >
          {(!isOwn && isFirstInCluster) && (
            <div className="bubble-meta">
              <strong>{senderName}</strong>
            </div>
          )}

          {message.reply_to_id && (
            <button
              type="button"
              className="quoted-reply"
              onClick={(event) => {
                event.stopPropagation();
                if (message.reply_to_id) onJumpToMessage(message.reply_to_id);
              }}
            >
              <span className="quoted-author">{quotedMessage?.username ?? "Original message"}</span>
              <span className="quoted-text">{quotedMessage ? previewText(quotedMessage) : "Message unavailable"}</span>
            </button>
          )}

          {message.media_url?.startsWith("data:image/") ? (
            <button
              type="button"
              className="media-preview-btn"
              aria-label="View shared photo full screen"
              onClick={(event) => {
                event.stopPropagation();
                onOpenImage(message.media_url!, message.content ?? "Shared image");
              }}
            >
              <img className="shared-media" src={message.media_url} alt={message.content ?? "Shared image"} />
            </button>
          ) : message.media_url?.startsWith("data:video/") ? (
            <video className="shared-media" src={message.media_url} controls aria-label={message.content ?? "Shared video"} />
          ) : (
            <p>{message.content ?? message.media_url ?? message.type}</p>
          )}

          {formattedTime && <time className="bubble-time">{formattedTime}</time>}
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
                onSelectReply();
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
                onTogglePicker();
              }}
            >
              ☺
            </button>
          </div>
        )}

        {pickerOpen && msgId && (
          <div
            className={`ig-reaction-popover${index < 2 ? " below" : ""}`}
            role="dialog"
            aria-label="Choose reaction"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="ig-quick-bar">
              {QUICK_REACTIONS.map((emoji) => (
                <button
                  key={emoji}
                  type="button"
                  className={`ig-emoji-btn${myReaction === emoji ? " selected" : ""}`}
                  aria-label={`React with ${emoji}`}
                  onClick={() => onSendReaction(emoji)}
                >
                  {emoji}
                </button>
              ))}
              <button
                type="button"
                className={`ig-emoji-btn ig-more-btn${showMoreEmojis ? " active" : ""}`}
                aria-label="More reactions"
                title="More emojis"
                onClick={onToggleMoreEmojis}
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
                    onClick={() => onSendReaction(emoji)}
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
        <div className={`reaction-pills${!isOwn ? " with-avatar-offset" : ""}`} aria-label="Message reactions">
          {reactionEntries.map(([emoji, info]) => (
            <button
              key={emoji}
              type="button"
              className={`reaction-pill${info.includesMe ? " is-mine" : ""}`}
              title={info.users.join(", ")}
              aria-label={`${emoji} ${info.users.length} (${info.users.join(", ")})`}
              onClick={(event) => {
                event.stopPropagation();
                onSendReaction(emoji);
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
}
