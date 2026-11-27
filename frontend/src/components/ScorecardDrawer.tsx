import { useEffect } from "react";
import type { LiveScore } from "../hooks/useChatWebSocket";
import { Leaderboard } from "./Leaderboard";
import { RulesModal } from "./RulesModal";

type ScorecardDrawerProps = {
  scores: LiveScore[];
  isOwner: boolean;
  unlocked: boolean;
  unlockDateText: string;
  timeParts: number[];
  onClose: () => void;
};

export function ScorecardDrawer({
  scores,
  isOwner,
  unlocked,
  unlockDateText,
  timeParts,
  onClose,
}: ScorecardDrawerProps) {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  return (
    <div
      className="drawer-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Group scorecard"
      onClick={onClose}
    >
      <aside className="scorecard-drawer glass-panel" onClick={(event) => event.stopPropagation()}>
        <header className="drawer-header">
          <div>
            <p className="eyebrow">THE UNFILTERED HOOMANS</p>
            <h2>Scorecard</h2>
          </div>
          <div className="drawer-header-right">
            {unlocked && (
              <span className="access-badge">
                {isOwner ? "Owner Access" : "Live"}
              </span>
            )}
            <button type="button" className="reply-bar-close" aria-label="Close scorecard" onClick={onClose}>
              ×
            </button>
          </div>
        </header>

        {unlocked ? (
          <div className="drawer-body">
            <Leaderboard scores={scores} />
            <RulesModal />
          </div>
        ) : (
          <section className="lock-card drawer-lock">
            <p className="eyebrow">SCORECARD LOCKED</p>
            <h3>Standings reveal soon.</h3>
            <p className="muted">Your group’s scorecard unlocks at</p>
            <strong>{unlockDateText}</strong>
            <div className="countdown">
              {timeParts.map((n, i) => (
                <span key={i}>
                  {String(n).padStart(2, "0")}
                  {i < 3 ? " : " : ""}
                </span>
              ))}
            </div>
          </section>
        )}
      </aside>
    </div>
  );
}
