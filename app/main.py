from collections import defaultdict
from contextlib import asynccontextmanager
from uuid import UUID
from datetime import datetime, timezone

from fastapi import FastAPI
from fastapi import WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from pydantic import ValidationError
from sqlalchemy import inspect, select, text
from sqlalchemy.engine import Engine
from sqlalchemy.orm import Session, sessionmaker

from app.config import get_settings
from app.database import Base, SessionLocal, engine, get_db
from app.models import ChatMessage
from app.routers.groups import router as groups_router, ROSTER, PRIVATE_GROUP_ID, verify_auth_token
from app.routers.scoring_rules import router as scoring_rules_router
from app.seed import seed_scoring_rules
from app.websocket_events import ChatEvent, record_event
from app.websocket_manager import manager


def initialize_database(
    database_engine: Engine = engine,
    session_factory: sessionmaker[Session] = SessionLocal,
) -> None:
    Base.metadata.create_all(bind=database_engine)
    inspector = inspect(database_engine)
    table_names = set(inspector.get_table_names())
    if "users" in table_names:
        user_columns = {column["name"] for column in inspector.get_columns("users")}
        if "password_hash" not in user_columns:
            with database_engine.begin() as connection:
                connection.execute(text("ALTER TABLE users ADD COLUMN password_hash VARCHAR(255)"))
    if "chat_messages" in table_names:
        columns = {column["name"] for column in inspector.get_columns("chat_messages")}
        with database_engine.begin() as connection:
            if "target_message_id" not in columns:
                connection.execute(text("ALTER TABLE chat_messages ADD COLUMN target_message_id VARCHAR(64)"))
            if "reply_to_id" not in columns:
                connection.execute(text("ALTER TABLE chat_messages ADD COLUMN reply_to_id VARCHAR(64)"))
    with session_factory() as db:
        seed_scoring_rules(db)


