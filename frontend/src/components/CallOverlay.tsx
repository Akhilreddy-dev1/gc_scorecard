import { useCallback, useEffect, useRef, useState } from "react";
import { apiBaseUrl } from "../config/api";
import type { CallParticipant, CallSignalEvent } from "../hooks/useChatWebSocket";

const DEFAULT_ICE_SERVERS: RTCIceServer[] = [
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:stun1.l.google.com:19302" },
  { urls: "stun:stun.cloudflare.com:3478" },
];

type RemotePeer = {
  userId: string;
  username: string;
  avatar: string;
  stream: MediaStream;
  trackVersion: number;
  status: string;
};

type CallOverlayProps = {
  token: string;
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
  trackVersion = 0,
  name,
  avatar,
  muted = false,
  isLocal = false,
  status,
}: {
  stream: MediaStream | null;
  trackVersion?: number;
  name: string;
  avatar: string;
  muted?: boolean;
  isLocal?: boolean;
  status?: string;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const audioRef = useRef<HTMLAudioElement>(null);
  const [hasVideo, setHasVideo] = useState(false);

  useEffect(() => {
    if (!stream) {
      setHasVideo(false);
      return;
    }

    const updateTracks = () => {
      const videoTrack = stream.getVideoTracks().find((t) => t.readyState === "live" && t.enabled);
      setHasVideo(Boolean(videoTrack));

      if (videoRef.current) {
        if (videoRef.current.srcObject !== stream) {
          videoRef.current.srcObject = stream;
        }
        videoRef.current.play().catch(() => {});
      }
      if (!muted && audioRef.current) {
        if (audioRef.current.srcObject !== stream) {
          audioRef.current.srcObject = stream;
        }
        audioRef.current.play().catch(() => {});
      }
    };

    updateTracks();
    stream.addEventListener("addtrack", updateTracks);
    stream.addEventListener("removetrack", updateTracks);
    const timer = window.setInterval(updateTracks, 500);
    return () => {
      stream.removeEventListener("addtrack", updateTracks);
      stream.removeEventListener("removetrack", updateTracks);
      window.clearInterval(timer);
    };
  }, [stream, trackVersion, muted]);

  return (
    <div className={`call-tile${hasVideo ? " has-video" : ""}`}>
      <video
        ref={videoRef}
        autoPlay
        playsInline
        muted
        className={`call-video${isLocal ? " mirrored" : ""}${hasVideo ? "" : " hidden-video"}`}
      />
      {!muted && <audio ref={audioRef} autoPlay playsInline />}
      {!hasVideo && (
        <div className="call-avatar-wrap">
          <img className="call-avatar" src={avatar} alt={name} />
        </div>
      )}
      <span className="call-name">
        {name}{isLocal ? " (You)" : ""}{status && status !== "connected" && status !== "completed" ? ` · ${status}` : ""}
      </span>
    </div>
  );
}

