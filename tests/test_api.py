import os
from uuid import uuid4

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


def test_ice_servers_requires_authentication():
    previous_secret = os.environ.get("AUTH_SECRET")
    os.environ["AUTH_SECRET"] = "test-secret"
    get_settings.cache_clear()
    try:
        app, _ = build_test_app()
        token = issue_auth_token(uuid4(), "akhil")
        with TestClient(app) as client:
            unauth = client.get("/api/rtc/ice-servers")
            assert unauth.status_code == 401

            authed = client.get("/api/rtc/ice-servers", headers={"Authorization": f"Bearer {token}"})
            assert authed.status_code == 200
            assert isinstance(authed.json(), list)
            assert len(authed.json()) >= 1
    finally:
        if previous_secret is None:
            os.environ.pop("AUTH_SECRET", None)
        else:
            os.environ["AUTH_SECRET"] = previous_secret
        get_settings.cache_clear()


def test_websocket_reactions_replies_unicast_signals_and_call_disconnect():
    previous_secret = os.environ.get("AUTH_SECRET")
    os.environ["AUTH_SECRET"] = "test-secret"
    get_settings.cache_clear()
    try:
        app, session_factory = build_test_app()
        akhil_id = uuid4()
        varun_id = uuid4()
        bystander_id = uuid4()
        with session_factory() as db:
            db.add(User(id=akhil_id, username="Akhil"))
            db.add(User(id=varun_id, username="Varun"))
            db.add(User(id=bystander_id, username="Binduja"))
            db.add(Group(id=PRIVATE_GROUP_ID, name="The unfiltered hoomans"))
            db.commit()
        akhil_token = issue_auth_token(akhil_id, "akhil")
        varun_token = issue_auth_token(varun_id, "varun")
        bystander_token = issue_auth_token(bystander_id, "binduja")

        with TestClient(app) as client:
            with client.websocket_connect(f"/ws/groups/{PRIVATE_GROUP_ID}?token={bystander_token}") as ws_bystander:
                with client.websocket_connect(f"/ws/groups/{PRIVATE_GROUP_ID}?token={varun_token}") as ws_varun:
                    with client.websocket_connect(f"/ws/groups/{PRIVATE_GROUP_ID}?token={akhil_token}") as ws_akhil:
                        # 1. Text message (+3 pts)
                        ws_akhil.send_json({"type": "text", "user_id": str(akhil_id), "content": "Hello team"})
                        payload = ws_akhil.receive_json()
                        ws_varun.receive_json()
                        ws_bystander.receive_json()

                        # 2. First reaction (+1 -> 4 pts)
                        ws_akhil.send_json({
                            "type": "reaction",
                            "user_id": str(akhil_id),
                            "content": "❤️",
                            "message_id": payload["message_id"],
                        })
                        reaction_payload = ws_akhil.receive_json()
                        ws_varun.receive_json()
                        ws_bystander.receive_json()
                        assert reaction_payload["total_points"] == 4

                        # 3. Change reaction (stays 4 pts)
                        ws_akhil.send_json({
                            "type": "reaction",
                            "user_id": str(akhil_id),
                            "content": "🔥",
                            "message_id": payload["message_id"],
                        })
                        updated_reaction = ws_akhil.receive_json()
                        ws_varun.receive_json()
                        ws_bystander.receive_json()
                        assert updated_reaction["updated"] is True

                        # 4. Toggle SAME reaction off -> deducts 1 pt back to 3 pts (prevents point farming!)
                        ws_akhil.send_json({
                            "type": "reaction",
                            "user_id": str(akhil_id),
                            "content": "🔥",
                            "message_id": payload["message_id"],
                        })
                        removed_reaction = ws_akhil.receive_json()
                        ws_varun.receive_json()
                        ws_bystander.receive_json()
                        assert removed_reaction["type"] == "reaction_removed"
                        assert removed_reaction["total_points"] == 3

                        # 5. Quoted reply (+3 -> 6 pts)
                        ws_akhil.send_json({
                            "type": "text",
                            "user_id": str(akhil_id),
                            "content": "Replying!",
                            "reply_to_id": payload["message_id"],
                        })
                        reply_payload = ws_akhil.receive_json()
                        ws_varun.receive_json()
                        ws_bystander.receive_json()
                        assert reply_payload["reply_to_id"] == payload["message_id"]
                        assert reply_payload["total_points"] == 6

                        # 6. Unicast WebRTC offer goes ONLY to Varun, NOT to bystander
                        ws_akhil.send_json({
                            "type": "call_offer",
                            "user_id": str(akhil_id),
                            "to_user_id": str(varun_id),
                            "signal": {"type": "offer", "sdp": "v=0"},
                        })
                        varun_offer = ws_varun.receive_json()
                        assert varun_offer["type"] == "call_offer"

                        # 7. Join call, then disconnect Akhil's socket WITHOUT sending call_leave -> auto "Call ended"!
                        ws_akhil.send_json({"type": "call_join", "user_id": str(akhil_id), "content": "video"})
                        assert ws_bystander.receive_json()["type"] == "call_event"
                        assert ws_bystander.receive_json()["type"] == "call_state"

                    # Akhil disconnected -> bystander receives automatic "Call ended" + empty call_state!
                    disconnect_event = ws_bystander.receive_json()
                    disconnect_state = ws_bystander.receive_json()
                    assert disconnect_event["type"] == "call_event"
                    assert disconnect_event["content"] == "Call ended"
                    assert disconnect_state["participants"] == []

            history_response = client.get(
                f"/api/groups/{PRIVATE_GROUP_ID}/messages?limit=10",
                headers={"Authorization": f"Bearer {akhil_token}"},
            )
            assert history_response.status_code == 200
            history = history_response.json()
            assert any(item["content"] == "Call ended" for item in history)
    finally:
        if previous_secret is None:
            os.environ.pop("AUTH_SECRET", None)
        else:
            os.environ["AUTH_SECRET"] = previous_secret
        get_settings.cache_clear()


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


