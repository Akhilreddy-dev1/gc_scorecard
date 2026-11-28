import base64
import hashlib
import hmac
import json
import secrets
import time
import urllib.request
from collections import defaultdict, deque
from datetime import datetime, timezone
from uuid import UUID, uuid5, NAMESPACE_URL
from itsdangerous import URLSafeTimedSerializer, BadSignature

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request, Response
from sqlalchemy import delete, select
from sqlalchemy.orm import Session

from app.database import get_db
from app.models import ChatMessage, Group, GroupMember, MediaAsset, User, UserScore
from app.schemas import ChangePasswordRequest, LoginRequest, SessionRequest, SessionResponse
from app.config import get_settings
from app.websocket_events import revoke_event

router = APIRouter(prefix="/api", tags=["groups"])
PRIVATE_GROUP_ID = uuid5(NAMESPACE_URL, "UNFILTERED_HOOMANS_MAIN")
ROSTER = {
    "akhil": ("Akhil", "owner", "/avatars/akhil.jpg"), "varun": ("Varun", "member", "/avatars/varun.jpg"),
    "yaswanth": ("Yaswanth", "member", "/avatars/yaswanth.jpg"), "binduja": ("Binduja", "member", "/avatars/binduja.jpg"),
    "haasini": ("Haasini", "member", "/avatars/haasini.jpg"), "shreeraj": ("Shreeraj", "member", "/avatars/shreeraj.jpg"),
    "swejith": ("Swejith", "member", "/avatars/swejith.jpg"), "hasini": ("Hasini", "member", "/avatars/hasini.jpg"),
    "harini": ("Harini", "member", "/avatars/harini.jpg"), "vaagdevi": ("Vaagdevi", "member", "/avatars/vaagdevi.jpg"),
    "avinash": ("Avinash", "member", "/avatars/avinash.jpg"), "dheeraj": ("Dheeraj", "member", "/avatars/dheeraj.jpg"),
    "benny": ("Benny Hinn", "member", "/avatars/benny.jpg"),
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
    "benny": "Benny123",
}

RATE_LIMIT_WINDOW_SECONDS = 15 * 60
RATE_LIMIT_MAX_FAILURES = 10
_failed_auth_attempts: dict[str, deque[float]] = defaultdict(deque)


def _check_auth_rate_limit(bucket_key: str) -> None:
    now = time.monotonic()
    attempts = _failed_auth_attempts[bucket_key]
    while attempts and now - attempts[0] > RATE_LIMIT_WINDOW_SECONDS:
        attempts.popleft()
    if len(attempts) >= RATE_LIMIT_MAX_FAILURES:
        raise HTTPException(status_code=429, detail="Too many failed attempts. Please wait a few minutes and try again.")


def _record_auth_failure(bucket_key: str) -> None:
    _failed_auth_attempts[bucket_key].append(time.monotonic())


def _clear_auth_failures(bucket_key: str) -> None:
    _failed_auth_attempts.pop(bucket_key, None)


def issue_auth_token(user_id: UUID, member_id: str) -> str:
    secret = get_settings().auth_secret
    if not secret:
        raise HTTPException(status_code=503, detail="Backend AUTH_SECRET is not configured")
    return URLSafeTimedSerializer(secret, salt="scorecard-session").dumps({"user_id": str(user_id), "member_id": member_id})


def verify_auth_token(token: str) -> dict | None:
    secret = get_settings().auth_secret
    if not secret:
        return None
    try:
        return URLSafeTimedSerializer(secret, salt="scorecard-session").loads(token, max_age=60 * 60 * 24 * 30)
    except BadSignature:
        return None


def require_group_session(group_id: UUID, authorization: str | None) -> dict:
    token = authorization.removeprefix("Bearer ") if authorization else ""
    auth = verify_auth_token(token)
    if not auth or auth.get("member_id") not in ROSTER or group_id != PRIVATE_GROUP_ID:
        raise HTTPException(status_code=401, detail="Sign in to access this chat")
    return auth


