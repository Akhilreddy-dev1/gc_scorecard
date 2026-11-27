import { useEffect, useState, type FormEvent } from "react";
import { ChatRoom, type ChatTheme } from "./components/ChatRoom";
import { GroupPhotoBackdrop } from "./components/GroupPhotoBackdrop";
import { Leaderboard } from "./components/Leaderboard";
import { RulesModal } from "./components/RulesModal";
import { ScorecardDrawer } from "./components/ScorecardDrawer";
import { members, type GroupMember } from "./config/membersConfig";
import { RESULTS_UNLOCK_DATE } from "./config/releaseConfig";
import { apiBaseUrl, backendIsConfigured } from "./config/api";
import { useChatWebSocket } from "./hooks/useChatWebSocket";

type Session = { user_id: string; username: string; group_id: string; group_name: string; access_token: string; member: GroupMember };

function readSession(): Session | null {
  try {
    const raw = localStorage.getItem("gc-scorecard-private-session");
    return raw ? (JSON.parse(raw) as Session) : null;
  } catch {
    return null;
  }
}

function readTheme(): ChatTheme {
  try {
    const raw = localStorage.getItem("gc-scorecard-chat-theme");
    if (raw === "garnet" || raw === "pine" || raw === "turquoise" || raw === "onyx") return raw;
    return "onyx";
  } catch {
    return "onyx";
  }
}

function PhotoAvatar({ member, onError, small = false }: { member: GroupMember; onError?: () => void; small?: boolean }) {
  const [failed, setFailed] = useState(false);
  return (
    <span className={`avatar-frame${small ? " small" : ""}`}>
      {failed ? (
        <span className="avatar-monogram">{member.name.slice(0, 1)}</span>
      ) : (
        <img
          className={`member-avatar crop-${member.id}`}
          src={member.avatar}
          alt={member.name}
          onError={() => {
            setFailed(true);
            onError?.();
          }}
        />
      )}
    </span>
  );
}

function EyeIcon({ visible }: { visible: boolean }) {
  return visible ? (
    <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94" />
      <path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19" />
      <line x1="1" y1="1" x2="23" y2="23" />
    </svg>
  ) : (
    <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  );
}

function ChangePasswordModal({ member, onClose }: { member: GroupMember; onClose: () => void }) {
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showCurrent, setShowCurrent] = useState(false);
  const [showNew, setShowNew] = useState(false);
  const [showConfirm, setShowConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setError("");
    setSuccess("");
    if (newPassword.trim().length < 4) {
      setError("New password must be at least 4 characters.");
      return;
    }
    if (newPassword !== confirmPassword) {
      setError("New password and confirmation do not match.");
      return;
    }
    setBusy(true);
    try {
      if (!backendIsConfigured) throw new Error("Backend is not connected.");
      const response = await fetch(`${apiBaseUrl}/api/auth/change-password`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          member_id: member.id,
          current_password: currentPassword,
          new_password: newPassword,
        }),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.detail ?? `Could not change password (${response.status})`);
      setSuccess("Password updated!");
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");
    } catch (e) {
      setError(e instanceof TypeError ? "Could not reach the backend." : e instanceof Error ? e.message : "Could not change password");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="pw-modal-title" onClick={onClose}>
      <form className="glass-panel password-modal" onSubmit={submit} onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2 id="pw-modal-title">Change password</h2>
          <button type="button" className="reply-bar-close" aria-label="Close" onClick={onClose}>×</button>
        </div>
        <div className="modal-input-row">
          <label className="sr-only" htmlFor="pw-current">Original password</label>
          <input
            id="pw-current"
            type={showCurrent ? "text" : "password"}
            required
            autoFocus
            autoComplete="current-password"
            placeholder="Original password"
            value={currentPassword}
            onChange={(e) => setCurrentPassword(e.target.value)}
          />
          <button type="button" className="modal-eye-btn" onClick={() => setShowCurrent((v) => !v)} aria-label={showCurrent ? "Hide original password" : "Show original password"}>
            <EyeIcon visible={showCurrent} />
          </button>
        </div>
        <div className="modal-input-row">
          <label className="sr-only" htmlFor="pw-new">New password</label>
          <input
            id="pw-new"
            type={showNew ? "text" : "password"}
            required
            minLength={4}
            autoComplete="new-password"
            placeholder="New password (min 4 chars)"
            value={newPassword}
            onChange={(e) => setNewPassword(e.target.value)}
          />
          <button type="button" className="modal-eye-btn" onClick={() => setShowNew((v) => !v)} aria-label={showNew ? "Hide new password" : "Show new password"}>
            <EyeIcon visible={showNew} />
          </button>
        </div>
        <div className="modal-input-row">
          <label className="sr-only" htmlFor="pw-confirm">Confirm new password</label>
          <input
            id="pw-confirm"
            type={showConfirm ? "text" : "password"}
            required
            minLength={4}
            autoComplete="new-password"
            placeholder="Confirm new password"
            value={confirmPassword}
            onChange={(e) => setConfirmPassword(e.target.value)}
          />
          <button type="button" className="modal-eye-btn" onClick={() => setShowConfirm((v) => !v)} aria-label={showConfirm ? "Hide confirm password" : "Show confirm password"}>
            <EyeIcon visible={showConfirm} />
          </button>
        </div>
        {error && <p className="error-message" role="alert">{error}</p>}
        {success && <p className="success-message" role="status">{success}</p>}
        <div className="modal-actions">
          <button type="button" className="ghost-button" onClick={onClose}>Close</button>
          <button type="submit" className="modal-submit-btn" disabled={busy || !currentPassword || !newPassword || !confirmPassword}>
            {busy ? "Saving…" : "Update password"}
          </button>
        </div>
      </form>
    </div>
  );
}