def test_media_upload_and_unsend_message_revokes_points_and_deletes_asset():
    previous_secret = os.environ.get("AUTH_SECRET")
    os.environ["AUTH_SECRET"] = "test-secret"
    get_settings.cache_clear()
    try:
        app, session_factory = build_test_app()
        akhil_id = uuid4()
        varun_id = uuid4()
        binduja_id = uuid4()
        with session_factory() as db:
            db.add(User(id=akhil_id, username="Akhil"))
            db.add(User(id=varun_id, username="Varun"))
            db.add(User(id=binduja_id, username="Binduja"))
            db.add(Group(id=PRIVATE_GROUP_ID, name="The unfiltered hoomans"))
            db.commit()
        akhil_token = issue_auth_token(akhil_id, "akhil")
        varun_token = issue_auth_token(varun_id, "varun")
        binduja_token = issue_auth_token(binduja_id, "binduja")

        with TestClient(app) as client:
            # 1. Reject unsupported media type
            bad_type = client.post(
                f"/api/groups/{PRIVATE_GROUP_ID}/media",
                content=b"not-an-image",
                headers={
                    "Authorization": f"Bearer {varun_token}",
                    "Content-Type": "text/plain",
                    "X-File-Name": "notes.txt",
                },
            )
            assert bad_type.status_code == 422

            # 2. Upload image binary
            img_bytes = b"\x89PNG\r\n\x1a\nfake-png-payload"
            upload = client.post(
                f"/api/groups/{PRIVATE_GROUP_ID}/media",
                content=img_bytes,
                headers={
                    "Authorization": f"Bearer {varun_token}",
                    "Content-Type": "image/png",
                    "X-File-Name": "sunset.png",
                },
            )
            assert upload.status_code == 200
            upload_data = upload.json()
            assert upload_data["media_url"].startswith("/api/media/")
            assert "kind=image" in upload_data["media_url"]

            # 3. Serve uploaded media
            served = client.get(upload_data["media_url"])
            assert served.status_code == 200
            assert served.content == img_bytes
            assert served.headers["content-type"].startswith("image/png")

            # 4. Send media message over WebSocket (+4 pts) and unsend it
            with client.websocket_connect(f"/ws/groups/{PRIVATE_GROUP_ID}?token={varun_token}") as ws_varun:
                ws_varun.send_json({
                    "type": "media",
                    "user_id": str(varun_id),
                    "content": "sunset.png",
                    "media_url": upload_data["media_url"],
                })
                media_msg = ws_varun.receive_json()
                assert media_msg["total_points"] == 4
                msg_id = media_msg["message_id"]

                # Another non-owner member cannot unsend Varun's message
                forbidden = client.delete(
                    f"/api/groups/{PRIVATE_GROUP_ID}/messages/{msg_id}",
                    headers={"Authorization": f"Bearer {binduja_token}"},
                )
                assert forbidden.status_code == 403

                # Sender unsends their own message -> 200, points revoked, asset deleted, WS broadcast sent
                deleted = client.delete(
                    f"/api/groups/{PRIVATE_GROUP_ID}/messages/{msg_id}",
                    headers={"Authorization": f"Bearer {varun_token}"},
                )
                assert deleted.status_code == 200
                ws_event = ws_varun.receive_json()
                assert ws_event["type"] == "message_deleted"
                assert ws_event["message_id"] == msg_id
                assert ws_event["total_points"] == 0

                # Media asset is removed
                gone = client.get(upload_data["media_url"])
                assert gone.status_code == 404

                # Owner (akhil) can unsend another member's text message
                ws_varun.send_json({"type": "text", "user_id": str(varun_id), "content": "Oops"})
                text_msg = ws_varun.receive_json()
                owner_del = client.delete(
                    f"/api/groups/{PRIVATE_GROUP_ID}/messages/{text_msg['message_id']}",
                    headers={"Authorization": f"Bearer {akhil_token}"},
                )
                assert owner_del.status_code == 200
                owner_ws_event = ws_varun.receive_json()
                assert owner_ws_event["type"] == "message_deleted"
                assert owner_ws_event["total_points"] == 0
    finally:
        if previous_secret is None:
            os.environ.pop("AUTH_SECRET", None)
        else:
            os.environ["AUTH_SECRET"] = previous_secret
        get_settings.cache_clear()