@router.get("/rtc/ice-servers")
def get_ice_servers(authorization: str | None = Header(default=None)) -> list[dict]:
    token = authorization.removeprefix("Bearer ") if authorization else ""
    auth = verify_auth_token(token)
    if not auth or auth.get("member_id") not in ROSTER:
        raise HTTPException(status_code=401, detail="Sign in to retrieve call servers")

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
def get_chat_history(
    group_id: UUID,
    limit: int = Query(default=60, ge=1, le=200),
    before: str | None = Query(default=None),
    authorization: str | None = Header(default=None),
    db: Session = Depends(get_db),
) -> list[dict]:
    require_group_session(group_id, authorization)

    base_query = (
        select(ChatMessage, User.username)
        .join(User, User.id == ChatMessage.user_id)
        .where(ChatMessage.group_id == group_id, ChatMessage.event_type != "reaction")
    )
    if before:
        try:
            cutoff = datetime.fromisoformat(before.replace("Z", "+00:00"))
            base_query = base_query.where(ChatMessage.created_at < cutoff)
        except ValueError:
            raise HTTPException(status_code=422, detail="Invalid 'before' timestamp cursor")

    recent_rows = list(
        db.execute(
            base_query.order_by(ChatMessage.created_at.desc(), ChatMessage.id.desc()).limit(limit)
        ).all()
    )
    recent_rows.reverse()

    message_ids = [str(msg.id) for msg, _ in recent_rows]
    reaction_rows: list[tuple[ChatMessage, str]] = []
    if message_ids:
        reaction_rows = list(
            db.execute(
                select(ChatMessage, User.username)
                .join(User, User.id == ChatMessage.user_id)
                .where(
                    ChatMessage.group_id == group_id,
                    ChatMessage.event_type == "reaction",
                    ChatMessage.target_message_id.in_(message_ids),
                )
                .order_by(ChatMessage.created_at, ChatMessage.id)
            ).all()
        )

    combined = [*recent_rows, *reaction_rows]
    return [
        {
            "type": message.event_type,
            "user_id": str(message.user_id),
            "username": username,
            "message_id": str(message.id),
            "target_message_id": message.target_message_id,
            "reply_to_id": message.reply_to_id,
            "content": message.content,
            "media_url": message.media_url,
            "sent_at": message.created_at.isoformat(),
        }
        for message, username in combined
    ]


MAX_MEDIA_UPLOAD_BYTES = 20 * 1024 * 1024  # 20 MB


@router.post("/groups/{group_id}/media")
async def upload_group_media(
    group_id: UUID,
    request: Request,
    authorization: str | None = Header(default=None),
    content_type: str | None = Header(default=None),
    x_file_name: str | None = Header(default=None),
    db: Session = Depends(get_db),
) -> dict[str, str]:
    require_group_session(group_id, authorization)
    mime = (content_type or "").split(";")[0].strip().lower()
    if not (mime.startswith("image/") or mime.startswith("video/")):
        raise HTTPException(status_code=422, detail="Only image and video uploads are supported")
    data = await request.body()
    if not data:
        raise HTTPException(status_code=422, detail="Uploaded file is empty")
    if len(data) > MAX_MEDIA_UPLOAD_BYTES:
        raise HTTPException(status_code=413, detail="Files must be 20 MB or smaller")

    from urllib.parse import unquote
    safe_name = unquote(x_file_name or "media")[:200]
    asset = MediaAsset(
        group_id=group_id,
        content_type=mime,
        filename=safe_name,
        data=data,
    )
    db.add(asset)
    db.commit()
    db.refresh(asset)
    kind = "video" if mime.startswith("video/") else "image"
    return {
        "media_id": str(asset.id),
        "media_url": f"/api/media/{asset.id}?kind={kind}",
        "content_type": mime,
        "filename": safe_name,
    }


@router.get("/media/{media_id}")
def get_media_asset(media_id: UUID, db: Session = Depends(get_db)) -> Response:
    asset = db.get(MediaAsset, media_id)
    if asset is None:
        raise HTTPException(status_code=404, detail="Media not found")
    return Response(
        content=asset.data,
        media_type=asset.content_type,
        headers={"Cache-Control": "public, max-age=31536000, immutable"},
    )