export function CallOverlay({
  token,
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
  const remoteStreamsRef = useRef<Map<string, MediaStream>>(new Map());
  const pendingIceRef = useRef<Map<string, RTCIceCandidateInit[]>>(new Map());
  const iceServersRef = useRef<RTCIceServer[]>(DEFAULT_ICE_SERVERS);

  useEffect(() => {
    if (!token) return;
    fetch(`${apiBaseUrl}/api/rtc/ice-servers`, {
      headers: { Authorization: `Bearer ${token}` },
    })
      .then((r) => (r.ok ? (r.json() as Promise<RTCIceServer[]>) : DEFAULT_ICE_SERVERS))
      .then((servers) => {
        if (Array.isArray(servers) && servers.length > 0) iceServersRef.current = servers;
      })
      .catch(() => {});
  }, [token]);

  const onLeaveRef = useRef(onLeave);
  const sendSignalRef = useRef(sendSignal);
  const setCallSignalListenerRef = useRef(setCallSignalListener);
  const participantsRef = useRef(participants);
  onLeaveRef.current = onLeave;
  sendSignalRef.current = sendSignal;
  setCallSignalListenerRef.current = setCallSignalListener;
  participantsRef.current = participants;

  const [localStream, setLocalStream] = useState<MediaStream | null>(null);
  const [localTrackVersion, setLocalTrackVersion] = useState(0);
  const [remotes, setRemotes] = useState<RemotePeer[]>([]);
  const [micMuted, setMicMuted] = useState(false);
  const [camOff, setCamOff] = useState(false);
  const [callError, setCallError] = useState("");

  const cleanupCall = useCallback(() => {
    peersRef.current.forEach((pc) => pc.close());
    peersRef.current.clear();
    remoteStreamsRef.current.clear();
    pendingIceRef.current.clear();
    localStreamRef.current?.getTracks().forEach((track) => track.stop());
    localStreamRef.current = null;
    setLocalStream(null);
    setRemotes([]);
    setMicMuted(false);
    setCamOff(false);
  }, []);

  const flushPendingIce = useCallback(async (remoteUserId: string, pc: RTCPeerConnection) => {
    const queued = pendingIceRef.current.get(remoteUserId);
    if (!queued || queued.length === 0) return;
    pendingIceRef.current.delete(remoteUserId);
    for (const candidate of queued) {
      try {
        await pc.addIceCandidate(new RTCIceCandidate(candidate));
      } catch {
        // Ignore stale candidate
      }
    }
  }, []);

  const createPeerConnection = useCallback((remoteUserId: string, remoteName: string, remoteAvatar: string) => {
    const existing = peersRef.current.get(remoteUserId);
    if (existing) return existing;

    const pc = new RTCPeerConnection({ iceServers: iceServersRef.current });
    peersRef.current.set(remoteUserId, pc);

    let remoteStream = remoteStreamsRef.current.get(remoteUserId);
    if (!remoteStream) {
      remoteStream = new MediaStream();
      remoteStreamsRef.current.set(remoteUserId, remoteStream);
    }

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
      const targetStream = remoteStreamsRef.current.get(remoteUserId) ?? new MediaStream();
      remoteStreamsRef.current.set(remoteUserId, targetStream);
      if (event.streams[0]) {
        event.streams[0].getTracks().forEach((t) => {
          if (!targetStream.getTracks().some((existingTrack) => existingTrack.id === t.id)) {
            targetStream.addTrack(t);
          }
        });
      } else if (!targetStream.getTracks().some((existingTrack) => existingTrack.id === event.track.id)) {
        targetStream.addTrack(event.track);
      }

      setRemotes((current) => {
        const prev = current.find((p) => p.userId === remoteUserId);
        const next = current.filter((p) => p.userId !== remoteUserId);
        return [
          ...next,
          {
            userId: remoteUserId,
            username: remoteName,
            avatar: remoteAvatar,
            stream: targetStream,
            trackVersion: (prev?.trackVersion ?? 0) + 1,
            status: pc.connectionState,
          },
        ];
      });
    };

    const syncState = () => {
      const state = pc.iceConnectionState === "connected" || pc.iceConnectionState === "completed"
        ? "connected"
        : pc.connectionState;
      if (state === "failed" || state === "closed") {
        peersRef.current.delete(remoteUserId);
        remoteStreamsRef.current.delete(remoteUserId);
        pendingIceRef.current.delete(remoteUserId);
        setRemotes((current) => current.filter((p) => p.userId !== remoteUserId));
      } else {
        setRemotes((current) =>
          current.map((p) => (p.userId === remoteUserId ? { ...p, status: state } : p)),
        );
      }
    };
    pc.onconnectionstatechange = syncState;
    pc.oniceconnectionstatechange = syncState;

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

    const startMedia = async () => {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
          video: activeMode === "video" ? { facingMode: "user" } : false,
        });
        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        localStreamRef.current = stream;
        setLocalStream(stream);
        setLocalTrackVersion((v) => v + 1);
        setCamOff(activeMode !== "video");
        joined = true;
        sendSignalRef.current({ type: "call_join", content: activeMode });
      } catch (err) {
        if (!cancelled) {
          const msg = err instanceof DOMException && err.name === "NotFoundError"
            ? "No microphone or camera found on this device."
            : "Microphone or camera permission was denied. Allow access in your browser bar and try again.";
          setCallError(msg);
          onLeaveRef.current();
        }
      }
    };

    void startMedia();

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

        for (const [peerId, pc] of peersRef.current.entries()) {
          if (!activeIds.has(peerId)) {
            pc.close();
            peersRef.current.delete(peerId);
            remoteStreamsRef.current.delete(peerId);
            pendingIceRef.current.delete(peerId);
            setRemotes((cur) => cur.filter((r) => r.userId !== peerId));
          }
        }

        if (!localStreamRef.current) return;
        for (const participant of list) {
          if (participant.user_id === currentUserId) continue;
          if (!peersRef.current.has(participant.user_id) && currentUserId < participant.user_id) {
            const pc = createPeerConnection(participant.user_id, participant.username, participant.avatar);
            try {
              const offer = await pc.createOffer({
                offerToReceiveAudio: true,
                offerToReceiveVideo: true,
              });
              await pc.setLocalDescription(offer);
              sendSignalRef.current({
                type: "call_offer",
                to_user_id: participant.user_id,
                signal: { type: offer.type, sdp: offer.sdp },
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
          await flushPendingIce(event.from_user_id, pc);
          const answer = await pc.createAnswer();
          await pc.setLocalDescription(answer);
          sendSignalRef.current({
            type: "call_answer",
            to_user_id: event.from_user_id,
            signal: { type: answer.type, sdp: answer.sdp },
          });
        } else if (event.type === "call_answer") {
          await pc.setRemoteDescription(new RTCSessionDescription(event.signal as RTCSessionDescriptionInit));
          await flushPendingIce(event.from_user_id, pc);
        } else if (event.type === "call_ice") {
          const candidate = event.signal as RTCIceCandidateInit;
          if (pc.remoteDescription && pc.remoteDescription.type) {
            await pc.addIceCandidate(new RTCIceCandidate(candidate));
          } else {
            const q = pendingIceRef.current.get(event.from_user_id) ?? [];
            q.push(candidate);
            pendingIceRef.current.set(event.from_user_id, q);
          }
        }
      } catch {
        // Ignore transient WebRTC negotiation races
      }
    });

    return () => setCallSignalListenerRef.current(null);
  }, [activeMode, createPeerConnection, currentAvatar, currentUserId, flushPendingIce]);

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
    setLocalTrackVersion((v) => v + 1);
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
          trackVersion={localTrackVersion}
          name={currentUsername}
          avatar={currentAvatar}
          muted
          isLocal
        />
        {remotes.map((peer) => (
          <MediaTile
            key={peer.userId}
            stream={peer.stream}
            trackVersion={peer.trackVersion}
            name={peer.username}
            avatar={peer.avatar}
            status={peer.status}
          />
        ))}
      </div>
      {callError && <p className="error-message" role="alert">{callError}</p>}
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
