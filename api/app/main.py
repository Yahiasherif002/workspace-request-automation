import hmac
import os
import sqlite3
from collections.abc import Iterator
from datetime import datetime
from typing import Literal

from fastapi import Depends, FastAPI, Header, HTTPException, Query, Request, Response
from pydantic import BaseModel, Field, ValidationError

from app import callbacks, db, signing

Status = Literal["new", "in_progress", "done", "rejected"]
RequestType = Literal["access", "equipment", "software"]

app = FastAPI(title="Workspace Request API")


class NewRequest(BaseModel):
    request_id: str = Field(min_length=1, max_length=64)
    email: str = Field(pattern=r"^[^@\s]+@[^@\s]+\.[^@\s]+$", max_length=254)
    type: RequestType
    details: str = Field(min_length=1, max_length=2000)
    priority: Literal["low", "normal", "high"]
    submitted_at: datetime
    due_at: datetime


class StatusChange(BaseModel):
    status: Status


def get_db() -> Iterator[sqlite3.Connection]:
    conn = db.connect()
    try:
        yield conn
    finally:
        conn.close()


def require_admin(authorization: str = Header("")) -> None:
    expected = f"Bearer {os.environ['ADMIN_TOKEN']}"
    if not hmac.compare_digest(authorization.encode(), expected.encode()):
        raise HTTPException(401, "invalid admin token")


@app.get("/health")
def health() -> dict:
    return {"status": "ok"}


@app.post("/webhooks/sheets", status_code=201)
async def sheets_webhook(
    request: Request,
    response: Response,
    x_timestamp: str = Header(),
    x_signature: str = Header(),
    conn: sqlite3.Connection = Depends(get_db),
) -> dict:
    body = await request.body()
    if not signing.verify(os.environ["SHARED_SECRET"], x_timestamp, body, x_signature):
        raise HTTPException(401, "invalid signature or timestamp")
    try:
        item = NewRequest.model_validate_json(body)
    except ValidationError as exc:
        raise HTTPException(422, exc.errors(include_url=False, include_context=False, include_input=False))
    with conn:
        cursor = conn.execute(
            """INSERT INTO requests (request_id, email, type, details, priority, submitted_at, due_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(request_id) DO NOTHING""",
            (item.request_id, item.email, item.type, item.details, item.priority,
             item.submitted_at.isoformat(), item.due_at.isoformat(), db.now_iso()),
        )
    if cursor.rowcount == 0:
        response.status_code = 200
    return dict(conn.execute("SELECT * FROM requests WHERE request_id = ?", (item.request_id,)).fetchone())


@app.get("/requests", dependencies=[Depends(require_admin)])
def list_requests(
    status: Status | None = None,
    type: RequestType | None = None,
    email: str | None = None,
    limit: int = Query(50, ge=1, le=500),
    conn: sqlite3.Connection = Depends(get_db),
) -> list[dict]:
    filters = {column: value for column, value in {"status": status, "type": type, "email": email}.items() if value}
    where = " WHERE " + " AND ".join(f"{column} = ?" for column in filters) if filters else ""
    rows = conn.execute(f"SELECT * FROM requests{where} ORDER BY id DESC LIMIT ?", (*filters.values(), limit))
    return [dict(row) for row in rows]


@app.patch("/requests/{id}", dependencies=[Depends(require_admin)])
def update_status(id: int, change: StatusChange, conn: sqlite3.Connection = Depends(get_db)) -> dict:
    with conn:
        updated = conn.execute("UPDATE requests SET status = ?, updated_at = ? WHERE id = ?", (change.status, db.now_iso(), id))
        if updated.rowcount == 0:
            raise HTTPException(404, "request not found")
        row = conn.execute("SELECT * FROM requests WHERE id = ?", (id,)).fetchone()
        outbox_id = callbacks.queue(conn, row)
    return {**dict(row), "callback_delivered": callbacks.deliver(conn, outbox_id)}