@router.delete("/groups/{group_id}/messages/{message_id}")
async def unsend_message(
    group_id: UUID,
    message_id: UUID,
    authorization: str | None = Header(default=None),
    db: Session = Depends(get_db),
) -> dict:
    auth = require_group_session(group_id, authorization)
    msg = db.get(ChatMessage, message_id)
    if msg is None or msg.group_id != group_id:
        raise HTTPException(status_code=404, detail="Message not found")
    if msg.event_type == "call_event":
        raise HTTPException(status_code=403, detail="Call system events cannot be unsent")
    if str(msg.user_id) != auth.get("user_id") and auth.get("member_id") != "akhil":
        raise HTTPException(status_code=403, detail="You can only unsend your own messages")

    # Clean up stored MediaAsset if this message referenced /api/media/<uuid>
    if msg.media_url and msg.media_url.startswith("/api/media/"):
        raw_id = msg.media_url.removeprefix("/api/media/").split("?", 1)[0]
        try:
            asset = db.get(MediaAsset, UUID(raw_id))
            if asset is not None:
                db.delete(asset)
        except ValueError:
            pass

    # Delete attached reactions and the message itself, then revoke its points
    db.execute(
        delete(ChatMessage).where(
            ChatMessage.group_id == group_id,
            ChatMessage.event_type == "reaction",
            ChatMessage.target_message_id == str(msg.id),
        )
    )
    msg_user_id = msg.user_id
    msg_event_type = msg.event_type
    db.delete(msg)
    db.flush()
    total_points, live_scores = revoke_event(db, group_id, msg_user_id, msg_event_type)

    from app.websocket_manager import manager
    await manager.broadcast(
        str(group_id),
        {
            "type": "message_deleted",
            "message_id": str(message_id),
            "user_id": str(msg_user_id),
            "total_points": total_points,
            "live_scores": live_scores,
        },
    )
    return {"status": "deleted", "message_id": str(message_id)}


@router.delete("/groups/{group_id}/messages")
async def delete_chat_history(group_id: UUID, authorization: str | None = Header(default=None), db: Session = Depends(get_db)) -> dict[str, str]:
    auth = require_group_session(group_id, authorization)
    if auth.get("member_id") != "akhil":
        raise HTTPException(status_code=403, detail="Only the owner can delete chat history")
    db.execute(delete(ChatMessage).where(ChatMessage.group_id == group_id))
    db.execute(delete(MediaAsset).where(MediaAsset.group_id == group_id))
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
def verify_member(payload: LoginRequest, request: Request, db: Session = Depends(get_db)) -> dict:
    member_id = payload.member_id.strip()
    password = payload.password
    client_ip = request.client.host if request.client else "unknown"
    rate_key = f"login:{client_ip}:{member_id}"
    _check_auth_rate_limit(rate_key)

    if member_id not in ROSTER:
        _record_auth_failure(rate_key)
        raise HTTPException(status_code=401, detail="Avatar or password is incorrect")
    name, role, avatar = ROSTER[member_id]
    user_id = uuid5(NAMESPACE_URL, f"UNFILTERED_HOOMANS_MAIN:{member_id}")
    user = db.get(User, user_id) or db.scalar(select(User).where(User.username == name))
    if not check_member_password(member_id, password, user):
        _record_auth_failure(rate_key)
        raise HTTPException(status_code=401, detail="Avatar or password is incorrect")

    _clear_auth_failures(rate_key)
    group = db.get(Group, PRIVATE_GROUP_ID)
    if group is None:
        group = Group(id=PRIVATE_GROUP_ID, name="The unfiltered hoomans")
        db.add(group)
    if user is None:
        user = User(id=user_id, username=name)
        db.add(user)
    else:
        user_id = user.id
    if db.scalar(select(GroupMember).where(GroupMember.user_id == user_id, GroupMember.group_id == PRIVATE_GROUP_ID)) is None:
        db.add(GroupMember(user_id=user_id, group_id=PRIVATE_GROUP_ID))
    db.commit()
    return {
        "user_id": str(user_id),
        "username": name,
        "group_id": str(PRIVATE_GROUP_ID),
        "group_name": group.name,
        "access_token": issue_auth_token(user_id, member_id),
        "member": {"id": member_id, "name": name, "role": role, "avatar": avatar},
    }


@router.post("/auth/change-password")
def change_member_password(payload: ChangePasswordRequest, request: Request, db: Session = Depends(get_db)) -> dict[str, str]:
    member_id = payload.member_id.strip()
    current_password = payload.current_password
    new_password = payload.new_password
    client_ip = request.client.host if request.client else "unknown"
    rate_key = f"pwchange:{client_ip}:{member_id}"
    _check_auth_rate_limit(rate_key)

    if member_id not in ROSTER:
        _record_auth_failure(rate_key)
        raise HTTPException(status_code=404, detail="Member not found")
    if len(new_password.strip()) < 4:
        raise HTTPException(status_code=422, detail="New password must be at least 4 characters")
    name, _, _ = ROSTER[member_id]
    user_id = uuid5(NAMESPACE_URL, f"UNFILTERED_HOOMANS_MAIN:{member_id}")
    user = db.get(User, user_id) or db.scalar(select(User).where(User.username == name))
    if not check_member_password(member_id, current_password, user):
        _record_auth_failure(rate_key)
        raise HTTPException(status_code=401, detail="Original password is incorrect")

    _clear_auth_failures(rate_key)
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
