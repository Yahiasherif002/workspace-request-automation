import json
import time

import pytest
from fastapi.testclient import TestClient

from app import signing
from app.main import app

SECRET = "test-secret-not-a-real-key"
ADMIN = {"Authorization": "Bearer test-admin-token"}
REQUEST = {
    "request_id": "5f0c8a52-3b1e-4c7a-9d2e-0a1b2c3d4e5f",
    "email": "staff@example.com",
    "type": "equipment",
    "details": "Laptop for new hire, café team",
    "priority": "high",
    "submitted_at": "2026-12-01T08:00:00.000Z",
    "due_at": "2026-12-02T08:00:00.000Z",
}


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("SHARED_SECRET", SECRET)
    monkeypatch.setenv("ADMIN_TOKEN", "test-admin-token")
    monkeypatch.setenv("DATABASE_PATH", str(tmp_path / "test.db"))
    monkeypatch.setenv("CALLBACK_URL", "https://script.google.com/macros/s/test-deployment/exec")
    return TestClient(app)


def post_signed(client, body, timestamp=None, secret=SECRET):
    raw = json.dumps(body).encode()
    ts = str(int(time.time()) if timestamp is None else timestamp)
    headers = {"Content-Type": "application/json", "X-Timestamp": ts, "X-Signature": signing.sign(secret, ts, raw)}
    return client.post("/webhooks/sheets", content=raw, headers=headers)


def test_health(client):
    assert client.get("/health").json() == {"status": "ok"}


def test_webhook_creates_once_and_replays_return_the_existing_record(client):
    first = post_signed(client, REQUEST)
    assert first.status_code == 201
    assert first.json()["details"] == "Laptop for new hire, café team"
    again = post_signed(client, REQUEST)
    assert again.status_code == 200
    assert again.json() == first.json()
    assert len(client.get("/requests", headers=ADMIN).json()) == 1


def test_webhook_rejects_bad_signatures_and_stale_timestamps(client):
    assert post_signed(client, REQUEST, secret="wrong-secret").status_code == 401
    assert post_signed(client, REQUEST, timestamp=int(time.time()) - 301).status_code == 401
    assert client.post("/webhooks/sheets", json=REQUEST).status_code == 422
    assert client.get("/requests", headers=ADMIN).json() == []


def test_webhook_rejects_invalid_payloads(client):
    response = post_signed(client, {**REQUEST, "type": "coffee", "email": "nope"})
    assert response.status_code == 422
    assert {error["loc"][0] for error in response.json()["detail"]} == {"type", "email"}


def test_list_requires_the_admin_token_and_filters(client):
    post_signed(client, REQUEST)
    post_signed(client, {**REQUEST, "request_id": "r-2", "type": "access"})
    assert client.get("/requests").status_code == 401
    assert client.get("/requests", headers={"Authorization": "Bearer wrong"}).status_code == 401
    assert [r["request_id"] for r in client.get("/requests", params={"type": "access"}, headers=ADMIN).json()] == ["r-2"]
    assert len(client.get("/requests", params={"status": "new", "limit": 5}, headers=ADMIN).json()) == 2
    assert client.get("/requests", params={"status": "lost"}, headers=ADMIN).status_code == 422
