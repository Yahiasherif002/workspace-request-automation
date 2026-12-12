const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function signedHmac(value, key) {
  const bytes = crypto.createHmac("sha256", Buffer.from(key, "utf8")).update(Buffer.from(value, "utf8")).digest();
  return Array.from(bytes, (b) => (b > 127 ? b - 256 : b));
}

function createServices({ grid, properties = {}, fetch }) {
  const state = { lockHeld: false, flushes: 0, sleeps: [], fetches: [], mails: [], triggers: [], cache: new Map(), errors: [] };

  const range = (row, column, numRows = 1, numColumns = 1) => {
    if (row < 1 || column < 1 || numRows < 1 || numColumns < 1) throw new Error("Range dimensions must be at least 1");
    return {
      getRow: () => row,
      getSheet: () => sheet,
      getValues: () =>
        Array.from({ length: numRows }, (_, r) => Array.from({ length: numColumns }, (_, c) => (grid[row - 1 + r] || [])[column - 1 + c] ?? "")),
      setValues(values) {
        if (!state.lockHeld) throw new Error("Sheet write without holding the script lock");
        if (values.length !== numRows || values.some((line) => line.length !== numColumns)) throw new Error("Data does not match range size");
        values.forEach((line, r) => line.forEach((value, c) => {
          grid[row - 1 + r] = grid[row - 1 + r] || [];
          grid[row - 1 + r][column - 1 + c] = value;
        }));
      },
      setValue(value) {
        this.setValues([[value]]);
      },
    };
  };
  const sheet = {
    getRange: range,
    getLastRow: () => grid.length,
    getLastColumn: () => Math.max(...grid.map((line) => line.length)),
  };
  const spreadsheet = { getSheetByName: (name) => (name === "Form Responses 1" ? sheet : null) };

  const services = {
    SpreadsheetApp: { getActiveSpreadsheet: () => spreadsheet, flush: () => state.flushes++ },
    LockService: {
      getScriptLock: () => ({
        waitLock() {
          if (state.lockHeld) throw new Error("Lock already held");
          state.lockHeld = true;
        },
        releaseLock() {
          state.lockHeld = false;
        },
      }),
    },
    PropertiesService: { getScriptProperties: () => ({ getProperty: (key) => properties[key] ?? null }) },
    CacheService: {
      getScriptCache: () => ({
        get(key) {
          const entry = state.cache.get(key);
          return entry && entry.expiresAt > Date.now() ? entry.value : null;
        },
        put(key, value, seconds) {
          if (seconds > 21600) throw new Error("Cache expiration is at most 21600 seconds");
          state.cache.set(key, { value, seconds, expiresAt: Date.now() + seconds * 1000 });
        },
      }),
    },
    UrlFetchApp: {
      fetch(url, params) {
        state.fetches.push({ url, params });
        const reply = fetch(url, params);
        if (!params.muteHttpExceptions && reply.code >= 400) throw new Error("Request failed for " + url + " returned code " + reply.code);
        return { getResponseCode: () => reply.code, getContentText: () => reply.body };
      },
    },
    Utilities: {
      Charset: { UTF_8: "UTF-8" },
      computeHmacSha256Signature: signedHmac,
      getUuid: () => crypto.randomUUID(),
      sleep: (ms) => state.sleeps.push(ms),
    },
    MailApp: { sendEmail: (message) => state.mails.push(message) },
    ContentService: {
      MimeType: { JSON: "JSON" },
      createTextOutput: (content) => ({
        content,
        mimeType: null,
        setMimeType(mimeType) {
          this.mimeType = mimeType;
          return this;
        },
        getContent() {
          return this.content;
        },
      }),
    },
    ScriptApp: {
      getProjectTriggers: () => state.triggers.map((t) => ({ getHandlerFunction: () => t.handler })),
      newTrigger(handler) {
        const trigger = { handler, steps: [] };
        const step = (name) => (...args) => {
          trigger.steps.push([name, ...args.filter((a) => typeof a !== "object")].join(":"));
          return builder;
        };
        const builder = {
          forSpreadsheet: step("forSpreadsheet"),
          onFormSubmit: step("onFormSubmit"),
          timeBased: step("timeBased"),
          everyHours: step("everyHours"),
          everyDays: step("everyDays"),
          atHour: step("atHour"),
          create: () => state.triggers.push(trigger),
        };
        return builder;
      },
    },
    console: { error: (...args) => state.errors.push(args) },
  };
  return { services, state, sheet };
}

function loadAppsScript(services) {
  const context = vm.createContext({ ...services });
  for (const file of ["Logic.js", "Code.js"]) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, "..", "src", file), "utf8"), context, { filename: file });
  }
  return context;
}

module.exports = { signedHmac, createServices, loadAppsScript };
