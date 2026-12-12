const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { createServices, loadAppsScript, signedHmac } = require("./fakes.js");
const { rowToRecord, signMessage } = require("../src/Logic.js");

const SECRET = "test-secret-not-a-real-key";
const PROPERTIES = { API_BASE_URL: "https://api.example.test/", SHARED_SECRET: SECRET, DIGEST_RECIPIENT: "it-lead@example.com" };
const FORM_HEADERS = ["Timestamp", "Email Address", "Request Type", "Details", "Priority"];
const ROW = [new Date("2026-12-01T08:00:00Z"), "staff@example.com", "Equipment", "Laptop for new hire, café team", "High"];
const DAY = 24 * 3600 * 1000;

function fakeApi() {
  const store = new Map();
  const handler = (url, params) => {
    const expected = crypto.createHmac("sha256", SECRET).update(params.headers["X-Timestamp"] + "." + params.payload).digest("hex");
    if (expected !== params.headers["X-Signature"]) return { code: 401, body: '{"detail":"bad signature"}' };
    const body = JSON.parse(params.payload);
    if (!store.has(body.request_id)) store.set(body.request_id, { id: store.size + 1, ...body });
    return { code: 201, body: JSON.stringify(store.get(body.request_id)) };
  };
  return { store, handler };
}

function world({ rows = [ROW], fetch, properties = PROPERTIES } = {}) {
  const api = fakeApi();
  const props = { ...properties };
  const grid = [FORM_HEADERS.slice(), ...rows.map((row) => row.slice())];
  const fake = createServices({ grid, properties: props, fetch: fetch || api.handler });
  const gs = loadAppsScript(fake.services);
  gs.setup();
  return {
    gs, grid, api, props,
    state: fake.state,
    record: (rowNumber) => rowToRecord(grid[0], grid[rowNumber - 1]),
    submit: (rowNumber) => gs.handleFormSubmit({ range: fake.sheet.getRange(rowNumber, 1, 1, FORM_HEADERS.length) }),
  };
}

function callback(w, event, { timestamp = Math.floor(Date.now() / 1000), secret = SECRET } = {}) {
  const payload = JSON.stringify(event);
  const body = JSON.stringify({ timestamp, signature: signMessage(timestamp, payload, secret, signedHmac), payload });
  const output = w.gs.doPost({ postData: { contents: body } });
  assert.equal(output.mimeType, "JSON");
  return JSON.parse(output.getContent());
}

test("setup adds the automation columns and installs each trigger once", () => {
  const w = world();
  w.gs.setup();
  assert.deepEqual(w.grid[0], [...FORM_HEADERS, "Request ID", "Status", "Due At", "API ID", "Sync Status", "Last Error"]);
  assert.deepEqual(w.state.triggers.map((t) => [t.handler, ...t.steps].join(" ")), [
    "handleFormSubmit forSpreadsheet onFormSubmit",
    "retryFailedSyncs timeBased everyHours:1",
    "sendOverdueDigest timeBased everyDays:1 atHour:8",
  ]);
});

test("setup refuses to run without the Script Properties", () => {
  assert.throws(() => world({ properties: { SHARED_SECRET: SECRET } }), /Script Property API_BASE_URL is not set/);
});

test("form submit assigns an id, sends a signed request and writes the API id back", () => {
  const w = world();
  w.submit(2);
  const row = w.record(2);
  assert.match(row.requestId, /^[0-9a-f-]{36}$/);
  assert.equal(row.status, "new");
  assert.equal(new Date(row.dueAt).toISOString(), "2026-12-02T08:00:00.000Z");
  assert.equal(row.apiId, 1);
  assert.equal(row.syncStatus, "synced");
  assert.equal(row.lastError, "");
  const [{ url, params }] = w.state.fetches;
  assert.equal(url, "https://api.example.test/webhooks/sheets");
  assert.equal(params.muteHttpExceptions, true);
  assert.match(params.payload, /^[\x00-\x7f]*$/);
  assert.equal(JSON.parse(params.payload).details, "Laptop for new hire, café team");
  assert.equal(w.state.lockHeld, false);
  assert.ok(w.state.flushes >= 2);
});

test("a repeated form-submit trigger never creates a second request", () => {
  const w = world();
  w.submit(2);
  const requestId = w.record(2).requestId;
  w.submit(2);
  assert.equal(w.state.fetches.length, 1);
  w.grid[1][w.grid[0].indexOf("Sync Status")] = "pending";
  w.submit(2);
  assert.equal(w.state.fetches.length, 2);
  assert.equal(JSON.parse(w.state.fetches[1].params.payload).request_id, requestId);
  assert.equal(w.api.store.size, 1);
  assert.equal(w.record(2).requestId, requestId);
  assert.equal(w.record(2).apiId, 1);
});

test("invalid rows are marked and never sent", () => {
  const w = world({ rows: [[ROW[0], "not-an-email", "Coffee", "Need beans", "High"]] });
  w.submit(2);
  assert.equal(w.record(2).status, "invalid");
  assert.equal(w.record(2).lastError, "Email Address is invalid; Request Type must be one of: access, equipment, software");
  w.gs.retryFailedSyncs();
  assert.equal(w.state.fetches.length, 0);
});

