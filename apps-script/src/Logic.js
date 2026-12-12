const COLUMNS = {
  timestamp: "Timestamp",
  email: "Email Address",
  type: "Request Type",
  details: "Details",
  priority: "Priority",
  requestId: "Request ID",
  status: "Status",
  dueAt: "Due At",
  apiId: "API ID",
  syncStatus: "Sync Status",
  lastError: "Last Error",
};
const FORM_FIELDS = ["timestamp", "email", "type", "details", "priority"];
const REQUEST_TYPES = ["access", "equipment", "software"];
const SLA_HOURS = { high: 24, normal: 72, low: 120 };
const STATUSES = ["new", "in_progress", "done", "rejected"];
const OPEN_STATUSES = ["new", "in_progress"];
const SIGNATURE_WINDOW_SECONDS = 300;

function normalize(value) {
  return String(value).trim().toLowerCase();
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch (err) {
    return undefined;
  }
}

function rowToRecord(headers, values) {
  const record = {};
  for (const [key, header] of Object.entries(COLUMNS)) {
    const index = headers.indexOf(header);
    record[key] = index === -1 ? "" : values[index];
  }
  return record;
}

function cellsFor(headers, patch) {
  return Object.keys(patch).map((key) => {
    const index = headers.indexOf(COLUMNS[key]);
    if (index === -1) throw new Error("Missing column: " + COLUMNS[key]);
    return [index + 1, patch[key]];
  });
}

function missingHeaders(headers) {
  const missing = Object.keys(COLUMNS).filter((key) => !headers.includes(COLUMNS[key]));
  return {
    form: missing.filter((key) => FORM_FIELDS.includes(key)).map((key) => COLUMNS[key]),
    automation: missing.filter((key) => !FORM_FIELDS.includes(key)).map((key) => COLUMNS[key]),
  };
}

function validateRequest(record) {
  const errors = [];
  if (isNaN(new Date(record.timestamp).getTime())) errors.push("Timestamp is not a date");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(record.email).trim())) errors.push("Email Address is invalid");
  if (!REQUEST_TYPES.includes(normalize(record.type))) errors.push("Request Type must be one of: " + REQUEST_TYPES.join(", "));
  const details = String(record.details).trim();
  if (!details || details.length > 2000) errors.push("Details must be 1 to 2000 characters");
  if (!Object.keys(SLA_HOURS).includes(normalize(record.priority))) errors.push("Priority must be one of: " + Object.keys(SLA_HOURS).join(", "));
  return errors;
}

function dueAt(submittedAt, priority) {
  return new Date(new Date(submittedAt).getTime() + SLA_HOURS[normalize(priority)] * 3600 * 1000);
}

function toRequestPayload(record) {
  return {
    request_id: record.requestId,
    email: String(record.email).trim(),
    type: normalize(record.type),
    details: String(record.details).trim(),
    priority: normalize(record.priority),
    submitted_at: new Date(record.timestamp).toISOString(),
    due_at: new Date(record.dueAt).toISOString(),
  };
}

function needsSync(record) {
  return Boolean(record.timestamp) && (!record.requestId || record.syncStatus === "pending" || record.syncStatus === "failed");
}

function asciiJson(value) {
  return JSON.stringify(value).replace(/[\u007f-￿]/g, (char) => "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0"));
}

function toHex(signedBytes) {
  return signedBytes.map((byte) => ((byte + 256) % 256).toString(16).padStart(2, "0")).join("");
}

function signMessage(timestamp, payload, secret, hmac) {
  return toHex(hmac(timestamp + "." + payload, secret));
}

function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function verifyEnvelope(body, secret, nowSeconds, hmac) {
  const envelope = parseJson(body) || {};
  const { timestamp, signature, payload } = envelope;
  if (!Number.isInteger(timestamp) || typeof signature !== "string" || typeof payload !== "string") {
    return { ok: false, error: "envelope needs timestamp, signature and payload" };
  }
  if (Math.abs(nowSeconds - timestamp) > SIGNATURE_WINDOW_SECONDS) return { ok: false, error: "timestamp outside window" };
  if (!safeEqual(signMessage(timestamp, payload, secret, hmac), signature.toLowerCase())) return { ok: false, error: "bad signature" };
  const event = parseJson(payload) || {};
  if (typeof event.event_id !== "string" || typeof event.request_id !== "string" || !STATUSES.includes(event.status)) {
    return { ok: false, error: "payload needs event_id, request_id and a known status" };
  }
  return { ok: true, event };
}

function interpretResponse(code, text) {
  if (code >= 200 && code < 300) return { ok: true, data: parseJson(text) || {} };
  return { ok: false, retryable: code === 429 || code >= 500, error: "HTTP " + code + ": " + String(text).slice(0, 200) };
}

function backoffDelays(retries, baseMs) {
  return Array.from({ length: retries }, (_, i) => baseMs * 2 ** i);
}

function selectOverdue(records, now) {
  return records
    .filter((r) => OPEN_STATUSES.includes(r.status) && r.dueAt && new Date(r.dueAt) < now)
    .sort((a, b) => new Date(a.dueAt) - new Date(b.dueAt));
}

function formatDigest(records, now) {
  const lines = records.map((r) => {
    const hoursLate = Math.floor((now - new Date(r.dueAt)) / 3600000);
    return [r.requestId, normalize(r.type), normalize(r.priority), r.email, r.status, hoursLate + "h overdue"].join(" | ");
  });
  return {
    subject: records.length + " IT request(s) past due",
    body: "Open requests past their due time:\n\n" + lines.join("\n"),
  };
}

if (typeof module !== "undefined") {
  module.exports = {
    COLUMNS, STATUSES, rowToRecord, cellsFor, missingHeaders, validateRequest, dueAt, toRequestPayload, needsSync,
    asciiJson, toHex, signMessage, safeEqual, verifyEnvelope, interpretResponse, backoffDelays, selectOverdue, formatDigest,
  };
}
