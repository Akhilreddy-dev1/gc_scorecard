import base64
import hashlib
import hmac
import json
import secrets
import urllib.request
from datetime import datetime, timezone
from uuid import UUID, uuid5, NAMESPACE_URL
from itsdangerous import URLSafeTimedSerializer, BadSignature

from fastapi import APIRouter, Depends, Header, HTTPException
from sqlalchemy import delete, select
from sqlalchemy.orm import Session

from app.database import get_db
from app.models import ChatMessage, Group, GroupMember, User, UserScore
from app.schemas import SessionRequest, SessionResponse
from app.config import get_settings

router = APIRouter(prefix="/api", tags=["groups"])
PRIVATE_GROUP_ID = uuid5(NAMESPACE_URL, "UNFILTERED_HOOMANS_MAIN")
ROSTER = {
    "akhil": ("Akhil", "owner", "/avatars/akhil.jpg"), "varun": ("Varun", "member", "/avatars/varun.jpg"),
    "yaswanth": ("Yaswanth", "member", "/avatars/yaswanth.jpg"), "binduja": ("Binduja", "member", "/avatars/binduja.jpg"),
    "haasini": ("Haasini", "member", "/avatars/haasini-shreeraj.jpg"), "shreeraj": ("Shreeraj", "member", "/avatars/haasini-shreeraj.jpg"),
    "swejith": ("Swejith", "member", "/avatars/swejith.jpg"), "hasini": ("Hasini", "member", "/avatars/hasini.jpg"),
    "harini": ("Harini", "member", "/avatars/harini.jpg"), "vaagdevi": ("Vaagdevi", "member", "/avatars/vaagdevi.jpg"),
    "avinash": ("Avinash", "member", "/avatars/avinash.jpg"), "dheeraj": ("Dheeraj", "member", "/avatars/dheeraj.jpg"),
}
PASSWORDS = {
    "akhil": "Akhil@123",
    "varun": "Varun123",
    "yaswanth": "Yashu11",
    "binduja": "Binduja123",
    "haasini": "Haasini123",
    "shreeraj": "Shreeraj123",
    "swejith": "Sweju0401",
    "hasini": "Hasini123",
    "harini": "Harini123",
    "vaagdevi": "Vaagdevi123",
    "avinash": "Avinash123",
    "dheeraj": "Dheeraj218",
}

def issue_auth_token(user_id: UUID, member_id: str) -> str:
    secret = get_settings().auth_secret
    if not secret:
        raise HTTPException(status_code=503, detail="Backend AUTH_SECRET is not configured")
    return URLSafeTimedSerializer(secret, salt="scorecard-session").dumps({"user_id": str(user_id), "member_id": member_id})

def verify_auth_token(token: str) -> dict | None:
    secret = get_settings().auth_secret
    if not secret: return None
    try: return URLSafeTimedSerializer(secret, salt="scorecard-session").loads(token, max_age=60 * 60 * 24 * 30)
    except BadSignature: return None


def require_group_session(group_id: UUID, authorization: str | None) -> dict:
    token = authorization.removeprefix("Bearer ") if authorization else ""
    auth = verify_auth_token(token)
    if not auth or auth.get("member_id") not in ROSTER or group_id != PRIVATE_GROUP_ID:
        raise HTTPException(status_code=401, detail="Sign in to access this chat")
    return auth


@router.get("/rtc/ice-servers")
def get_ice_servers() -> list[dict]:
    defaults: list[dict] = [
        {"urls": "stun:stun.l.google.com:19302"},
        {"urls": "stun:stun1.l.google.com:19302"},
        {"urls": "stun:stun.cloudflare.com:3478"},
    ]
    settings = get_settings()
    if settings.metered_turn_url.strip():
        try:
            with urllib.request.urlopen(settings.metered_turn_url.strip(), timeout=5) as response:
                data = json.loads(response.read().decode("utf-8"))
                if isinstance(data, list) and data:
                    return data
        except Exception:
            pass
    if settings.turn_username.strip() and settings.turn_password.strip():
        u = settings.turn_username.strip()
        p = settings.turn_password.strip()
        return [
            {"urls": "stun:stun.relay.metered.ca:80"},
            {"urls": "turn:global.relay.metered.ca:80", "username": u, "credential": p},
            {"urls": "turn:global.relay.metered.ca:80?transport=tcp", "username": u, "credential": p},
            {"urls": "turn:global.relay.metered.ca:443", "username": u, "credential": p},
            {"urls": "turns:global.relay.metered.ca:443?transport=tcp", "username": u, "credential": p},
        ]
    raw = settings.ice_servers_json.strip()
    if raw:
        try:
            custom = json.loads(raw)
            if isinstance(custom, list) and custom:
                return custom
        except json.JSONDecodeError:
            pass
    return defaults


@router.get("/groups/{group_id}/messages")
def get_chat_history(group_id: UUID, authorization: str | None = Header(default=None), db: Session = Depends(get_db)) -> list[dict]:
    require_group_session(group_id, authorization)
    rows = db.execute(
        select(ChatMessage, User.username)
        .join(User, User.id == ChatMessage.user_id)
        .where(ChatMessage.group_id == group_id)
        .order_by(ChatMessage.created_at, ChatMessage.id)
    )
    return [{"type": message.event_type, "user_id": str(message.user_id), "username": username,
             "message_id": str(message.id), "target_message_id": message.target_message_id,
             "reply_to_id": message.reply_to_id,
             "content": message.content, "media_url": message.media_url,
             "sent_at": message.created_at.isoformat()} for message, username in rows]


