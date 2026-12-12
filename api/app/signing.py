import hashlib
import hmac
import time

WINDOW_SECONDS = 300


def sign(secret: str, timestamp: str, payload: bytes) -> str:
    return hmac.new(secret.encode(), timestamp.encode() + b"." + payload, hashlib.sha256).hexdigest()


def verify(secret: str, timestamp: str, payload: bytes, signature: str, now: float | None = None) -> bool:
    try:
        age = abs((time.time() if now is None else now) - int(timestamp))
    except ValueError:
        return False
    return age <= WINDOW_SECONDS and hmac.compare_digest(sign(secret, timestamp, payload).encode(), signature.lower().encode())
