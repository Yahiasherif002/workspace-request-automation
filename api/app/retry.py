from app import callbacks, db


def main() -> int:
    conn = db.connect()
    pending = [row["id"] for row in conn.execute("SELECT id FROM outbox WHERE delivered_at IS NULL ORDER BY id")]
    failed = sum(not callbacks.deliver(conn, outbox_id) for outbox_id in pending)
    conn.close()
    print(f"resent {len(pending)}, failed {failed}")
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
