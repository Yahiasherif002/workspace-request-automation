import json
import os
import sqlite3
import time
import uuid

import httpx

from app import signing
from app.db import now_iso

client = httpx.Client(timeout=10)


def queue(conn: sqlite3.Connection, request: sqlite3.Row) -> int:
    event = {
        "event_id": str(uuid.uuid4()),
        "request_id": request["request_id"],
        "status": request["status"],
        "updated_at": request["updated_at"],
    }
    conn.execute("DELETE FROM outbox WHERE request_id = ? AND delivered_at IS NULL", (request["request_id"],))
    cursor = conn.execute(
        "INSERT INTO outbox (event_id, request_id, payload) VALUES (?, ?, ?)",
        (event["event_id"], event["request_id"], json.dumps(event)),
    )
    return cursor.lastrowid


def deliver(conn: sqlite3.Connection, outbox_id: int) -> bool:
    payload = conn.execute("SELECT payload FROM outbox WHERE id = ?", (outbox_id,)).fetchone()["payload"]
    timestamp = str(int(time.time()))
    signature = signing.sign(os.environ["SHARED_SECRET"], timestamp, payload.encode())
    envelope = json.dumps({"timestamp": int(timestamp), "signature": signature, "payload": payload})
    error = None
    try:
        response = client.post(
            os.environ.get("CALLBACK_URL", ""),
            content=envelope,
            headers={"Content-Type": "application/json"},
            follow_redirects=True,
        )
        response.raise_for_status()
        result = response.json()
        if result.get("ok") is not True:
            error = f"Apps Script answered: {result.get('error')}"
    except (httpx.HTTPError, ValueError, AttributeError) as exc:
        error = f"{type(exc).__name__}: {exc}"
    with conn:
        conn.execute(
            "UPDATE outbox SET attempts = attempts + 1, last_error = ?, delivered_at = ? WHERE id = ?",
            (error, None if error else now_iso(), outbox_id),
        )
    return error is None
