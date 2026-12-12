# Workspace Request Automation

Staff submit internal IT requests (access, equipment, software) through a Google Form. The answers land in a Google Sheet. An Apps Script project bound to that Sheet validates each row, gives it a request id and sends it to a small Python API. When IT staff change a request's status in the API, the API calls the Apps Script web app back and the Sheet row updates.

This is a proof project. Read [What is verified and what is not](#what-is-verified-and-what-is-not) before relying on it.

## Flow

```mermaid
sequenceDiagram
    actor Staff
    participant Form as Google Form
    participant Sheet as Sheet + Apps Script
    participant API as FastAPI on Cloud Run
    actor IT as IT agent

    Staff->>Form: submit request
    Form->>Sheet: new row fires the installable form-submit trigger
    Sheet->>Sheet: validate, set Request ID, Status=new, Due At (under LockService)
    Sheet->>API: POST /webhooks/sheets with X-Timestamp and X-Signature
    API-->>Sheet: 201 with the API id (200 with the same record on a replay)
    Sheet->>Sheet: write API ID, Sync Status=synced
    IT->>API: PATCH /requests/{id} {"status": "done"}
    API->>API: update request and write an outbox event in one transaction
    API->>Sheet: POST /exec {"timestamp", "signature", "payload"}
    Sheet-->>API: 302 to script.googleusercontent.com
    API->>Sheet: GET the redirect target
    Sheet-->>API: 200 {"ok": true}
    Note over Sheet: hourly trigger retries failed rows<br/>daily trigger emails requests past due
```

## Layout

```
apps-script/
  .clasp.json.example   copy to .clasp.json and set the script id
  src/appsscript.json   V8 runtime, explicit OAuth scopes, web app settings
  src/Logic.js          pure logic; Apps Script globals and a Node module
  src/Code.js           triggers, web app and setup around Apps Script services
  test/fakes.js         in-memory fakes of the Apps Script services used
  test/*.test.js        node:test suites
api/
  app/main.py           FastAPI routes
  app/signing.py        HMAC sign and verify
  app/callbacks.py      outbox and signed callback delivery
  app/retry.py          python -m app.retry
  app/db.py             sqlite3 schema
  tests/                pytest
  Dockerfile            Cloud Run image
test-vectors/hmac.json  HMAC vectors checked by both test suites
```

## Sheet columns

Form questions, with these exact titles: **Request Type** (Access, Equipment, Software), **Details** (paragraph), **Priority** (Low, Normal, High). Turn on "Collect email addresses" so the Sheet gets an **Email Address** column. `setup` appends **Request ID, Status, Due At, API ID, Sync Status, Last Error**. Columns are found by header name, so their order does not matter.

| Column | Values |
| --- | --- |
| Status | `new`, `in_progress`, `done`, `rejected` (set by the API), or `invalid` (failed validation, never sent) |
| Sync Status | `pending`, `synced`, `failed` (network error, 429 or 5xx; retried hourly), `error` (4xx; needs a person) |
| Due At | submission time plus 24 h (High), 72 h (Normal) or 120 h (Low) |

## Run the tests

```sh
node --test "apps-script/test/*.test.js"

cd api
python -m venv .venv
.venv/bin/pip install -r requirements-dev.txt     # Windows: .venv\Scripts\pip
.venv/bin/pytest
```

Node 24 and Python 3.14 were used. The Node tests have no npm dependencies.

## Run the API locally

| Variable | Purpose |
| --- | --- |
| `SHARED_SECRET` | HMAC key, same value as the `SHARED_SECRET` Script Property |
| `ADMIN_TOKEN` | bearer token for `GET /requests` and `PATCH /requests/{id}` |
| `CALLBACK_URL` | the web app `/exec` URL |
| `DATABASE_PATH` | SQLite file, default `requests.db` (`/tmp/requests.db` in the image) |
| `PORT` | listen port inside the container, default 8080 |

```sh
cd api
export SHARED_SECRET=... ADMIN_TOKEN=... CALLBACK_URL=https://script.google.com/macros/s/DEPLOYMENT_ID/exec
.venv/bin/uvicorn app.main:app --reload

curl -H "Authorization: Bearer $ADMIN_TOKEN" "localhost:8000/requests?status=new&type=access"
curl -X PATCH -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" \
  -d '{"status": "done"}' localhost:8000/requests/1
.venv/bin/python -m app.retry    # resend undelivered callbacks; exits 1 if any still fail
```

## Apps Script setup

1. Create the Form and link it to a new Sheet (Responses, Link to Sheets). Keep the tab name `Form Responses 1`.
2. In the Sheet open Extensions, Apps Script. In Project Settings copy the Script ID.
3. Turn on the Apps Script API for your account at <https://script.google.com/home/usersettings>. clasp needs it.
4. Push the code:
   ```sh
   npm install -g @google/clasp
   clasp login
   cd apps-script
   cp .clasp.json.example .clasp.json    # paste the Script ID
   clasp push
   ```
   `rootDir` is `src`, so only `appsscript.json`, `Logic.js` and `Code.js` are uploaded.
5. In Project Settings, Script Properties, add:
   - `API_BASE_URL`, for example `https://workspace-request-api-xxxxx.me-central1.run.app`
   - `SHARED_SECRET`, the same value the API uses
   - `DIGEST_RECIPIENT`, the address for the daily overdue email
6. Run `setup` once from the editor. It asks for the four scopes listed in `appsscript.json`, checks the properties, appends the automation columns and installs three triggers: form submit, hourly retry, and a daily digest that Apps Script runs between 08:00 and 09:00 in the script time zone (Asia/Qatar). Running it again changes nothing.
7. Deploy as a web app: Deploy, New deployment, Web app, execute as Me, access Anyone (or `clasp create-deployment --description v1`, which uses the `webapp` block of the manifest). Put the `/exec` URL into the API's `CALLBACK_URL`. After a code change, update the same deployment (`clasp update-deployment DEPLOYMENT_ID`, or Manage deployments, Edit, New version) so the URL stays the same.

Some Google Workspace admins block web apps that allow anonymous access. If yours does, the callback direction needs a different design.

## Deploy the API to Cloud Run

Not done. These are the steps I would run. `me-central1` is the Doha region.

```sh
gcloud config set project PROJECT_ID
gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com secretmanager.googleapis.com

python -c "import secrets; print(secrets.token_urlsafe(32), end='')" | gcloud secrets create wra-shared-secret --data-file=-
python -c "import secrets; print(secrets.token_urlsafe(32), end='')" | gcloud secrets create wra-admin-token --data-file=-

gcloud iam service-accounts create wra-api
for secret in wra-shared-secret wra-admin-token; do
  gcloud secrets add-iam-policy-binding "$secret" \
    --member="serviceAccount:wra-api@PROJECT_ID.iam.gserviceaccount.com" \
    --role=roles/secretmanager.secretAccessor
done

gcloud run deploy workspace-request-api \
  --source api \
  --region me-central1 \
  --service-account wra-api@PROJECT_ID.iam.gserviceaccount.com \
  --allow-unauthenticated \
  --max-instances 1 \
  --set-env-vars CALLBACK_URL=https://script.google.com/macros/s/DEPLOYMENT_ID/exec \
  --set-secrets SHARED_SECRET=wra-shared-secret:latest,ADMIN_TOKEN=wra-admin-token:latest

gcloud secrets versions access latest --secret wra-shared-secret    # copy into the SHARED_SECRET Script Property
```

Secrets live only in Secret Manager and the Script Properties. Cloud Run mounts them as environment variables, so they never enter the image or the repository.

`--allow-unauthenticated` is needed because Apps Script cannot easily attach an identity token that Cloud Run accepts. The webhook is protected by the HMAC signature and the other routes by the admin token.

SQLite is demo storage here. On Cloud Run the file sits in the instance's in-memory filesystem: it is lost when the instance stops and is not shared between instances, hence `--max-instances 1`. For real use, move to Cloud SQL and run `python -m app.retry` as a Cloud Run job on a Cloud Scheduler cron. With SQLite in `/tmp`, a separate job cannot see the service's file.

## Design decisions

**Signature inside a JSON envelope.** `doPost(e)` gives the script the body but not the request headers. So the API sends `{"timestamp", "signature", "payload"}`, where `payload` is a JSON string. The script verifies the HMAC over exactly those characters, so nothing is re-serialized before checking. In the other direction UrlFetchApp can set headers, so the Sheet sends `X-Timestamp` and `X-Signature` and the API verifies the raw body.

**HMAC-SHA256 over `timestamp.payload` with a 5-minute window.** The signature stops tampering. The timestamp stops anyone from replaying a captured message later. Inside the window, the event id (Sheet side) and the request id (API side) stop duplicates. `Utilities.computeHmacSha256Signature` returns signed bytes (-128 to 127), so `toHex` maps them to 0 to 255 first. The shared vectors prove the JavaScript and Python code produce the same hex.

**Always HTTP 200 from the web app.** ContentService cannot set a status code. The web app answers 200 with `{"ok": true}` or `{"ok": false, "error": "..."}`, and the API checks `ok`. If the web app is not shared with Anyone, Google returns a sign-in HTML page; that fails JSON parsing and counts as a failed delivery.

**A replayed event id is acknowledged, not applied.** The answer is `{"ok": true, "duplicate": true}`. Answering `ok: false` would make the API resend forever a callback that already landed, for example when the Sheet updated but the response was lost. The cache keeps event ids for 10 minutes, longer than the signature window.

**Idempotency in both directions.** The Request ID is created once per row, under the lock, and reused on every resend. The API inserts with `ON CONFLICT(request_id) DO NOTHING` and answers a replay with the existing record and status 200. This covers retries after timeouts, the hourly job, and form-submit triggers that are reported to fire twice for one submission.

**Retries.** Apps Script retries 429, 5xx and network errors three times inside one execution (1 s, 2 s, 4 s), re-signing each attempt with a fresh timestamp. After that the row is `failed` and the hourly trigger tries again. A 4xx means the request itself is wrong and resending cannot fix it, so the row becomes `error` with the API's answer in Last Error.

**LockService around sheet writes.** Every write runs under the script lock, and `SpreadsheetApp.flush()` runs before the lock is released so the next execution reads the new values. Network calls run outside the lock. The fake sheet in the tests refuses any write made without the lock.

**ASCII-only request bodies.** Apps Script sends non-ASCII characters as `\uXXXX` escapes, so the signed bytes do not depend on how UrlFetchApp encodes strings. One shared vector still uses a raw UTF-8 payload to show both HMAC implementations use UTF-8.

**Outbox for callbacks.** The status change and its event commit together; delivery happens after the commit. A newer event for the same request deletes an older undelivered one, so `python -m app.retry` cannot roll a status back.

**Minimal scopes.** `spreadsheets.currentonly` (only the bound Sheet, not all of Drive), `script.external_request`, `script.scriptapp` and `script.send_mail`. Configuration lives only in Script Properties.

**Testable Apps Script.** Pure functions sit in `Logic.js` and take the HMAC function as an argument, so Node can run them. `Code.js` is thin glue around Google services. The handler tests load both files into one `vm` context, the way Apps Script shares one global scope, with fakes standing in for the services.

## Support notes

- **Sync Status `error` or Status `invalid`:** read Last Error. Fix the cells, then clear Request ID. The hourly job processes the row again as new.
- **Sync Status `failed`:** the hourly trigger retries it, at most 20 rows per run. To retry now, run `retryFailedSyncs` from the editor.
- **Script errors:** the editor's Executions page. `doPost` logs exceptions with `console.error` and answers `internal error` so details do not leak to callers.
- **Callbacks not reaching the Sheet:** `SELECT id, request_id, attempts, last_error FROM outbox WHERE delivered_at IS NULL;` then `python -m app.retry`.

## Known limits

- SQLite in `/tmp` on Cloud Run, as described above.
- CacheService is best effort. If it evicts an event id early, a replay inside the 5-minute window applies the same status again, which changes nothing.
- Two PATCH calls on the same request in quick succession can still deliver out of order. The outbox only removes older undelivered events.
- One shared secret for both directions. Rotating it means updating Secret Manager and the Script Property together; there is no overlap window.
- The hourly retry handles at most 20 rows per run to stay inside the 6-minute Apps Script execution limit.
- Writes go cell by cell so they do not overwrite staff edits in other columns of the row. This is fine for a few rows per run and slow for bulk imports.
- Apps Script quotas (UrlFetchApp calls, email recipients, trigger runtime per day) apply and were not measured.
- The sheet name is fixed to `Form Responses 1`.
- Starlette 1.10 warns that its TestClient prefers `httpx2`. The API uses `httpx` for its own calls, and `pytest.ini` silences that one warning.

## What is verified and what is not

Verified on Windows 11 with Node 24.13, Python 3.14.6 and Docker 29.1:

- 24 Node tests pass. They cover the pure logic, plus `setup`, `handleFormSubmit`, `retryFailedSyncs`, `sendOverdueDigest` and `doPost` running against in-memory fakes of SpreadsheetApp, UrlFetchApp, PropertiesService, CacheService, LockService, Utilities (HMAC returns signed bytes like the real one), ScriptApp, MailApp and ContentService.
- 13 pytest tests pass, including the 302 redirect to `script.googleusercontent.com` (simulated with `httpx.MockTransport`) and the outbox retry command.
- Both suites check `test-vectors/hmac.json`, so the JavaScript and Python HMAC code agree.
- The Docker image builds. A container started with `PORT=9090` answered `/health` with 200, ran as uid 10001, stored a signed webhook (201, then 200 on replay) and rejected a bad signature with 401.

Not verified:

- **The Apps Script code has not run inside a real Google account.** That needs the owner's Google login. It is verified only through the Node fakes, which follow Google's documented behavior. The parts most likely to differ in the real service: whether `spreadsheets.currentonly` is enough for the trigger and the web app, `getActiveSpreadsheet()` inside the web app, and UrlFetchApp's exact request encoding.
- **The API is not deployed.** The `gcloud` commands above have not been run.
- The GitHub Actions workflow has not run yet because the repository has no remote.

## License

MIT
