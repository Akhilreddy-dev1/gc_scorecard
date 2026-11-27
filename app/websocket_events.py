from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models import ScoringRule, User, UserScore


class ChatEvent(BaseModel):
    model_config = ConfigDict(populate_by_name=True)

    event_type: str = Field(alias="type", max_length=32)
    user_id: UUID
    content: str | None = Field(default=None, max_length=4_000)
    message_id: str | None = Field(default=None, max_length=64)
    reply_to_id: str | None = Field(default=None, max_length=64)
    media_url: str | None = Field(default=None, max_length=3_000_000)
    to_user_id: str | None = Field(default=None, max_length=64)
    signal: dict | None = None


RULE_ACTIONS = {
    "text": "text_message",
    "reaction": "reaction",
    "media": "media_upload",
    "reel_share": "share_reel",
}


def _query_live_scores(db: Session, group_id: UUID) -> list[dict]:
    scores = db.execute(
        select(UserScore, User.username)
        .join(User, User.id == UserScore.user_id)
        .where(UserScore.group_id == group_id)
        .order_by(UserScore.points.desc(), User.username)
    )
    return [
        {"user_id": str(user_score.user_id), "username": username, "points": user_score.points}
        for user_score, username in scores
    ]


def record_event(
    db: Session,
    group_id: UUID,
    event: ChatEvent,
) -> tuple[int, int, list[dict]]:
    action = RULE_ACTIONS.get(event.event_type)
    if action is None:
        raise ValueError(f"Unsupported event type: {event.event_type}")

    rule = db.scalar(select(ScoringRule).where(ScoringRule.action == action))
    if rule is None:
        raise ValueError(f"No scoring rule configured for {action}")

    user = db.get(User, event.user_id)
    if user is None:
        raise ValueError("User does not exist")

    score = db.scalar(
        select(UserScore).where(
            UserScore.user_id == event.user_id,
            UserScore.group_id == group_id,
        )
    )
    if score is None:
        score = UserScore(user_id=event.user_id, group_id=group_id, points=rule.points)
        db.add(score)
    else:
        score.points += rule.points
    db.flush()

    live_scores = _query_live_scores(db, group_id)
    points_awarded = rule.points
    total_points = score.points
    db.commit()
    return points_awarded, total_points, live_scores


def revoke_event(
    db: Session,
    group_id: UUID,
    user_id: UUID,
    event_type: str = "reaction",
) -> tuple[int, list[dict]]:
    action = RULE_ACTIONS.get(event_type)
    rule = db.scalar(select(ScoringRule).where(ScoringRule.action == action)) if action else None
    points_to_deduct = rule.points if rule else 0

    score = db.scalar(
        select(UserScore).where(
            UserScore.user_id == user_id,
            UserScore.group_id == group_id,
        )
    )
    if score is not None and points_to_deduct > 0:
        score.points = max(0, score.points - points_to_deduct)
        db.flush()

    live_scores = _query_live_scores(db, group_id)
    total_points = score.points if score is not None else 0
    db.commit()
    return total_points, live_scores
