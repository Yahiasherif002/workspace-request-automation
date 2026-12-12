const SHEET_NAME = "Form Responses 1";
const REQUIRED_PROPERTIES = ["API_BASE_URL", "SHARED_SECRET", "DIGEST_RECIPIENT"];
const MAX_RETRIES = 3;
const BASE_DELAY_MS = 1000;
const LOCK_TIMEOUT_MS = 30000;
const REPLAY_TTL_SECONDS = 600;
const RETRY_BATCH = 20;

function setup() {
  REQUIRED_PROPERTIES.forEach(property_);
  const sheet = sheet_();
  withLock_(() => {
    const missing = missingHeaders(headers_(sheet));
    if (missing.form.length) throw new Error("Form columns not found: " + missing.form.join(", "));
    if (missing.automation.length) {
      sheet.getRange(1, sheet.getLastColumn() + 1, 1, missing.automation.length).setValues([missing.automation]);
    }
  });
  const installed = ScriptApp.getProjectTriggers().map((trigger) => trigger.getHandlerFunction());
  const missing = (name) => !installed.includes(name);
  if (missing("handleFormSubmit")) {
    ScriptApp.newTrigger("handleFormSubmit").forSpreadsheet(SpreadsheetApp.getActiveSpreadsheet()).onFormSubmit().create();
  }
  if (missing("retryFailedSyncs")) ScriptApp.newTrigger("retryFailedSyncs").timeBased().everyHours(1).create();
  if (missing("sendOverdueDigest")) ScriptApp.newTrigger("sendOverdueDigest").timeBased().everyDays(1).atHour(8).create();
}

function handleFormSubmit(e) {
  processRow_(e.range.getSheet(), e.range.getRow());
}

function retryFailedSyncs() {
  const sheet = sheet_();
  readRecords_(sheet)
    .filter(({ record }) => needsSync(record))
    .slice(0, RETRY_BATCH)
    .forEach(({ rowNumber }) => processRow_(sheet, rowNumber));
}

function sendOverdueDigest() {
  const now = new Date();
  const overdue = selectOverdue(readRecords_(sheet_()).map(({ record }) => record), now);
  if (!overdue.length) return;
  const digest = formatDigest(overdue, now);
  MailApp.sendEmail({ to: property_("DIGEST_RECIPIENT"), subject: digest.subject, body: digest.body });
}

function doPost(e) {
  try {
    const body = e && e.postData ? e.postData.contents : "";
    const result = verifyEnvelope(body, property_("SHARED_SECRET"), Math.floor(Date.now() / 1000), hmac_);
    return json_(result.ok ? applyEvent_(result.event) : { ok: false, error: result.error });
  } catch (err) {
    console.error(err);
    return json_({ ok: false, error: "internal error" });
  }
}

function processRow_(sheet, rowNumber) {
  const record = withLock_(() => {
    const headers = headers_(sheet);
    const current = rowToRecord(headers, sheet.getRange(rowNumber, 1, 1, headers.length).getValues()[0]);
    if (current.requestId) return current;
    const errors = validateRequest(current);
    const patch = errors.length
      ? { requestId: Utilities.getUuid(), status: "invalid", syncStatus: "", lastError: errors.join("; ") }
      : { requestId: Utilities.getUuid(), status: "new", dueAt: dueAt(current.timestamp, current.priority), syncStatus: "pending", lastError: "" };
    writeFields_(sheet, rowNumber, patch);
    return Object.assign(current, patch);
  });
  if (!needsSync(record)) return;
  const url = property_("API_BASE_URL").replace(/\/+$/, "") + "/webhooks/sheets";
  const outcome = postWithRetry_(url, asciiJson(toRequestPayload(record)), property_("SHARED_SECRET"));
  const patch = outcome.ok
    ? { apiId: outcome.data.id, syncStatus: "synced", lastError: "" }
    : { syncStatus: outcome.retryable ? "failed" : "error", lastError: outcome.error };
  withLock_(() => writeFields_(sheet, rowNumber, patch));
}

function applyEvent_(event) {
  return withLock_(() => {
    const cache = CacheService.getScriptCache();
    const key = "event:" + event.event_id;
    if (cache.get(key)) return { ok: true, duplicate: true };
    const sheet = sheet_();
    const match = readRecords_(sheet).find(({ record }) => record.requestId === event.request_id);
    if (!match) return { ok: false, error: "unknown request_id" };
    writeFields_(sheet, match.rowNumber, { status: event.status });
    cache.put(key, "1", REPLAY_TTL_SECONDS);
    return { ok: true };
  });
}

function postWithRetry_(url, body, secret) {
  let outcome = postOnce_(url, body, secret);
  for (const delay of backoffDelays(MAX_RETRIES, BASE_DELAY_MS)) {
    if (outcome.ok || !outcome.retryable) break;
    Utilities.sleep(delay);
    outcome = postOnce_(url, body, secret);
  }
  return outcome;
}

function postOnce_(url, body, secret) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  let response;
  try {
    response = UrlFetchApp.fetch(url, {
      method: "post",
      contentType: "application/json",
      payload: body,
      headers: { "X-Timestamp": timestamp, "X-Signature": signMessage(timestamp, body, secret, hmac_) },
      muteHttpExceptions: true,
    });
  } catch (err) {
    return { ok: false, retryable: true, error: "Network error: " + err.message };
  }
  return interpretResponse(response.getResponseCode(), response.getContentText());
}

function readRecords_(sheet) {
  const headers = headers_(sheet);
  if (sheet.getLastRow() < 2) return [];
  return sheet
    .getRange(2, 1, sheet.getLastRow() - 1, headers.length)
    .getValues()
    .map((values, i) => ({ record: rowToRecord(headers, values), rowNumber: i + 2 }));
}

function writeFields_(sheet, rowNumber, patch) {
  cellsFor(headers_(sheet), patch).forEach(([column, value]) => sheet.getRange(rowNumber, column).setValue(value));
}

function headers_(sheet) {
  return sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0].map(String);
}

function sheet_() {
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_NAME);
  if (!sheet) throw new Error("Sheet not found: " + SHEET_NAME);
  return sheet;
}

function withLock_(fn) {
  const lock = LockService.getScriptLock();
  lock.waitLock(LOCK_TIMEOUT_MS);
  try {
    return fn();
  } finally {
    SpreadsheetApp.flush();
    lock.releaseLock();
  }
}

function property_(name) {
  const value = PropertiesService.getScriptProperties().getProperty(name);
  if (!value) throw new Error("Script Property " + name + " is not set");
  return value;
}

function hmac_(message, secret) {
  return Utilities.computeHmacSha256Signature(message, secret, Utilities.Charset.UTF_8);
}

function json_(value) {
  return ContentService.createTextOutput(JSON.stringify(value)).setMimeType(ContentService.MimeType.JSON);
}
