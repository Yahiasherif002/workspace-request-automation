import json
from pathlib import Path

import pytest

from app import signing

VECTORS = json.loads((Path(__file__).parents[2] / "test-vectors" / "hmac.json").read_text(encoding="utf-8"))


@pytest.mark.parametrize("vector", VECTORS, ids=[v["name"] for v in VECTORS])
def test_signature_matches_shared_vector(vector):
    timestamp, payload = str(vector["timestamp"]), vector["payload"].encode()
    assert signing.sign(vector["secret"], timestamp, payload) == vector["signature"]
    assert signing.verify(vector["secret"], timestamp, payload, vector["signature"], now=vector["timestamp"])


def test_verify_enforces_the_five_minute_window():
    v = VECTORS[0]
    args = (v["secret"], str(v["timestamp"]), v["payload"].encode(), v["signature"])
    assert signing.verify(*args, now=v["timestamp"] + 300)
    assert not signing.verify(*args, now=v["timestamp"] + 301)
    assert not signing.verify(*args, now=v["timestamp"] - 301)


def test_verify_rejects_tampering_and_garbage():
    v = VECTORS[0]
    timestamp, payload, now = str(v["timestamp"]), v["payload"].encode(), v["timestamp"]
    assert not signing.verify(v["secret"], timestamp, payload + b" ", v["signature"], now=now)
    assert not signing.verify("other-secret", timestamp, payload, v["signature"], now=now)
    assert not signing.verify(v["secret"], "soon", payload, v["signature"], now=now)
    assert not signing.verify(v["secret"], timestamp, payload, "é", now=now)
