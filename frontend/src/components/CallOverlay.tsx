import { useCallback, useEffect, useRef, useState } from "react";
import type { CallParticipant, CallSignalEvent } from "../hooks/useChatWebSocket";

const ICE_SERVERS: RTCIceServer[] = [
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:stun1.l.google.com:19302" },
];

type RemotePeer = {
  userId: string;
  username: string;
  avatar: string;
  stream: MediaStream;
};

type CallOverlayProps = {
  currentUserId: string;
  currentUsername: string;
  currentAvatar: string;
  participants: CallParticipant[];
  activeMode: "audio" | "video" | null;
  onStartOrJoin: (mode: "audio" | "video") => void;
  onLeave: () => void;
  sendSignal: (payload: Record<string, unknown>) => boolean;
  setCallSignalListener: (listener: ((event: CallSignalEvent) => void) | null) => void;
};

function MediaTile({
  stream,
  name,
  avatar,
  muted = false,
  isLocal = false,
}: {
  stream: MediaStream | null;
  name: string;
  avatar: string;
  muted?: boolean;
  isLocal?: boolean;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [hasVideo, setHasVideo] = useState(false);

  useEffect(() => {
    const el = videoRef.current;
    if (!el || !stream) return;
    el.srcObject = stream;
    const checkTracks = () => {
      const videoTrack = stream.getVideoTracks()[0];
      setHasVideo(Boolean(videoTrack && videoTrack.enabled && videoTrack.readyState === "live"));
    };
    checkTracks();
    stream.addEventListener("addtrack", checkTracks);
    stream.addEventListener("removetrack", checkTracks);
    const interval = window.setInterval(checkTracks, 600);
    return () => {
      stream.removeEventListener("addtrack", checkTracks);
      stream.removeEventListener("removetrack", checkTracks);
      window.clearInterval(interval);
    };
  }, [stream]);

  return (
    <div className={`call-tile${hasVideo ? " has-video" : ""}`}>
      <video
        ref={videoRef}
        autoPlay
        playsInline
        muted={muted}
        className={`call-video${isLocal ? " mirrored" : ""}${hasVideo ? "" : " hidden-video"}`}
      />
      {!hasVideo && (
        <div className="call-avatar-wrap">
          <img className="call-avatar" src={avatar} alt={name} />
        </div>
      )}
      <span className="call-name">{name}{isLocal ? " (You)" : ""}</span>
    </div>
  );
}

export function CallOverlay({
  currentUserId,
  currentUsername,
  currentAvatar,
  participants,
  activeMode,
  onStartOrJoin,
  onLeave,
  sendSignal,
  setCallSignalListener,
}: CallOverlayProps) {
  const localStreamRef = useRef<MediaStream | null>(null);
  const peersRef = useRef<Map<string, RTCPeerConnection>>(new Map());
  const onLeaveRef = useRef(onLeave);
  const sendSignalRef = useRef(sendSignal);
  const setCallSignalListenerRef = useRef(setCallSignalListener);
  const participantsRef = useRef(participants);
  onLeaveRef.current = onLeave;
  sendSignalRef.current = sendSignal;
  setCallSignalListenerRef.current = setCallSignalListener;
  participantsRef.current = participants;

  const [localStream, setLocalStream] = useState<MediaStream | null>(null);
  const [remotes, setRemotes] = useState<RemotePeer[]>([]);
  const [micMuted, setMicMuted] = useState(false);
  const [camOff, setCamOff] = useState(false);
  const [callError, setCallError] = useState("");

  const cleanupCall = useCallback(() => {
    peersRef.current.forEach((pc) => pc.close());
    peersRef.current.clear();
    localStreamRef.current?.getTracks().forEach((track) => track.stop());
    localStreamRef.current = null;
    setLocalStream(null);
    setRemotes([]);
    setMicMuted(false);
    setCamOff(false);
  }, []);

  const createPeerConnection = useCallback((remoteUserId: string, remoteName: string, remoteAvatar: string) => {
    const existing = peersRef.current.get(remoteUserId);
    if (existing) return existing;

    const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    peersRef.current.set(remoteUserId, pc);

    localStreamRef.current?.getTracks().forEach((track) => {
      if (localStreamRef.current) pc.addTrack(track, localStreamRef.current);
    });

    pc.onicecandidate = (event) => {
      if (event.candidate) {
        sendSignalRef.current({
          type: "call_ice",
          to_user_id: remoteUserId,
          signal: event.candidate.toJSON(),
        });
      }
    };

    pc.ontrack = (event) => {
      const [remoteStream] = event.streams;
      if (!remoteStream) return;
      setRemotes((current) => {
        const next = current.filter((p) => p.userId !== remoteUserId);
        return [...next, { userId: remoteUserId, username: remoteName, avatar: remoteAvatar, stream: remoteStream }];
      });
    };

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === "failed" || pc.connectionState === "closed") {
        peersRef.current.delete(remoteUserId);
        setRemotes((current) => current.filter((p) => p.userId !== remoteUserId));
      }
    };

    return pc;
  }, []);

  useEffect(() => {
    if (!activeMode) {
      cleanupCall();
      setCallSignalListenerRef.current(null);
      return;
    }

    let cancelled = false;
    let joined = false;
    setCallError("");

    navigator.mediaDevices
      .getUserMedia({ audio: true, video: activeMode === "video" })
      .then((stream) => {
        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        localStreamRef.current = stream;
        setLocalStream(stream);
        setCamOff(activeMode !== "video");
        joined = true;
        sendSignalRef.current({ type: "call_join", content: activeMode });
      })
      .catch(() => {
        if (!cancelled) {
          setCallError("Microphone or camera permission was denied.");
          onLeaveRef.current();
        }
      });

    return () => {
      cancelled = true;
      if (joined) sendSignalRef.current({ type: "call_leave" });
      cleanupCall();
    };
  }, [activeMode, cleanupCall]);

  useEffect(() => {
    if (!activeMode) return;

    setCallSignalListenerRef.current(async (event) => {
      if (event.type === "call_state") {
        const list = event.participants ?? [];
        const activeIds = new Set(list.map((p) => p.user_id));

        // Remove peers who left
        for (const [peerId, pc] of peersRef.current.entries()) {
          if (!activeIds.has(peerId)) {
            pc.close();
            peersRef.current.delete(peerId);
            setRemotes((cur) => cur.filter((r) => r.userId !== peerId));
          }
        }

        // Initiate WebRTC offer to any other participant where our userId is smaller (avoids glare)
        if (!localStreamRef.current) return;
        for (const participant of list) {
          if (participant.user_id === currentUserId) continue;
          if (!peersRef.current.has(participant.user_id) && currentUserId < participant.user_id) {
            const pc = createPeerConnection(participant.user_id, participant.username, participant.avatar);
            try {
              const offer = await pc.createOffer();
              await pc.setLocalDescription(offer);
              sendSignalRef.current({
                type: "call_offer",
                to_user_id: participant.user_id,
                signal: offer,
              });
            } catch {
              setCallError("Could not negotiate call connection.");
            }
          }
        }
        return;
      }

      if (event.to_user_id !== currentUserId || !event.from_user_id || !event.signal) return;
      const peerInfo = participantsRef.current.find((p) => p.user_id === event.from_user_id);
      const pc = createPeerConnection(
        event.from_user_id,
        peerInfo?.username ?? event.from_username ?? "Member",
        peerInfo?.avatar ?? currentAvatar,
      );

      try {
        if (event.type === "call_offer") {
          await pc.setRemoteDescription(new RTCSessionDescription(event.signal as RTCSessionDescriptionInit));
          const answer = await pc.createAnswer();
          await pc.setLocalDescription(answer);
          sendSignalRef.current({
            type: "call_answer",
            to_user_id: event.from_user_id,
            signal: answer,
          });
        } else if (event.type === "call_answer") {
          await pc.setRemoteDescription(new RTCSessionDescription(event.signal as RTCSessionDescriptionInit));
        } else if (event.type === "call_ice") {
          await pc.addIceCandidate(new RTCIceCandidate(event.signal as RTCIceCandidateInit));
        }
      } catch {
        // Ignore transient ICE race errors during renegotiation
      }
    });

    return () => setCallSignalListenerRef.current(null);
  }, [activeMode, createPeerConnection, currentAvatar, currentUserId]);

  const toggleMic = () => {
    const audioTrack = localStreamRef.current?.getAudioTracks()[0];
    if (!audioTrack) return;
    audioTrack.enabled = !audioTrack.enabled;
    setMicMuted(!audioTrack.enabled);
  };

  const toggleCamera = () => {
    const videoTrack = localStreamRef.current?.getVideoTracks()[0];
    if (!videoTrack) {
      onStartOrJoin("video");
      return;
    }
    videoTrack.enabled = !videoTrack.enabled;
    setCamOff(!videoTrack.enabled);
  };

  const otherCallers = participants.filter((p) => p.user_id !== currentUserId);

  if (!activeMode) {
    if (otherCallers.length === 0 && !callError) return null;
    const callType = otherCallers.some((p) => p.mode === "video") ? "video" : "audio";
    return (
      <div className="call-banner" role="status">
        {callError ? (
          <span className="error-message">{callError}</span>
        ) : (
          <>
            <span>
              {callType === "video" ? "📹" : "📞"}{" "}
              <strong>{otherCallers.map((p) => p.username).join(", ")}</strong>{" "}
              {otherCallers.length === 1 ? "is" : "are"} in a live {callType === "video" ? "video" : "voice"} call
            </span>
            <div className="call-banner-actions">
              <button type="button" className="call-join-btn" onClick={() => onStartOrJoin("audio")}>
                Join Voice
              </button>
              <button type="button" className="call-join-btn video" onClick={() => onStartOrJoin("video")}>
                Join Video
              </button>
            </div>
          </>
        )}
      </div>
    );
  }

  return (
    <section className="call-panel" aria-label="Live group call">
      <div className="call-grid">
        <MediaTile
          stream={localStream}
          name={currentUsername}
          avatar={currentAvatar}
          muted
          isLocal
        />
        {remotes.map((peer) => (
          <MediaTile
            key={peer.userId}
            stream={peer.stream}
            name={peer.username}
            avatar={peer.avatar}
          />
        ))}
      </div>
      {remotes.length === 0 && (
        <p className="call-waiting">Waiting for friends to join the call…</p>
      )}
      <div className="call-controls">
        <button
          type="button"
          className={`call-ctrl-btn${micMuted ? " off" : ""}`}
          onClick={toggleMic}
          aria-label={micMuted ? "Unmute microphone" : "Mute microphone"}
          title={micMuted ? "Unmute" : "Mute"}
        >
          {micMuted ? "🔇" : "🎙️"}
        </button>
        <button
          type="button"
          className={`call-ctrl-btn${camOff ? " off" : ""}`}
          onClick={toggleCamera}
          aria-label={camOff ? "Turn camera on" : "Turn camera off"}
          title={camOff ? "Turn camera on" : "Turn camera off"}
        >
          {camOff ? (
            <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M16 16v1a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h2m5.66 0H14a2 2 0 0 1 2 2v3.34l1 1L23 7v10" />
              <line x1="1" y1="1" x2="23" y2="23" />
            </svg>
          ) : (
            <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <polygon points="23 7 16 12 23 17 23 7" />
              <rect x="1" y="5" width="15" height="14" rx="2" ry="2" />
            </svg>
          )}
        </button>
        <button
          type="button"
          className="call-ctrl-btn hangup"
          onClick={onLeave}
          aria-label="Leave call"
          title="Leave call"
        >
          <svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor" aria-hidden="true">
            <path d="M12 9c-1.6 0-3.15.25-4.6.72v3.1c0 .39-.23.74-.56.9-.98.49-1.87 1.12-2.66 1.85-.18.18-.43.28-.7.28-.28 0-.53-.11-.71-.29L.29 13.08a.956.956 0 0 1-.29-.7c0-.28.11-.53.29-.71C3.34 8.78 7.46 7 12 7s8.66 1.78 11.71 4.67c.18.18.29.43.29.71 0 .28-.11.53-.29.71l-2.48 2.48c-.18.18-.43.29-.71.29-.27 0-.52-.11-.7-.28a11.27 11.27 0 0 0-2.67-1.85.996.996 0 0 1-.56-.9v-3.1C15.15 9.25 13.6 9 12 9z" />
          </svg>
        </button>
      </div>
    </section>
  );
}