@router.delete("/groups/{group_id}/messages")
async def delete_chat_history(group_id: UUID, authorization: str | None = Header(default=None), db: Session = Depends(get_db)) -> dict[str, str]:
    auth = require_group_session(group_id, authorization)
    if auth.get("member_id") != "akhil":
        raise HTTPException(status_code=403, detail="Only the owner can delete chat history")
    db.execute(delete(ChatMessage).where(ChatMessage.group_id == group_id))
    db.commit()
    from app.websocket_manager import manager
    await manager.broadcast(str(group_id), {"type": "history_cleared"})
    return {"status": "cleared"}

def hash_password(password: str) -> str:
    salt = secrets.token_bytes(16)
    digest = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, 200_000)
    return f"pbkdf2_sha256$200000${base64.urlsafe_b64encode(salt).decode()}${base64.urlsafe_b64encode(digest).decode()}"


def verify_hashed_password(password: str, encoded: str) -> bool:
    try:
        scheme, iter_str, salt_b64, digest_b64 = encoded.split("$", 3)
        if scheme != "pbkdf2_sha256":
            return False
        salt = base64.urlsafe_b64decode(salt_b64.encode())
        expected = base64.urlsafe_b64decode(digest_b64.encode())
        actual = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, int(iter_str))
        return hmac.compare_digest(actual, expected)
    except (ValueError, TypeError):
        return False


def check_member_password(member_id: str, password: str, user: User | None) -> bool:
    if member_id not in ROSTER:
        return False
    if user is not None and user.password_hash:
        return verify_hashed_password(password, user.password_hash)
    expected_password = PASSWORDS.get(member_id, "")
    return bool(expected_password) and secrets.compare_digest(password, expected_password)


@router.post("/auth/verify")
def verify_member(payload: dict, db: Session = Depends(get_db)) -> dict:
    member_id = str(payload.get("member_id", "")); password = str(payload.get("password", ""))
    if member_id not in ROSTER:
        raise HTTPException(status_code=401, detail="Avatar or password is incorrect")
    name, role, avatar = ROSTER[member_id]
    user_id = uuid5(NAMESPACE_URL, f"UNFILTERED_HOOMANS_MAIN:{member_id}")
    user = db.get(User, user_id) or db.scalar(select(User).where(User.username == name))
    if not check_member_password(member_id, password, user):
        raise HTTPException(status_code=401, detail="Avatar or password is incorrect")
    group = db.get(Group, PRIVATE_GROUP_ID)
    if group is None:
        group = Group(id=PRIVATE_GROUP_ID, name="The unfiltered hoomans"); db.add(group)
    if user is None:
        user = User(id=user_id, username=name)
        db.add(user)
    else:
        user_id = user.id
    if db.scalar(select(GroupMember).where(GroupMember.user_id == user_id, GroupMember.group_id == PRIVATE_GROUP_ID)) is None:
        db.add(GroupMember(user_id=user_id, group_id=PRIVATE_GROUP_ID))
    db.commit()
    return {"user_id": str(user_id), "username": name, "group_id": str(PRIVATE_GROUP_ID), "group_name": group.name,
            "access_token": issue_auth_token(user_id, member_id), "member": {"id": member_id, "name": name, "role": role, "avatar": avatar}}


@router.post("/auth/change-password")
def change_member_password(payload: dict, db: Session = Depends(get_db)) -> dict[str, str]:
    member_id = str(payload.get("member_id", "")).strip()
    current_password = str(payload.get("current_password", ""))
    new_password = str(payload.get("new_password", ""))
    if member_id not in ROSTER:
        raise HTTPException(status_code=404, detail="Member not found")
    if len(new_password.strip()) < 4:
        raise HTTPException(status_code=422, detail="New password must be at least 4 characters")
    name, _, _ = ROSTER[member_id]
    user_id = uuid5(NAMESPACE_URL, f"UNFILTERED_HOOMANS_MAIN:{member_id}")
    user = db.get(User, user_id) or db.scalar(select(User).where(User.username == name))
    if not check_member_password(member_id, current_password, user):
        raise HTTPException(status_code=401, detail="Original password is incorrect")
    if user is None:
        user = User(id=user_id, username=name)
        db.add(user)
    user.password_hash = hash_password(new_password)
    db.commit()
    return {"status": "ok", "message": "Password updated successfully"}


@router.post("/session", response_model=SessionResponse)
def create_or_join_session(
    payload: SessionRequest,
    db: Session = Depends(get_db),
) -> SessionResponse:
    raise HTTPException(status_code=410, detail="Room creation and joining were replaced by private avatar login")

@router.get("/groups/{group_id}/scores")
def get_group_scores(group_id: UUID, authorization: str | None = Header(default=None), db: Session = Depends(get_db)) -> list[dict]:
    token = authorization.removeprefix("Bearer ") if authorization else ""
    auth = verify_auth_token(token)
    if not auth or auth.get("member_id") not in ROSTER or group_id != PRIVATE_GROUP_ID:
        raise HTTPException(status_code=401, detail="Sign in to view this scorecard")
    if auth["member_id"] != "akhil" and datetime.now(timezone.utc) < datetime(2026, 11, 20, 0, 0, tzinfo=timezone.utc):
        raise HTTPException(status_code=423, detail="Scorecard is locked until November 20, 2026")
    if db.get(Group, group_id) is None:
        raise HTTPException(status_code=404, detail="That room does not exist")

    rows = db.execute(
        select(UserScore, User.username)
        .join(User, User.id == UserScore.user_id)
        .where(UserScore.group_id == group_id)
        .order_by(UserScore.points.desc(), User.username)
    )
    return [
        {"user_id": str(score.user_id), "username": username, "points": score.points}
        for score, username in rows
    ]