export default function App() {
  const [session, setSession] = useState<Session | null>(readSession);
  const [theme, setTheme] = useState<ChatTheme>(readTheme);
  const [page, setPage] = useState<"landing" | "login">("landing");
  const [selected, setSelected] = useState<GroupMember | null>(null);
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(Date.now());
  const [passwordModalMember, setPasswordModalMember] = useState<GroupMember | null>(null);
  const [scorecardOpen, setScorecardOpen] = useState(false);

  const chat = useChatWebSocket(session?.group_id ?? "", session?.user_id ?? "", session?.access_token ?? "");
  const isScorecardRoute = window.location.pathname === "/scorecard";
  const unlocked = Boolean(session?.member.role === "owner" || now >= RESULTS_UNLOCK_DATE.getTime());

  useEffect(() => {
    if ((!isScorecardRoute && !scorecardOpen) || unlocked) return;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [isScorecardRoute, scorecardOpen, unlocked]);

  const handleChangeTheme = (nextTheme: ChatTheme) => {
    setTheme(nextTheme);
    try {
      localStorage.setItem("gc-scorecard-chat-theme", nextTheme);
    } catch {
      // Ignore storage quota errors
    }
  };

  async function login(event: FormEvent) {
    event.preventDefault();
    if (!selected) return;
    setBusy(true);
    setError("");
    try {
      if (!backendIsConfigured) throw new Error("Backend is not connected. Set VITE_API_URL in the frontend deployment and redeploy.");
      const response = await fetch(`${apiBaseUrl}/api/auth/verify`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ member_id: selected.id, password }),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.detail ?? `Backend login failed (${response.status})`);
      const next: Session = { ...body, member: selected };
      localStorage.setItem("gc-scorecard-private-session", JSON.stringify(next));
      setSession(next);
      setPassword("");
    } catch (e) {
      setError(e instanceof TypeError ? "Could not reach the backend. Check VITE_API_URL and the backend service status." : e instanceof Error ? e.message : "Could not sign in");
    } finally {
      setBusy(false);
    }
  }

  function lock() {
    localStorage.removeItem("gc-scorecard-private-session");
    setSession(null);
    setSelected(null);
    setPassword("");
    setScorecardOpen(false);
    setPage("login");
  }

  const countdown = Math.max(0, RESULTS_UNLOCK_DATE.getTime() - now);
  const timeParts = [
    Math.floor(countdown / 86400000),
    Math.floor(countdown / 3600000) % 24,
    Math.floor(countdown / 60000) % 60,
    Math.floor(countdown / 1000) % 60,
  ];
  const unlockDateText = RESULTS_UNLOCK_DATE.toLocaleString(undefined, { dateStyle: "full", timeStyle: "short" });

  if (isScorecardRoute) {
    return (
      <main className="app-shell scorecard-page" data-theme={theme}>
        <GroupPhotoBackdrop blurred />
        {session && unlocked ? (
          <div className="glass-panel scorecard-content">
            <header className="app-header">
              <div>
                <p className="eyebrow">THE UNFILTERED HOOMANS</p>
                <h1>Scorecard</h1>
              </div>
              <span className="access-badge">{session.member.role === "owner" ? "Owner Access — Live Standings" : "Live Standings"}</span>
              <a className="ghost-button" href="/">← Group chat</a>
            </header>
            <div className="content-grid">
              <Leaderboard scores={chat.scores} />
              <RulesModal />
            </div>
          </div>
        ) : session ? (
          <section className="glass-panel lock-card">
            <p className="eyebrow">SCORECARD LOCKED</p>
            <h1>Standings reveal soon.</h1>
            <p className="muted">Your group’s scorecard unlocks at</p>
            <strong>{unlockDateText}</strong>
            <div className="countdown">
              {timeParts.map((n, i) => (
                <span key={i}>{String(n).padStart(2, "0")}{i < 3 ? " : " : ""}</span>
              ))}
            </div>
            <a className="ghost-button" href="/">Back to chat</a>
          </section>
        ) : (
          <section className="glass-panel lock-card">
            <p className="eyebrow">PRIVATE GROUP</p>
            <h1>Sign in to view your scorecard</h1>
            <a className="ghost-button" href="/">Return to login</a>
          </section>
        )}
      </main>
    );
  }

  if (session) {
    return (
      <main className="app-shell chat-page" data-theme={theme}>
        <div className="chat-love-backdrop" aria-hidden="true" />
        <header className="glass-panel app-header">
          <div className="signed-member">
            <PhotoAvatar member={session.member} small />
            <div>
              <p className="eyebrow">
                THE UNFILTERED HOOMANS {session.member.role === "owner" && <b className="owner-badge">OWNER</b>}
              </p>
            </div>
          </div>
          <nav className="header-actions">
            <button className="ghost-button" type="button" onClick={() => setScorecardOpen(true)}>
              🏆 Scorecard
            </button>
            <button className="ghost-button" type="button" onClick={lock}>
              Lock
            </button>
          </nav>
        </header>
        <ChatRoom
          token={session.access_token}
          theme={theme}
          onChangeTheme={handleChangeTheme}
          currentUserId={session.user_id}
          currentUsername={session.username}
          currentAvatar={session.member.avatar}
          messages={chat.messages}
          connectionState={chat.connectionState}
          serverError={chat.serverError}
          loadingHistory={chat.loadingHistory}
          loadingOlder={chat.loadingOlder}
          hasOlderMessages={chat.hasOlderMessages}
          onLoadOlder={chat.loadOlderMessages}
          onSend={chat.sendEvent}
          typingNames={chat.typingNames}
          isOwner={session.member.role === "owner"}
          onTyping={chat.sendTyping}
          onClearHistory={chat.clearHistory}
          onUnsend={chat.unsendMessage}
          onUploadMedia={chat.uploadMediaFile}
          callParticipants={chat.callParticipants}
          sendSignal={chat.sendSignal}
          setCallSignalListener={chat.setCallSignalListener}
          notificationPermission={chat.notificationPermission}
          onRequestNotifications={chat.requestNotifications}
        />
        {scorecardOpen && (
          <ScorecardDrawer
            scores={chat.scores}
            isOwner={session.member.role === "owner"}
            unlocked={unlocked}
            unlockDateText={unlockDateText}
            timeParts={timeParts}
            onClose={() => setScorecardOpen(false)}
          />
        )}
      </main>
    );
  }

  return (
    <main className="app-shell auth-page" data-theme={theme}>
      <GroupPhotoBackdrop blurred={page === "login"} />
      {page === "landing" ? (
        <section className="glass-panel hero-card">
          <h1>The unfiltered hoomans.</h1>
          <button className="primary-action" onClick={() => setPage("login")}>Enter Your Avatar</button>
        </section>
      ) : (
        <section className="glass-panel login-card">
          <button className="back-link" onClick={() => { setSelected(null); setPage("landing"); }}>← Back</button>
          <p className="eyebrow">PRIVATE GROUP</p>
          <h1>Choose your avatar</h1>
          {selected ? (
            <form onSubmit={login} className="selected-login">
              <PhotoAvatar member={selected} />
              <strong>{selected.name}</strong>
              <div className="password-row">
                <div className="password-input-wrap">
                  <label className="sr-only" htmlFor="login-password">Password for {selected.name}</label>
                  <input
                    id="login-password"
                    type={showPassword ? "text" : "password"}
                    autoFocus
                    autoComplete="current-password"
                    placeholder="Password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                  />
                  <button type="button" className="inline-eye-btn" onClick={() => setShowPassword((value) => !value)} aria-label={showPassword ? "Hide password" : "Show password"}>
                    <EyeIcon visible={showPassword} />
                  </button>
                </div>
                <button className="primary-action" disabled={busy || !password} aria-label="Sign in">{busy ? "…" : "→"}</button>
              </div>
              {error && <p className="error-message" role="alert">{error}</p>}
              <div className="login-sub-actions">
                <button type="button" className="back-link" onClick={() => setPasswordModalMember(selected)}>Change password</button>
                <button type="button" className="back-link" onClick={() => { setSelected(null); setPassword(""); setShowPassword(false); setError(""); }}>Back to all avatars</button>
              </div>
            </form>
          ) : (
            <div className="member-grid">
              {members.map((m) => (
                <button className="member-choice" key={m.id} onClick={() => { setSelected(m); setError(""); }}>
                  <PhotoAvatar member={m} />
                  <span>{m.name}</span>
                </button>
              ))}
            </div>
          )}
        </section>
      )}
      {passwordModalMember && <ChangePasswordModal member={passwordModalMember} onClose={() => setPasswordModalMember(null)} />}
    </main>
  );
}
