import json
import time

import httpx
import pytest
from fastapi.testclient import TestClient

from app import callbacks, db, retry, signing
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


class FakeAppsScript:
    def __init__(self):
        self.envelopes = []
        self.redirects_followed = 0
        self.down = False
        self.answer = httpx.Response(200, json={"ok": True})

    def __call__(self, request):
        if self.down:
            raise httpx.ConnectError("unreachable", request=request)
        if request.url.host == "script.google.com":
            assert request.method == "POST"
            self.envelopes.append(json.loads(request.content))
            return httpx.Response(302, headers={"Location": "https://script.googleusercontent.com/macros/echo?user_content_key=abc"})
        assert request.method == "GET"
        self.redirects_followed += 1
        return self.answer


@pytest.fixture
def apps_script(monkeypatch):
    fake = FakeAppsScript()
    monkeypatch.setattr(callbacks, "client", httpx.Client(transport=httpx.MockTransport(fake)))
    return fake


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


def test_patch_sends_a_signed_callback_and_follows_the_apps_script_redirect(client, apps_script):
    created = post_signed(client, REQUEST).json()
    response = client.patch(f"/requests/{created['id']}", json={"status": "in_progress"}, headers=ADMIN)
    assert response.status_code == 200
    assert response.json()["status"] == "in_progress"
    assert response.json()["callback_delivered"] is True
    assert apps_script.redirects_followed == 1
    [envelope] = apps_script.envelopes
    assert signing.verify(SECRET, str(envelope["timestamp"]), envelope["payload"].encode(), envelope["signature"])
    event = json.loads(envelope["payload"])
    assert (event["request_id"], event["status"]) == (REQUEST["request_id"], "in_progress")


def test_failed_callbacks_wait_in_the_outbox_and_only_the_latest_is_resent(client, apps_script, capsys):
    created = post_signed(client, REQUEST).json()
    apps_script.down = True
    for status in ("in_progress", "done"):
        response = client.patch(f"/requests/{created['id']}", json={"status": status}, headers=ADMIN)
        assert response.json()["callback_delivered"] is False
    apps_script.down = False
    assert retry.main() == 0
    [envelope] = apps_script.envelopes
    assert json.loads(envelope["payload"])["status"] == "done"
    assert retry.main() == 0
    assert len(apps_script.envelopes) == 1
    assert capsys.readouterr().out.splitlines() == ["resent 1, failed 0", "resent 0, failed 0"]


def test_ok_false_or_a_login_page_counts_as_a_failed_delivery(client, apps_script):
    created = post_signed(client, REQUEST).json()
    apps_script.answer = httpx.Response(200, json={"ok": False, "error": "unknown request_id"})
    assert client.patch(f"/requests/{created['id']}", json={"status": "done"}, headers=ADMIN).json()["callback_delivered"] is False
    apps_script.answer = httpx.Response(200, text="<html>Sign in</html>")
    assert retry.main() == 1
    row = db.connect().execute("SELECT attempts, last_error, delivered_at FROM outbox").fetchone()
    assert row["attempts"] == 2
    assert row["last_error"].startswith("JSONDecodeError")
    assert row["delivered_at"] is None


def test_patch_rejects_unknown_ids_bad_statuses_and_missing_tokens(client, apps_script):
    created = post_signed(client, REQUEST).json()
    assert client.patch("/requests/999", json={"status": "done"}, headers=ADMIN).status_code == 404
    assert client.patch(f"/requests/{created['id']}", json={"status": "lost"}, headers=ADMIN).status_code == 422
    assert client.patch(f"/requests/{created['id']}", json={"status": "done"}).status_code == 401
    assert apps_script.envelopes == []
