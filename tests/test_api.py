import os
from uuid import UUID, uuid4

from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.config import Settings, get_settings
from app.database import Base, normalize_database_url
from app.main import create_app
from app.models import Group, User
from app.routers.groups import PRIVATE_GROUP_ID, issue_auth_token


def build_test_app():
    test_engine = create_engine(
        "sqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    test_session = sessionmaker(bind=test_engine, autoflush=False, autocommit=False)
    Base.metadata.create_all(test_engine)
    return create_app(test_engine, test_session), test_session


def test_plain_postgres_url_uses_psycopg_three_driver():
    assert normalize_database_url("postgresql://user:pass@host/db") == (
        "postgresql+psycopg://user:pass@host/db"
    )
    assert normalize_database_url("postgres://user:pass@host/db") == (
        "postgresql+psycopg://user:pass@host/db"
    )


def test_settings_encode_special_characters_in_database_password():
    settings = Settings(
        _env_file=None,
        db_user="postgres",
        db_password="p@ss word#1",
        db_host="pooler.supabase.com",
        db_port=6543,
        db_name="postgres",
    )

    assert settings.database_url == (
        "postgresql+psycopg://postgres:p%40ss+word%231"
        "@pooler.supabase.com:6543/postgres"
    )


def test_scoring_rules_endpoint_returns_defaults():
    app, _ = build_test_app()

    with TestClient(app) as client:
        response = client.get(
            "/api/scoring-rules",
            headers={"Origin": "https://frontend-wheat-gamma-11.vercel.app"},
        )

    assert response.status_code == 200
    assert response.headers["access-control-allow-origin"] == (
        "https://frontend-wheat-gamma-11.vercel.app"
    )
    assert {rule["action"]: rule["points"] for rule in response.json()} == {
        "text_message": 3,
        "reaction": 1,
        "media_upload": 4,
        "share_reel": 5,
    }


def test_health_endpoint():
    app, _ = build_test_app()

    with TestClient(app) as client:
        response = client.get("/health")

    assert response.status_code == 200
    assert response.json() == {"status": "ok"}


def test_root_endpoint_supports_service_probes():
    app, _ = build_test_app()

    with TestClient(app) as client:
        get_response = client.get("/")
        head_response = client.head("/")

    assert get_response.status_code == 200
    assert get_response.json()["health"] == "/health"
    assert head_response.status_code == 200


def test_websocket_event_updates_and_broadcasts_score():
    previous_secret = os.environ.get("AUTH_SECRET")
    os.environ["AUTH_SECRET"] = "test-secret"
    get_settings.cache_clear()
    try:
        app, session_factory = build_test_app()
        user_id = uuid4()
        with session_factory() as db:
            db.add(User(id=user_id, username="Akhil"))
            db.add(Group(id=PRIVATE_GROUP_ID, name="The unfiltered hoomans"))
            db.commit()
        token = issue_auth_token(user_id, "akhil")

        with TestClient(app) as client:
            with client.websocket_connect(f"/ws/groups/{PRIVATE_GROUP_ID}?token={token}") as websocket:
                websocket.send_json(
                    {
                        "type": "text",
                        "user_id": str(user_id),
                        "content": "Hello team",
                    }
                )
                payload = websocket.receive_json()
                websocket.send_json(
                    {
                        "type": "reaction",
                        "user_id": str(user_id),
                        "content": "❤️",
                        "message_id": payload["message_id"],
                    }
                )
                reaction_payload = websocket.receive_json()
                # Changing reaction updates it in place (no duplicate or extra points)
                websocket.send_json(
                    {
                        "type": "reaction",
                        "user_id": str(user_id),
                        "content": "🔥",
                        "message_id": payload["message_id"],
                    }
                )
                updated_reaction = websocket.receive_json()
                # Sending a quoted reply preserves reply_to_id
                websocket.send_json(
                    {
                        "type": "text",
                        "user_id": str(user_id),
                        "content": "Replying!",
                        "reply_to_id": payload["message_id"],
                    }
                )
                reply_payload = websocket.receive_json()
                # WebRTC call signaling emits call_event in chat + call_state
                websocket.send_json(
                    {
                        "type": "call_join",
                        "user_id": str(user_id),
                        "content": "video",
                    }
                )
                call_event = websocket.receive_json()
                call_state = websocket.receive_json()
            history_response = client.get(
                f"/api/groups/{PRIVATE_GROUP_ID}/messages",
                headers={"Authorization": f"Bearer {token}"},
            )
    finally:
        if previous_secret is None:
            os.environ.pop("AUTH_SECRET", None)
        else:
            os.environ["AUTH_SECRET"] = previous_secret
        get_settings.cache_clear()

    assert payload["type"] == "text"
    assert payload["points_awarded"] == 3
    assert payload["total_points"] == 3
    assert payload["username"] == "Akhil"
    assert payload["live_scores"] == [
        {"user_id": str(user_id), "username": "Akhil", "points": 3}
    ]
    assert reaction_payload["type"] == "reaction"
    assert reaction_payload["target_message_id"] == payload["message_id"]
    assert reaction_payload["points_awarded"] == 1
    assert reaction_payload["total_points"] == 4
    assert updated_reaction["type"] == "reaction"
    assert updated_reaction["content"] == "🔥"
    assert updated_reaction["updated"] is True
    assert reply_payload["reply_to_id"] == payload["message_id"]
    assert call_event["type"] == "call_event"
    assert call_event["content"] == "Akhil started a video call"
    assert call_state["type"] == "call_state"
    assert len(call_state["participants"]) == 1
    assert call_state["participants"][0]["mode"] == "video"
    assert history_response.status_code == 200
    history = history_response.json()
    assert len(history) == 4
    reaction_entry = next(item for item in history if item["type"] == "reaction")
    assert reaction_entry["target_message_id"] == payload["message_id"]
    assert reaction_entry["content"] == "🔥"
    reply_entry = next(item for item in history if item["content"] == "Replying!")
    assert reply_entry["reply_to_id"] == payload["message_id"]
    call_entry = next(item for item in history if item["type"] == "call_event")
    assert call_entry["content"] == "Akhil started a video call"


def test_change_password_requires_original_and_updates_login():
    previous_secret = os.environ.get("AUTH_SECRET")
    os.environ["AUTH_SECRET"] = "test-secret"
    get_settings.cache_clear()
    try:
        app, _ = build_test_app()
        with TestClient(app) as client:
            bad = client.post(
                "/api/auth/change-password",
                json={"member_id": "varun", "current_password": "wrong", "new_password": "NewPass99"},
            )
            assert bad.status_code == 401

            ok = client.post(
                "/api/auth/change-password",
                json={"member_id": "varun", "current_password": "Varun123", "new_password": "NewPass99"},
            )
            assert ok.status_code == 200

            old_login = client.post("/api/auth/verify", json={"member_id": "varun", "password": "Varun123"})
            assert old_login.status_code == 401

            new_login = client.post("/api/auth/verify", json={"member_id": "varun", "password": "NewPass99"})
            assert new_login.status_code == 200
    finally:
        if previous_secret is None:
            os.environ.pop("AUTH_SECRET", None)
        else:
            os.environ["AUTH_SECRET"] = previous_secret
        get_settings.cache_clear()