def create_app(
    database_engine: Engine = engine,
    session_factory: sessionmaker[Session] = SessionLocal,
) -> FastAPI:
    @asynccontextmanager
    async def lifespan(_: FastAPI):
        initialize_database(database_engine, session_factory)
        yield

    app = FastAPI(title="Gamified Group Chat API", lifespan=lifespan)

    app.add_middleware(
        CORSMiddleware,
        allow_origins=get_settings().allowed_frontend_origins,
        allow_origin_regex=r"https://[a-z0-9-]+\.vercel\.app",
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )

    def get_app_db():
        with session_factory() as db:
            yield db

    app.dependency_overrides[get_db] = get_app_db
    app.include_router(scoring_rules_router)
    app.include_router(groups_router)

    @app.api_route("/", methods=["GET", "HEAD"])
    def root() -> dict[str, str]:
        return {
            "service": "Gamified Group Chat API",
            "docs": "/docs",
            "health": "/health",
        }

    @app.get("/health")
    def health():
        try:
            with database_engine.connect() as connection:
                connection.execute(text("SELECT 1"))
        except Exception:
            return JSONResponse(
                status_code=503,
                content={"status": "error", "database": "unavailable"},
            )
        return {"status": "ok"}

    active_calls: dict[str, dict[str, dict[str, str]]] = defaultdict(dict)
    last_call_join_at: dict[str, float] = {}

    @app.websocket("/ws/groups/{group_id}")
    async def group_chat(websocket: WebSocket, group_id: str) -> None:
        auth = verify_auth_token(websocket.query_params.get("token", ""))
        if not auth or auth.get("member_id") not in ROSTER or group_id != str(PRIVATE_GROUP_ID):
            await websocket.close(code=4401)
            return
        member_id = auth["member_id"]
        user_id_str = auth["user_id"]
        username, _, avatar = ROSTER[member_id]
        await manager.connect(group_id, websocket)
        if active_calls.get(group_id):
            await websocket.send_json({
                "type": "call_state",
                "participants": list(active_calls[group_id].values()),
            })
        try:
            while True:
                try:
                    event = ChatEvent.model_validate(await websocket.receive_json())
                    if event.user_id != UUID(user_id_str):
                        await websocket.send_json({"error": "Session identity mismatch"})
                        continue
                    if event.event_type in {"typing_start", "typing_stop"}:
                        await manager.broadcast(group_id, {"type": event.event_type, "username": username})
                        continue
                    if event.event_type == "call_join":
                        mode = "video" if event.content == "video" else "audio"
                        was_empty = len(active_calls[group_id]) == 0
                        active_calls[group_id][user_id_str] = {
                            "user_id": user_id_str,
                            "username": username,
                            "avatar": avatar,
                            "mode": mode,
                        }
                        now_ts = datetime.now(timezone.utc).timestamp()
                        if was_empty and now_ts - last_call_join_at.get(group_id, 0.0) >= 2.0:
                            last_call_join_at[group_id] = now_ts
                            label = "video call" if mode == "video" else "voice call"
                            call_text = f"{username} started a {label}"
                            with session_factory() as db:
                                call_msg = ChatMessage(
                                    group_id=UUID(group_id),
                                    user_id=event.user_id,
                                    event_type="call_event",
                                    content=call_text,
                                )
                                db.add(call_msg)
                                db.commit()
                                db.refresh(call_msg)
                                call_msg_id = str(call_msg.id)
                            await manager.broadcast(
                                group_id,
                                {
                                    "type": "call_event",
                                    "user_id": user_id_str,
                                    "username": username,
                                    "sent_at": datetime.now(timezone.utc).isoformat(),
                                    "content": call_text,
                                    "message_id": call_msg_id,
                                },
                            )
                        await manager.broadcast(
                            group_id,
                            {
                                "type": "call_state",
                                "participants": list(active_calls[group_id].values()),
                                "joined_user_id": user_id_str,
                            },
                        )
                        continue
                    if event.event_type == "call_leave":
                        had_user = user_id_str in active_calls[group_id]
                        active_calls[group_id].pop(user_id_str, None)
                        if had_user and len(active_calls[group_id]) == 0:
                            with session_factory() as db:
                                end_msg = ChatMessage(
                                    group_id=UUID(group_id),
                                    user_id=event.user_id,
                                    event_type="call_event",
                                    content="Call ended",
                                )
                                db.add(end_msg)
                                db.commit()
                                db.refresh(end_msg)
                                end_msg_id = str(end_msg.id)
                            await manager.broadcast(
                                group_id,
                                {
                                    "type": "call_event",
                                    "user_id": user_id_str,
                                    "username": username,
                                    "sent_at": datetime.now(timezone.utc).isoformat(),
                                    "content": "Call ended",
                                    "message_id": end_msg_id,
                                },
                            )
                        await manager.broadcast(
                            group_id,
                            {
                                "type": "call_state",
                                "participants": list(active_calls[group_id].values()),
                                "left_user_id": user_id_str,
                            },
                        )
                        continue
                    if event.event_type in {"call_offer", "call_answer", "call_ice"}:
                        await manager.broadcast(
                            group_id,
                            {
                                "type": event.event_type,
                                "from_user_id": user_id_str,
                                "from_username": username,
                                "to_user_id": event.to_user_id,
                                "signal": event.signal,
                            },
                        )
                        continue

                    target_message_id = event.message_id if event.event_type == "reaction" else None
                    if event.event_type == "reaction" and target_message_id:
                        with session_factory() as db:
                            existing_reaction = db.scalar(
                                select(ChatMessage).where(
                                    ChatMessage.group_id == UUID(group_id),
                                    ChatMessage.user_id == event.user_id,
                                    ChatMessage.event_type == "reaction",
                                    ChatMessage.target_message_id == target_message_id,
                                )
                            )
                            if existing_reaction is not None:
                                reaction_id = str(existing_reaction.id)
                                if existing_reaction.content == event.content:
                                    db.delete(existing_reaction)
                                    db.commit()
                                    await manager.broadcast(
                                        group_id,
                                        {
                                            "type": "reaction_removed",
                                            "user_id": user_id_str,
                                            "username": username,
                                            "message_id": reaction_id,
                                            "target_message_id": target_message_id,
                                            "content": event.content,
                                        },
                                    )
                                else:
                                    existing_reaction.content = event.content
                                    db.commit()
                                    await manager.broadcast(
                                        group_id,
                                        {
                                            "type": "reaction",
                                            "user_id": user_id_str,
                                            "username": username,
                                            "sent_at": existing_reaction.created_at.isoformat(),
                                            "content": event.content,
                                            "message_id": reaction_id,
                                            "target_message_id": target_message_id,
                                            "updated": True,
                                        },
                                    )
                                continue

                    reply_to_id = event.reply_to_id if event.event_type != "reaction" else None
                    with session_factory() as db:
                        points_awarded, total_points, live_scores = record_event(
                            db,
                            UUID(group_id),
                            event,
                        )
                        stored_message = ChatMessage(
                            group_id=UUID(group_id), user_id=event.user_id,
                            event_type=event.event_type, content=event.content,
                            media_url=event.media_url, target_message_id=target_message_id,
                            reply_to_id=reply_to_id,
                        )
                        db.add(stored_message)
                        db.commit()
                        db.refresh(stored_message)
                    await manager.broadcast(
                        group_id,
                        {
                            "type": event.event_type,
                            "user_id": str(event.user_id),
                            "username": username,
                            "sent_at": datetime.now(timezone.utc).isoformat(),
                            "content": event.content,
                            "message_id": str(stored_message.id),
                            "target_message_id": target_message_id,
                            "reply_to_id": reply_to_id,
                            "media_url": event.media_url,
                            "points_awarded": points_awarded,
                            "total_points": total_points,
                            "live_scores": live_scores,
                        },
                    )
                except (ValueError, ValidationError) as error:
                    await websocket.send_json({"error": str(error)})
        except WebSocketDisconnect:
            if user_id_str in active_calls.get(group_id, {}):
                active_calls[group_id].pop(user_id_str, None)
                await manager.broadcast(
                    group_id,
                    {
                        "type": "call_state",
                        "participants": list(active_calls[group_id].values()),
                        "left_user_id": user_id_str,
                    },
                )
            await manager.disconnect(group_id, websocket)

    return app


app = create_app()
