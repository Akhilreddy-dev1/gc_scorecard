import { members } from "../config/membersConfig";
import type { LiveScore } from "../hooks/useChatWebSocket";

const memberByName = new Map(members.map((m) => [m.name.toLowerCase(), m]));

const MEDALS = ["🥇", "🥈", "🥉"];

function ScoreAvatar({ username }: { username: string }) {
  const member = memberByName.get(username.toLowerCase());
  if (!member) {
    return <span className="avatar-frame small"><span className="avatar-monogram">{username.slice(0, 1)}</span></span>;
  }
  return (
    <span className="avatar-frame small">
      <img className={`member-avatar crop-${member.id}`} src={member.avatar} alt={member.name} />
    </span>
  );
}

export function Leaderboard({ scores }: { scores: LiveScore[] }) {
  const topThree = scores.slice(0, 3);
  const maxPoints = Math.max(1, scores[0]?.points ?? 1);

  return (
    <section className="glass-panel placeholder-panel leaderboard-panel" aria-labelledby="leaderboard-title">
      <p className="eyebrow">LIVE STANDINGS</p>
      <h2 id="leaderboard-title">Leaderboard</h2>
      {scores.length === 0 ? (
        <div className="empty-state" role="status">
          <p className="empty-title">No points recorded yet</p>
          <p className="muted">Send messages, photos, or reactions in chat to climb the board.</p>
        </div>
      ) : (
        <>
          <div className="podium-grid" aria-label="Top 3 members">
            {topThree.map((score, idx) => (
              <div key={score.user_id} className={`podium-card rank-${idx + 1}`}>
                <span className="podium-medal" aria-hidden="true">{MEDALS[idx]}</span>
                <ScoreAvatar username={score.username} />
                <strong className="podium-name">{score.username}</strong>
                <span className="podium-pts">{score.points} pts</span>
              </div>
            ))}
          </div>

          <ol className="score-list">
            {scores.map((score, index) => {
              const pct = Math.max(6, Math.round((score.points / maxPoints) * 100));
              return (
                <li key={score.user_id} className="score-row">
                  <div className="score-row-top">
                    <div className="score-user">
                      <span className="score-rank">#{index + 1}</span>
                      <ScoreAvatar username={score.username} />
                      <span>{score.username}</span>
                    </div>
                    <strong>{score.points}</strong>
                  </div>
                  <div className="score-bar-track" aria-hidden="true">
                    <div className="score-bar-fill" style={{ width: `${pct}%` }} />
                  </div>
                </li>
              );
            })}
          </ol>
        </>
      )}
    </section>
  );
}
