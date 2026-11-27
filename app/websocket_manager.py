import asyncio
import json
from collections import defaultdict
from typing import Any

from fastapi import WebSocket, WebSocketDisconnect
from redis.asyncio import Redis
from redis.asyncio.client import PubSub

from app.config import get_settings


class ConnectionManager:
    def __init__(self) -> None:
        self.active_connections: dict[str, set[WebSocket]] = defaultdict(set)
        self.user_connections: dict[tuple[str, str], set[WebSocket]] = defaultdict(set)
        self._socket_users: dict[WebSocket, str] = {}
        self._subscriptions: dict[WebSocket, tuple[PubSub, asyncio.Task[None]]] = {}
        redis_url = get_settings().redis_url
        self.redis = Redis.from_url(redis_url, decode_responses=True) if redis_url else None

    async def connect(self, room_id: str, websocket: WebSocket, user_id: str | None = None) -> None:
        await websocket.accept()
        self.active_connections[room_id].add(websocket)
        if user_id:
            self.user_connections[(room_id, user_id)].add(websocket)
            self._socket_users[websocket] = user_id
        if self.redis is None:
            return

        pubsub = self.redis.pubsub()
        await pubsub.subscribe(self._channel(room_id))
        task = asyncio.create_task(self._listen(room_id, websocket, pubsub))
        self._subscriptions[websocket] = (pubsub, task)

    async def _listen(self, room_id: str, websocket: WebSocket, pubsub: PubSub) -> None:
        socket_user_id = self._socket_users.get(websocket)
        try:
            async for message in pubsub.listen():
                if message.get("type") != "message":
                    continue
                raw = message["data"]
                try:
                    parsed = json.loads(raw)
                    target_uid = parsed.pop("_target_user_id", None)
                    if target_uid and target_uid != socket_user_id:
                        continue
                    await websocket.send_json(parsed)
                except json.JSONDecodeError:
                    await websocket.send_text(raw)
        except (WebSocketDisconnect, RuntimeError, asyncio.CancelledError):
            return
        except Exception:
            return

    async def disconnect(self, room_id: str, websocket: WebSocket) -> None:
        connections = self.active_connections.get(room_id)
        if connections:
            connections.discard(websocket)
            if not connections:
                self.active_connections.pop(room_id, None)

        user_id = self._socket_users.pop(websocket, None)
        if user_id:
            uconns = self.user_connections.get((room_id, user_id))
            if uconns:
                uconns.discard(websocket)
                if not uconns:
                    self.user_connections.pop((room_id, user_id), None)

        subscription = self._subscriptions.pop(websocket, None)
        if subscription:
            pubsub, task = subscription
            task.cancel()
            try:
                await task
            except asyncio.CancelledError:
                pass
            await pubsub.aclose()

    async def broadcast(self, room_id: str, payload: dict[str, Any]) -> None:
        if self.redis is not None:
            await self.redis.publish(self._channel(room_id), json.dumps(payload))
            return

        for connection in tuple(self.active_connections.get(room_id, ())):
            try:
                await connection.send_json(payload)
            except (WebSocketDisconnect, RuntimeError):
                await self.disconnect(room_id, connection)

    async def send_to_user(self, room_id: str, target_user_id: str, payload: dict[str, Any]) -> None:
        if self.redis is not None:
            envelope = {**payload, "_target_user_id": target_user_id}
            await self.redis.publish(self._channel(room_id), json.dumps(envelope))
            return

        for connection in tuple(self.user_connections.get((room_id, target_user_id), ())):
            try:
                await connection.send_json(payload)
            except (WebSocketDisconnect, RuntimeError):
                await self.disconnect(room_id, connection)

    @staticmethod
    def _channel(room_id: str) -> str:
        return f"scorecard:room:{room_id}"


manager = ConnectionManager()
