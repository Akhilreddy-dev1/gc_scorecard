import { useCallback, useEffect, useRef, useState } from "react";
import { apiBaseUrl, backendIsConfigured, websocketBaseUrl } from "../config/api";

export type ChatEventType = "text" | "reaction" | "media" | "typing_start" | "typing_stop" | "call_event";
export type ChatEvent = {
  type: ChatEventType;
  user_id: string;
  content?: string;
  message_id?: string;
  reply_to_id?: string;
  media_url?: string;
};
export type LiveScore = { user_id: string; username: string; points: number };
export type ChatBroadcast = ChatEvent & {
  username?: string;
  sent_at?: string;
  target_message_id?: string | null;
  reply_to_id?: string | null;
  points_awarded?: number;
  total_points?: number;
  live_scores?: LiveScore[];
};
export type CallParticipant = {
  user_id: string;
  username: string;
  avatar: string;
  mode: "audio" | "video";
};
export type CallSignalEvent = {
  type: "call_state" | "call_offer" | "call_answer" | "call_ice";
  participants?: CallParticipant[];
  joined_user_id?: string;
  left_user_id?: string;
  from_user_id?: string;
  from_username?: string;
  to_user_id?: string;
  signal?: RTCSessionDescriptionInit | RTCIceCandidateInit;
};
type ConnectionState = "connecting" | "open" | "closed" | "error";

const PAGE_LIMIT = 60;

function mergeSortedMessages(existing: ChatBroadcast[], incoming: ChatBroadcast[]): ChatBroadcast[] {
  const all = new Map<string, ChatBroadcast>();
  [...incoming, ...existing].forEach((item) => {
    all.set(item.message_id ?? `${item.user_id}:${item.sent_at}:${item.type}`, item);
  });
  return [...all.values()].sort((a, b) => (a.sent_at ?? "").localeCompare(b.sent_at ?? ""));
}

function playChime(isCall: boolean) {
  try {
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const beep = (startOffset: number, freq: number, duration: number) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.001, ctx.currentTime + startOffset);
      gain.gain.exponentialRampToValueAtTime(0.12, ctx.currentTime + startOffset + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + startOffset + duration);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(ctx.currentTime + startOffset);
      osc.stop(ctx.currentTime + startOffset + duration);
    };
    if (isCall) {
      beep(0, 660, 0.16);
      beep(0.2, 880, 0.22);
    } else {
      beep(0, 587, 0.12);
    }
    window.setTimeout(() => { ctx.close().catch(() => {}); }, 700);
  } catch {
    // Ignore audio context autoplay restrictions
  }
}

function showBrowserNotification(title: string, body: string) {
  try {
    if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
    const n = new Notification(title, { body, icon: "/avatars/akhil.jpg" });
    n.onclick = () => {
      window.focus();
      n.close();
    };
  } catch {
    // Ignore unsupported notification environments
  }
}