test("429 and 5xx responses are retried with exponential backoff", () => {
  const replies = [{ code: 503, body: "busy" }, { code: 429, body: "slow down" }];
  const w = world({ fetch: (url, params) => replies.shift() || w.api.handler(url, params) });
  w.submit(2);
  assert.equal(w.state.fetches.length, 3);
  assert.deepEqual(w.state.sleeps, [1000, 2000]);
  assert.equal(w.record(2).syncStatus, "synced");
});

test("4xx responses are not retried and are left for a person", () => {
  const w = world({ fetch: () => ({ code: 422, body: '{"detail":"bad email"}' }) });
  w.submit(2);
  w.gs.retryFailedSyncs();
  assert.equal(w.state.fetches.length, 1);
  assert.deepEqual(w.state.sleeps, []);
  assert.equal(w.record(2).syncStatus, "error");
  assert.equal(w.record(2).lastError, 'HTTP 422: {"detail":"bad email"}');
});

test("network errors are retried, then the hourly job finishes the sync", () => {
  let down = true;
  const second = [new Date("2026-12-01T09:00:00Z"), "other@example.com", "Access", "VPN account", "Normal"];
  const w = world({
    rows: [ROW, second],
    fetch: (url, params) => {
      if (down) throw new Error("DNS error");
      return w.api.handler(url, params);
    },
  });
  w.submit(2);
  assert.equal(w.state.fetches.length, 4);
  assert.deepEqual(w.state.sleeps, [1000, 2000, 4000]);
  assert.equal(w.record(2).syncStatus, "failed");
  assert.equal(w.record(2).lastError, "Network error: DNS error");
  const requestId = w.record(2).requestId;
  down = false;
  w.gs.retryFailedSyncs();
  assert.equal(w.record(2).syncStatus, "synced");
  assert.equal(w.record(2).requestId, requestId);
  assert.equal(w.record(3).syncStatus, "synced");
  assert.equal(w.api.store.size, 2);
});

test("doPost applies a signed status callback", () => {
  const w = world();
  w.submit(2);
  const requestId = w.record(2).requestId;
  assert.deepEqual(callback(w, { event_id: "e1", request_id: requestId, status: "in_progress" }), { ok: true });
  assert.equal(w.record(2).status, "in_progress");
  assert.equal(w.state.cache.get("event:e1").seconds, 600);
});

test("a replayed event id is acknowledged but not applied again", () => {
  const w = world();
  w.submit(2);
  const requestId = w.record(2).requestId;
  callback(w, { event_id: "e1", request_id: requestId, status: "in_progress" });
  callback(w, { event_id: "e2", request_id: requestId, status: "done" });
  assert.deepEqual(callback(w, { event_id: "e1", request_id: requestId, status: "in_progress" }), { ok: true, duplicate: true });
  assert.equal(w.record(2).status, "done");
});

test("doPost answers bad callbacks with ok false in a JSON body", () => {
  const w = world();
  w.submit(2);
  const event = { event_id: "e1", request_id: w.record(2).requestId, status: "done" };
  assert.deepEqual(callback(w, event, { secret: "wrong-secret" }), { ok: false, error: "bad signature" });
  assert.deepEqual(callback(w, event, { timestamp: Math.floor(Date.now() / 1000) - 301 }), { ok: false, error: "timestamp outside window" });
  assert.deepEqual(callback(w, { ...event, request_id: "unknown" }), { ok: false, error: "unknown request_id" });
  assert.deepEqual(JSON.parse(w.gs.doPost({}).getContent()), { ok: false, error: "envelope needs timestamp, signature and payload" });
  delete w.props.SHARED_SECRET;
  assert.deepEqual(callback(w, event), { ok: false, error: "internal error" });
  assert.equal(w.state.errors.length, 1);
  assert.equal(w.record(2).status, "new");
});

test("the daily digest emails only open requests past due", () => {
  const overdue = [new Date(Date.now() - 10 * DAY), "late@example.com", "Access", "VPN", "High"];
  const fresh = [new Date(), "fresh@example.com", "Software", "IDE licence", "Low"];
  const closed = [new Date(Date.now() - 10 * DAY), "closed@example.com", "Equipment", "Mouse", "High"];
  const w = world({ rows: [overdue, fresh, closed] });
  [2, 3, 4].forEach(w.submit);
  callback(w, { event_id: "e1", request_id: w.record(4).requestId, status: "done" });
  w.gs.sendOverdueDigest();
  assert.equal(w.state.mails.length, 1);
  const [mail] = w.state.mails;
  assert.equal(mail.to, "it-lead@example.com");
  assert.equal(mail.subject, "1 IT request(s) past due");
  assert.ok(mail.body.includes(w.record(2).requestId));
  assert.ok(!mail.body.includes("fresh@example.com") && !mail.body.includes("closed@example.com"));

  const quiet = world({ rows: [fresh] });
  quiet.submit(2);
  quiet.gs.sendOverdueDigest();
  assert.equal(quiet.state.mails.length, 0);
});
