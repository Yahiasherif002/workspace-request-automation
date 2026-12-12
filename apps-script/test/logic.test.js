const test = require("node:test");
const assert = require("node:assert/strict");
const vectors = require("../../test-vectors/hmac.json");
const logic = require("../src/Logic.js");
const { signedHmac } = require("./fakes.js");

const SECRET = "test-secret-not-a-real-key";
const VALID = { timestamp: "2026-12-01T08:00:00Z", email: "staff@example.com", type: "Equipment", details: "New laptop", priority: "High" };

function envelope(payload, timestamp, secret = SECRET) {
  return JSON.stringify({ timestamp, signature: logic.signMessage(timestamp, payload, secret, signedHmac), payload });
}

test("signatures match the shared test vectors", () => {
  for (const v of vectors) assert.equal(logic.signMessage(v.timestamp, v.payload, v.secret, signedHmac), v.signature, v.name);
});

test("toHex converts signed bytes like Apps Script returns", () => {
  assert.equal(logic.toHex([0, 15, 127, -128, -1]), "000f7f80ff");
});

test("validateRequest accepts a valid row and lists every problem in a bad one", () => {
  assert.deepEqual(logic.validateRequest(VALID), []);
  const errors = logic.validateRequest({ timestamp: "", email: "nope", type: "Coffee", details: " ", priority: "constructor" });
  assert.equal(errors.length, 5);
  assert.equal(logic.validateRequest({ ...VALID, details: "x".repeat(2001) }).length, 1);
});

test("dueAt adds the SLA for the priority", () => {
  assert.equal(logic.dueAt(VALID.timestamp, "High").toISOString(), "2026-12-02T08:00:00.000Z");
  assert.equal(logic.dueAt(VALID.timestamp, "low").toISOString(), "2026-12-06T08:00:00.000Z");
});

test("rows map by header name, not by position", () => {
  const headers = ["Priority", "Timestamp", "Request ID", "Email Address"];
  const record = logic.rowToRecord(headers, ["High", "t", "abc", "a@b.co"]);
  assert.equal(record.priority, "High");
  assert.equal(record.requestId, "abc");
  assert.equal(record.details, "");
  assert.deepEqual(logic.cellsFor(headers, { requestId: "x", priority: "Low" }), [[3, "x"], [1, "Low"]]);
  assert.throws(() => logic.cellsFor(headers, { apiId: 1 }), /Missing column: API ID/);
  assert.deepEqual(logic.missingHeaders(headers), {
    form: ["Request Type", "Details"],
    automation: ["Status", "Due At", "API ID", "Sync Status", "Last Error"],
  });
});

test("needsSync picks unprocessed, pending and failed rows only", () => {
  assert.equal(logic.needsSync({ timestamp: "t", requestId: "" }), true);
  assert.equal(logic.needsSync({ timestamp: "t", requestId: "a", syncStatus: "failed" }), true);
  assert.equal(logic.needsSync({ timestamp: "t", requestId: "a", syncStatus: "pending" }), true);
  assert.equal(logic.needsSync({ timestamp: "t", requestId: "a", syncStatus: "synced" }), false);
  assert.equal(logic.needsSync({ timestamp: "t", requestId: "a", syncStatus: "error" }), false);
  assert.equal(logic.needsSync({ timestamp: "", requestId: "" }), false);
});

test("asciiJson escapes non-ASCII so the signed bytes do not depend on charset", () => {
  const text = logic.asciiJson({ details: "طابعة café 😀" });
  assert.match(text, /^[\x00-\x7f]*$/);
  assert.deepEqual(JSON.parse(text), { details: "طابعة café 😀" });
});

test("verifyEnvelope accepts a fresh valid envelope", () => {
  const payload = JSON.stringify({ event_id: "e1", request_id: "r1", status: "done" });
  const result = logic.verifyEnvelope(envelope(payload, 1000), SECRET, 1100, signedHmac);
  assert.equal(result.ok, true);
  assert.equal(result.event.status, "done");
});

test("verifyEnvelope rejects stale, future, tampered and malformed envelopes", () => {
  const payload = JSON.stringify({ event_id: "e1", request_id: "r1", status: "done" });
  const check = (body, now = 1000) => logic.verifyEnvelope(body, SECRET, now, signedHmac).error;
  assert.equal(check(envelope(payload, 1000), 1301), "timestamp outside window");
  assert.equal(check(envelope(payload, 1400)), "timestamp outside window");
  assert.equal(check(envelope(payload, 1000, "other-secret")), "bad signature");
  assert.equal(check(envelope(payload, 1000).replace("done", "rejected")), "bad signature");
  assert.equal(check("not json"), "envelope needs timestamp, signature and payload");
  assert.equal(check(JSON.stringify({ timestamp: "1000", signature: "x", payload })), "envelope needs timestamp, signature and payload");
  const unknownStatus = JSON.stringify({ event_id: "e1", request_id: "r1", status: "lost" });
  assert.equal(check(envelope(unknownStatus, 1000)), "payload needs event_id, request_id and a known status");
});

test("interpretResponse retries only 429 and 5xx", () => {
  assert.deepEqual(logic.interpretResponse(201, '{"id":7}'), { ok: true, data: { id: 7 } });
  for (const code of [429, 500, 503]) assert.equal(logic.interpretResponse(code, "").retryable, true);
  for (const code of [400, 401, 404, 422]) assert.equal(logic.interpretResponse(code, "").retryable, false);
});

test("backoffDelays doubles from the base", () => {
  assert.deepEqual(logic.backoffDelays(3, 1000), [1000, 2000, 4000]);
});

test("selectOverdue keeps open requests past due, oldest first", () => {
  const now = new Date("2026-12-10T00:00:00Z");
  const records = [
    { requestId: "late", status: "new", dueAt: "2026-12-09T00:00:00Z", type: "Access", priority: "High", email: "a@x.co" },
    { requestId: "later", status: "in_progress", dueAt: "2026-12-08T00:00:00Z", type: "Software", priority: "Low", email: "b@x.co" },
    { requestId: "done", status: "done", dueAt: "2026-12-01T00:00:00Z" },
    { requestId: "future", status: "new", dueAt: "2026-12-11T00:00:00Z" },
    { requestId: "invalid", status: "invalid", dueAt: "" },
  ];
  const overdue = logic.selectOverdue(records, now);
  assert.deepEqual(overdue.map((r) => r.requestId), ["later", "late"]);
  const digest = logic.formatDigest(overdue, now);
  assert.equal(digest.subject, "2 IT request(s) past due");
  assert.match(digest.body, /later \| software \| low \| b@x\.co \| in_progress \| 48h overdue/);
});