export function useChatWebSocket(groupId: string, userId: string, token = "") {
  const socketRef = useRef<WebSocket | null>(null);
  const signalListenerRef = useRef<((event: CallSignalEvent) => void) | null>(null);
  const [messages, setMessages] = useState<ChatBroadcast[]>([]);
  const [scores, setScores] = useState<LiveScore[]>([]);
  const [serverError, setServerError] = useState("");
  const [connectionState, setConnectionState] = useState<ConnectionState>("closed");
  const [typingNames, setTypingNames] = useState<string[]>([]);
  const [callParticipants, setCallParticipants] = useState<CallParticipant[]>([]);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [hasOlderMessages, setHasOlderMessages] = useState(false);
  const [notificationPermission, setNotificationPermission] = useState<NotificationPermission | "unsupported">(() =>
    typeof Notification === "undefined" ? "unsupported" : Notification.permission,
  );

  useEffect(() => {
    if (!groupId || !userId) return;
    let active = true;
    let retryTimer: number | undefined;
    let retryCount = 0;

    if (!backendIsConfigured) {
      setConnectionState("error");
      setServerError("Backend is not connected. Set VITE_API_URL and VITE_WS_URL in the frontend deployment, then redeploy.");
      return () => { active = false; };
    }

    const connect = () => {
      if (!active) return;
      setConnectionState("connecting");
      const socket = new WebSocket(`${websocketBaseUrl}/ws/groups/${groupId}?token=${encodeURIComponent(token)}`);
      socketRef.current = socket;

      socket.onopen = () => {
        retryCount = 0;
        setConnectionState("open");
        setServerError("");
      };
      socket.onerror = () => {
        setConnectionState("error");
        setServerError("Live chat could not connect. Check the backend deployment, VITE_API_URL, VITE_WS_URL, and WebSocket support.");
      };
      socket.onclose = () => {
        if (!active) return;
        setConnectionState("closed");
        retryCount += 1;
        const delay = Math.min(1000 * 2 ** (retryCount - 1), 15000);
        retryTimer = window.setTimeout(connect, delay);
      };
      socket.onmessage = (message) => {
        try {
          const event = JSON.parse(message.data) as Omit<ChatBroadcast, "type"> & Omit<CallSignalEvent, "type"> & {
            type: ChatEventType | "history_cleared" | "reaction_removed" | "message_deleted" | CallSignalEvent["type"];
            error?: string;
          };
          if (event.error) { setServerError(event.error); return; }
          setServerError("");
          if (event.type === "history_cleared") {
            setMessages([]);
            setHasOlderMessages(false);
            return;
          }
          if (event.type === "message_deleted" && event.message_id) {
            setMessages((current) => current.filter(
              (item) => item.message_id !== event.message_id && item.target_message_id !== event.message_id,
            ));
            if (event.live_scores) setScores(event.live_scores);
            return;
          }
          if (event.type === "call_state") {
            setCallParticipants(event.participants ?? []);
            signalListenerRef.current?.(event as CallSignalEvent);
            return;
          }
          if (event.type === "call_offer" || event.type === "call_answer" || event.type === "call_ice") {
            signalListenerRef.current?.(event as CallSignalEvent);
            return;
          }
          if (event.type === "typing_start" || event.type === "typing_stop") {
            setTypingNames((current) => event.type === "typing_start" ? [...new Set([...current, event.username ?? "A member"])] : current.filter((n) => n !== event.username));
            return;
          }
          if (event.type === "reaction_removed") {
            setMessages((current) => current.filter(
              (item) => !(item.type === "reaction" && item.user_id === event.user_id && item.target_message_id === event.target_message_id),
            ));
            if (event.live_scores) setScores(event.live_scores);
            return;
          }
          const broadcast = event as ChatBroadcast;
          if (broadcast.type === "reaction" && broadcast.target_message_id) {
            setMessages((current) => {
              const filtered = current.filter(
                (item) => !(item.type === "reaction" && item.user_id === broadcast.user_id && item.target_message_id === broadcast.target_message_id),
              );
              return [...filtered, broadcast];
            });
          } else {
            setMessages((current) => [...current, broadcast]);
            if (broadcast.user_id !== userId && (broadcast.type === "text" || broadcast.type === "media" || broadcast.type === "call_event")) {
              const isCall = broadcast.type === "call_event";
              playChime(isCall);
              if (document.hidden || isCall) {
                const sender = broadcast.username ?? "The Unfiltered Hoomans";
                const body = broadcast.type === "media"
                  ? "Sent a photo/video"
                  : (broadcast.content ?? "New update");
                showBrowserNotification(isCall ? "The Unfiltered Hoomans" : sender, body);
              }
            }
          }
          if (broadcast.live_scores) setScores(broadcast.live_scores);
        } catch {
          setServerError("The server sent an unreadable live chat update.");
        }
      };
    };

    fetch(`${apiBaseUrl}/api/groups/${groupId}/scores`, { headers: { Authorization: `Bearer ${token}` } })
      .then((response) => {
        if (!response.ok) throw new Error("Unable to load scores");
        return response.json() as Promise<LiveScore[]>;
      })
      .then((initialScores) => { if (active) setScores(initialScores); })
      .catch(() => { if (active) setScores([]); });

    setLoadingHistory(true);
    fetch(`${apiBaseUrl}/api/groups/${groupId}/messages?limit=${PAGE_LIMIT}`, {
      headers: { Authorization: `Bearer ${token}` },
    })
      .then((response) => (response.ok ? (response.json() as Promise<ChatBroadcast[]>) : []))
      .then((history) => {
        if (!active) return;
        const nonReactions = history.filter((item) => item.type !== "reaction").length;
        setHasOlderMessages(nonReactions >= PAGE_LIMIT);
        setMessages((current) => mergeSortedMessages(current, history));
      })
      .catch(() => { if (active) setServerError("Could not load saved chat history."); })
      .finally(() => { if (active) setLoadingHistory(false); });

    connect();
    return () => {
      active = false;
      if (retryTimer !== undefined) window.clearTimeout(retryTimer);
      socketRef.current?.close();
      socketRef.current = null;
    };
  }, [groupId, userId, token]);

  const loadOlderMessages = useCallback(async () => {
    if (!groupId || loadingOlder || !hasOlderMessages) return;
    const oldestNonReaction = messages.find((m) => m.type !== "reaction" && m.sent_at);
    if (!oldestNonReaction?.sent_at) {
      setHasOlderMessages(false);
      return;
    }
    setLoadingOlder(true);
    try {
      const url = `${apiBaseUrl}/api/groups/${groupId}/messages?limit=${PAGE_LIMIT}&before=${encodeURIComponent(oldestNonReaction.sent_at)}`;
      const response = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
      if (!response.ok) return;
      const older = (await response.json()) as ChatBroadcast[];
      const nonReactions = older.filter((item) => item.type !== "reaction").length;
      setHasOlderMessages(nonReactions >= PAGE_LIMIT);
      if (older.length > 0) {
        setMessages((current) => mergeSortedMessages(current, older));
      }
    } finally {
      setLoadingOlder(false);
    }
  }, [groupId, hasOlderMessages, loadingOlder, messages, token]);

  const sendEvent = useCallback((event: Omit<ChatEvent, "user_id">) => {
    if (socketRef.current?.readyState !== WebSocket.OPEN) return false;
    socketRef.current.send(JSON.stringify({ ...event, user_id: userId }));
    return true;
  }, [userId]);

  const sendTyping = useCallback((typing: boolean) => {
    if (socketRef.current?.readyState === WebSocket.OPEN) socketRef.current.send(JSON.stringify({ type: typing ? "typing_start" : "typing_stop", user_id: userId }));
  }, [userId]);

  const sendSignal = useCallback((payload: Record<string, unknown>) => {
    if (socketRef.current?.readyState !== WebSocket.OPEN) return false;
    socketRef.current.send(JSON.stringify({ ...payload, user_id: userId }));
    return true;
  }, [userId]);

  const setCallSignalListener = useCallback((listener: ((event: CallSignalEvent) => void) | null) => {
    signalListenerRef.current = listener;
  }, []);

  const clearHistory = useCallback(async () => {
    const response = await fetch(`${apiBaseUrl}/api/groups/${groupId}/messages`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}` },
    }).catch(() => null);
    if (!response?.ok) return false;
    setMessages([]);
    setHasOlderMessages(false);
    return true;
  }, [groupId, token]);

  const unsendMessage = useCallback(async (messageId: string) => {
    if (!groupId || !messageId) return false;
    const response = await fetch(`${apiBaseUrl}/api/groups/${groupId}/messages/${messageId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}` },
    }).catch(() => null);
    if (!response?.ok) return false;
    setMessages((current) => current.filter(
      (item) => item.message_id !== messageId && item.target_message_id !== messageId,
    ));
    return true;
  }, [groupId, token]);

  const uploadMediaFile = useCallback(async (file: File): Promise<{ media_url: string; filename: string } | { error: string }> => {
    if (!groupId) return { error: "Not connected to a group." };
    try {
      const response = await fetch(`${apiBaseUrl}/api/groups/${groupId}/media`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": file.type || "application/octet-stream",
          "X-File-Name": encodeURIComponent(file.name),
        },
        body: file,
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) {
        return { error: typeof body.detail === "string" ? body.detail : `Upload failed (${response.status}).` };
      }
      return { media_url: String(body.media_url), filename: String(body.filename ?? file.name) };
    } catch {
      return { error: "Could not upload media. Check your connection and try again." };
    }
  }, [groupId, token]);

  const requestNotifications = useCallback(async () => {
    if (typeof Notification === "undefined") {
      setNotificationPermission("unsupported");
      return "unsupported" as const;
    }
    const result = await Notification.requestPermission();
    setNotificationPermission(result);
    return result;
  }, []);

  return {
    messages,
    scores,
    serverError,
    connectionState,
    loadingHistory,
    loadingOlder,
    hasOlderMessages,
    loadOlderMessages,
    sendEvent,
    sendTyping,
    typingNames,
    clearHistory,
    unsendMessage,
    uploadMediaFile,
    callParticipants,
    sendSignal,
    setCallSignalListener,
    notificationPermission,
    requestNotifications,
  };
}
