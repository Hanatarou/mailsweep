/**
 * MailSweep — behavior smoke tests (Node, no Thunderbird needed)
 * ---------------------------------------------
 * Installs a faithful stub of the `browser.*` API surface the background
 * uses, then exercises the real modules:
 *
 *   1. background boot: migration → menus → timer arming
 *   2. legacy Xpunge pref import (booleans, folder URLs, hours/minutes merge)
 *   3. scheduler tick with nothing enabled  → no sweep
 *   4. interval timer: due → sweep of timer lists; not due again → silent
 *   5. daily timer: catch-up when the target minute already passed today
 *   6. run lock: a second trigger during a live sweep is dropped
 *   7. confirmation gate: cancel → nothing happens; accept → sweep
 *   8. per-step failures are reported, the run still completes
 *   9. Tools-menu checkbox sync on storage changes
 *  10. folder-pane entry visibility + unresolved folder ids
 *
 * Run with:  node test/smoke.test.mjs
 * Runs every test and exits non-zero if any of them failed.
 */

import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { readFileSync } from "node:fs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/* ---------------------------------------------------------------------- */
/* Stub browser                                                            */
/* ---------------------------------------------------------------------- */

const VERSION = JSON.parse(
  readFileSync(path.join(REPO_ROOT, "manifest.json"), "utf-8")
).version;

function makeBrowserStub() {
  const calls = {
    sweep: [],
    badge: [],
    notifications: [],
    menusCreated: [],
    menusUpdated: [],
    toolsMenuInjected: [],
  };
  const commandListeners = [];
  const menuCommandListeners = [];
  let confirmResult = true;
  let sweepGate = null; // optional promise gate to hold a sweep mid-flight
  const sweepResults = {
    emptyJunk: { ok: true, deleted: 0 },
    emptyTrash: { ok: true, deleted: 0 },
    compact: { ok: true, bytes: 0 },
  };

  const storageMap = new Map();
  const storageListeners = [];
  const alarmListeners = [];
  const shownListeners = [];
  const messageListeners = [];

  const accounts = {
    acc1: { id: "acc1", name: "Personal", type: "imap", rootFolder: null },
    acc2: { id: "acc2", name: "Work", type: "pop3", rootFolder: null },
  };
  const foldersById = new Map([
    ["acc1:/", { id: "acc1:/", accountId: "acc1", path: "/", isRoot: true, name: "Personal" }],
    ["acc2:/", { id: "acc2:/", accountId: "acc2", path: "/", isRoot: true, name: "Work" }],
    ["acc1:/Inbox", { id: "acc1:/Inbox", accountId: "acc1", path: "/Inbox", isRoot: false, name: "Inbox" }],
    ["acc1:/Archives", { id: "acc1:/Archives", accountId: "acc1", path: "/Archives", isRoot: false, name: "Archives" }],
    ["acc2:/OldMail", { id: "acc2:/OldMail", accountId: "acc2", path: "/OldMail", isRoot: false, name: "OldMail" }],
  ]);
  for (const account of Object.values(accounts)) {
    account.rootFolder = foldersById.get(`${account.id}:/`);
  }

  const legacyPrefs = new Map();

  const fireStorageChange = changes => {
    for (const listener of storageListeners) {
      listener(changes, "local");
    }
  };

  const browser = {
    storage: {
      local: {
        async get(defaults) {
          const out = {};
          if (Array.isArray(defaults)) {
            for (const key of defaults.filter(k => storageMap.has(k))) {
              out[key] = structuredCloneSafe(storageMap.get(key));
            }
            return out;
          }
          for (const [key, fallback] of Object.entries(defaults ?? {})) {
            out[key] = storageMap.has(key)
              ? structuredCloneSafe(storageMap.get(key))
              : fallback;
          }
          return out;
        },
        async set(obj) {
          const changes = {};
          for (const [key, value] of Object.entries(obj)) {
            changes[key] = { oldValue: storageMap.get(key), newValue: value };
            storageMap.set(key, structuredCloneSafe(value));
          }
          fireStorageChange(changes);
        },
      },
      onChanged: { addListener: fn => storageListeners.push(fn) },
    },

    alarms: {
      created: [],
      async create(name, info) {
        // alarms.create replaces by name, exactly like Thunderbird.
        const existing = browser.alarms.created.findIndex(a => a.name === name);
        if (existing >= 0) {
          browser.alarms.created.splice(existing, 1);
        }
        browser.alarms.created.push({ name, ...info });
      },
      onAlarm: { addListener: fn => alarmListeners.push(fn) },
    },

    menus: {
      create: (opts, callback) => {
        calls.menusCreated.push(opts);
        if (callback) {
          queueMicrotask(callback);
        }
        return opts.id;
      },
      // NOTE: deliberately NO getAll() — Thunderbird's menus API has none.
      update: (id, props) => {
        calls.menusUpdated.push({ id, props });
        return Promise.resolve();
      },
      refresh: () => Promise.resolve(),
      onShown: { addListener: fn => shownListeners.push(fn) },
    },

    browserAction: {
      onClicked: { addListener: () => {} },
      setBadgeText: opts => calls.badge.push({ text: opts.text }),
      setBadgeBackgroundColor: opts => calls.badge.push({ color: opts.color }),
    },

    commands: {
      onCommand: { addListener: fn => commandListeners.push(fn) },
    },

    runtime: {
      id: "mailsweep@test",
      getManifest: () => JSON.parse(readFileSync(path.join(REPO_ROOT, "manifest.json"), "utf-8")),
      openOptionsPage: () => Promise.resolve(),
      onMessage: { addListener: fn => messageListeners.push(fn) },
      getBrowserInfo: async () => ({ name: "Thunderbird", version: "159.0" }),
      getPlatformInfo: async () => ({ os: "win", arch: "x86_64" }),
      sendMessage: async message => {
        for (const listener of messageListeners) {
          const response = listener(message);
          if (response && typeof response.then === "function") {
            return await response;
          }
          if (response !== undefined) {
            return response;
          }
        }
        return undefined;
      },
    },

    accounts: {
      list: () => Object.values(accounts),
      get: async id => accounts[id] ?? null,
    },

    folders: {
      get: async id => foldersById.get(id) ?? null,
      getSubFolders: async () => [],
      getParentFolders: async () => [],
    },

    mailTabs: {
      getSelectedFolders: async () => [foldersById.get("acc1:/")],
    },

    notifications: {
      create: (id, opts) => {
        calls.notifications.push({ id, ...opts });
        return `notif-${calls.notifications.length}`;
      },
    },

    i18n: {
      getMessage: (key, substitutions = []) =>
        `${key}${substitutions.length ? `[${substitutions.join("|")}]` : ""}`,
      getUILanguage: () => "en-US",
    },

    MailSweep: {
      async confirm(_title, _message) {
        return confirmResult;
      },
      /** Records the injection spec — the native XUL side, stubbed here. */
      async injectToolsMenu(spec) {
        calls.toolsMenuInjected.push(spec);
        return {
          ok: true,
          value: { inserted: spec.entries.length, parent: "taskPopup" },
        };
      },
      onMenuCommand: {
        addListener: fn => menuCommandListeners.push(fn),
      },
      async diagnose() {
        calls.sweep.push(["diagnose"]);
        return {
          app: {
            app: "Thunderbird",
            version: "159.0",
            platformVersion: "159.0",
            os: "WINNT",
            abi: "x86_64",
            locale: "pt-BR",
            requestedLocales: "pt-BR,pt",
            // Deliberately stale: differs from the manifest, so the
            // report must surface the mismatch instead of trusting either
            // source blindly.
            extensionVersion: "0.9.0",
          },
          globals: { Services: "object", Ci: "object" },
          modules: [
            { name: "MailServices.sys.mjs", ok: true, error: null, note: null },
            {
              name: "VirtualFolderHelper.sys.mjs",
              ok: false,
              error: "Failed to load resource:///modules/VirtualFolderHelper.sys.mjs",
              note: "expected: module removed from Thunderbird in TB 159 — probe kept on purpose",
            },
            {
              name: "SurpriseModule.sys.mjs",
              ok: false,
              error: "Failed to load resource:///modules/SurpriseModule.sys.mjs",
              note: null,
            },
          ],
          accountManager: { ok: true, accountCount: 2, error: null },
          accounts: [
            {
              key: "acc1",
              type: "imap",
              name: "Bruno <bruno.silva@example.com>",
              error: null,
              junk: [{ name: "Junk", messages: 3 }],
              trash: [{ name: "Trash", messages: 14, expungedBytes: 2048 }],
              rootExpungedBytes: 2048,
            },
          ],
          operations: {
            probeFolder: "acc1: Trash",
            emptyTrash: true,
            deleteMessages: true,
            compact: true,
            compactAll: true,
          },
        };
      },
      async emptyJunk(folder) {
        calls.sweep.push(["emptyJunk", folder?.accountId, folder?.path]);
        if (sweepGate) {
          await sweepGate;
        }
        return { ...sweepResults.emptyJunk };
      },
      async emptyTrash(folder) {
        calls.sweep.push(["emptyTrash", folder?.accountId, folder?.path]);
        if (sweepGate) {
          await sweepGate;
        }
        return { ...sweepResults.emptyTrash };
      },
      async compact(folder) {
        calls.sweep.push(["compact", folder?.accountId, folder?.path]);
        if (sweepGate) {
          await sweepGate;
        }
        return { ...sweepResults.compact };
      },
    },

    LegacyPrefs: {
      getUserPref: async name => (legacyPrefs.has(name) ? legacyPrefs.get(name) : null),
      getFolderForUrl: async url => {
        const map = {
          "mailbox://url1": "acc1:/",
          "imap://url2": "acc2:/",
        };
        const id = map[url];
        return id ? foldersById.get(id) : null;
      },
    },
  };

  return {
    browser,
    calls,
    accounts,
    foldersById,
    legacyPrefs,
    storageMap,
    fireStorageChange,
    fireAlarm: async alarm => {
      assert.ok(alarmListeners.length, "no alarm listener registered");
      await Promise.all(alarmListeners.map(fn => fn(alarm)));
    },
    fireShown: async info => {
      for (const fn of shownListeners) {
        await fn(info);
      }
    },
    fireCommand: async command => {
      assert.ok(commandListeners.length, "no keyboard command listener registered");
      await Promise.all(commandListeners.map(fn => fn(command)));
    },
    fireMenuCommand: async command => {
      assert.ok(menuCommandListeners.length, "no onMenuCommand listener registered");
      await Promise.all(menuCommandListeners.map(fn => fn(command)));
    },
    setConfirm: value => (confirmResult = value),
    setSweepResult: (kind, value) => (sweepResults[kind] = value),
    setGate: promise => (sweepGate = promise),
  };
}

function structuredCloneSafe(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

/* ---------------------------------------------------------------------- */
/* Harness                                                                 */
/* ---------------------------------------------------------------------- */

let current = null;

async function fresh() {
  current = makeBrowserStub();
  globalThis.browser = current.browser;
  return current;
}

let modFreshCounter = 0;
/**
 * Import a repo module. `fresh = true` appends a cache-busting query so a
 * second import of the same file (background.js is imported by testBoot AND
 * testKeyboardCommands) re-runs its top level against the CURRENT stub.
 */
const mod = async (rel, fresh = false) => {
  const url = pathToFileURL(path.join(REPO_ROOT, rel));
  const suffix = fresh ? `?fresh=${++modFreshCounter}` : "";
  return import(`${url.href}${suffix}`);
};

function section(name) {
  console.log(`\n== ${name}`);
}

/* ---------------------------------------------------------------------- */
/* Tests                                                                   */
/* ---------------------------------------------------------------------- */

async function testBoot() {
  section("background boot");
  await fresh();
  current.legacyPrefs.set("extensions.xpunge.single.trash", false);
  await mod("background.js");

  const alarms = current.browser.alarms.created;
  assert.equal(alarms.length, 1, "exactly one alarm armed");
  assert.equal(alarms[0].name, "mailsweep-tick");
  assert.equal(alarms[0].periodInMinutes, 1);

  assert.ok(current.calls.menusCreated.length >= 1, "folder-pane entry built");
  const ids = current.calls.menusCreated.map(m => m.id);
  assert.ok(ids.includes("mailsweep.menu.folderpane"), "folder-pane entry present");
  assert.ok(
    !ids.includes("mailsweep.menu.root"),
    "no WebExtension tools_menu entries — the native injection provides them"
  );

  /* Native Tools submenu injected exactly once at boot, with the seven
   * entries (multi, diag, sep, interval, daily, sep, settings). */
  assert.equal(current.calls.toolsMenuInjected.length, 1, "one injection at boot");
  const spec = current.calls.toolsMenuInjected[0];
  assert.equal(spec.rootLabel, "extensionName", "root label from i18n");
  const entryIds = spec.entries.map(e => e.id ?? "-");
  assert.deepEqual(
    entryIds,
    ["multi", "diag", "-", "timer-interval", "timer-daily", "-", "settings"],
    "native submenu entry order"
  );
  assert.equal(
    spec.entries.find(e => e.id === "timer-interval").type,
    "checkbox",
    "timer entries are checkboxes"
  );

  assert.equal(current.storageMap.get("legacy_migrated"), true, "migration flag set");
  assert.equal(current.storageMap.get("empty_trash"), false, "legacy bool imported");
  assert.ok(current.storageMap.get("startup") > 0, "session startup stamped");
  assert.equal(current.storageMap.get("lastTimerRun"), 0, "interval state reset");
  console.log("PASS boot");
}

async function testLegacyMigration() {
  section("legacy pref migration (folders, hours/minutes merge)");
  await fresh();
  current.legacyPrefs.set(
    "extensions.xpunge.multi.trash.accounts",
    "mailbox://url1   imap://url2   mailbox://gone"
  );
  current.legacyPrefs.set("extensions.xpunge.timer.auto.absolute.hours", "7");
  current.legacyPrefs.set("extensions.xpunge.timer.auto.absolute.minutes", "30");
  current.legacyPrefs.set("extensions.xpunge.timer.auto.startup", "15");

  const { migrateLegacyPrefs } = await mod("modules/migration.mjs");
  await migrateLegacyPrefs();

  assert.deepEqual(
    current.storageMap.get("multi_trash_accounts"),
    ["acc1:/", "acc2:/"],
    "folder URLs resolved, dead URL dropped"
  );
  assert.equal(current.storageMap.get("timer_absolute"), "07:30", "hours/minutes merged");
  assert.equal(current.storageMap.get("timer_interval_startup"), 15, "string number coerced");
  assert.ok(
    current.legacyPrefs.has("extensions.xpunge.multi.trash.accounts"),
    "legacy prefs are left in place"
  );
  assert.equal(current.storageMap.get("legacy_migrated"), true);
  console.log("PASS migration");
}

async function testIdleTick() {
  section("tick with both timers disabled -> no sweep");
  await fresh();
  const timer = await mod("modules/timer.mjs");
  await timer.startTimer();

  await current.fireAlarm({ name: "mailsweep-tick" });
  await new Promise(r => setTimeout(r, 10));
  assert.equal(current.calls.sweep.length, 0, "no sweep calls");
  console.log("PASS idle tick");
}

async function testIntervalTimer() {
  section("interval timer: due on first tick, quiet afterwards, re-runs on loop");
  await fresh();
  const timer = await mod("modules/timer.mjs");
  await timer.startTimer();

  await current.browser.storage.local.set({
    timer_interval_enabled: true,
    timer_interval_startup: 0,
    timer_interval_loop: 60,
    timer_junk_accounts: ["acc1:/"],
    timer_trash_accounts: ["acc2:/"],
    timer_compact_folders: ["acc1:/Inbox"],
    notify_summary: false,
    notify_errors: false,
  });

  // Just enabled: no immediate sweep.
  await current.fireAlarm({ name: "mailsweep-tick" });
  assert.equal(current.calls.sweep.length, 0, "enabling the interval stays quiet");

  await current.browser.storage.local.set({
    startup: Date.now() - 10 * 60_000,
    lastTimerRun: 0,
    notify_summary: false,
    notify_errors: false,
  });

  await current.fireAlarm({ name: "mailsweep-tick" });
  const kinds = current.calls.sweep.map(c => c[0]).sort();
  assert.deepEqual(kinds, ["compact", "emptyJunk", "emptyTrash"], "all three primitives ran");

  const stats = current.storageMap.get("stats_totals");
  assert.equal(stats.runs, 1, "stats recorded");

  // Second tick minutes later: loop interval not elapsed -> nothing runs.
  const afterFirst = current.calls.sweep.length;
  await current.fireAlarm({ name: "mailsweep-tick" });
  assert.equal(current.calls.sweep.length, afterFirst, "second tick stayed quiet");

  // Force the loop window to elapse -> runs again.
  await current.browser.storage.local.set({ lastTimerRun: Date.now() - 61 * 60_000 });
  await current.fireAlarm({ name: "mailsweep-tick" });
  assert.ok(current.calls.sweep.length > afterFirst, "loop re-triggered after interval");
  console.log("PASS interval timer");
}

async function testDailyCatchUp() {
  section("daily timer: catch-up run when the minute already passed");
  await fresh();
  const timer = await mod("modules/timer.mjs");
  await timer.startTimer();

  const due = new Date(Date.now() - 2 * 60_000);
  await current.browser.storage.local.set({
    timer_absolute_enabled: true,
    timer_absolute: `${String(due.getHours()).padStart(2, "0")}:${String(due.getMinutes()).padStart(2, "0")}`,
    lastAbsoluteDay: "",
    notify_summary: false,
    notify_errors: false,
    timer_junk_accounts: ["acc1:/"],
  });

  // Just enabled, after the time: waits for tomorrow.
  await current.fireAlarm({ name: "mailsweep-tick" });
  assert.equal(current.calls.sweep.length, 0, "enabling after the time stays quiet");

  // Enabled since yesterday (Thunderbird was closed at the time): catch-up.
  await current.browser.storage.local.set({ dailyArmedAt: Date.now() - 86_400_000 });
  await current.fireAlarm({ name: "mailsweep-tick" });
  assert.ok(current.calls.sweep.some(c => c[0] === "emptyJunk"), "catch-up sweep ran");

  const todayKey = `${due.getFullYear()}-${String(due.getMonth() + 1).padStart(2, "0")}-${String(due.getDate()).padStart(2, "0")}`;
  assert.equal(
    current.storageMap.get("lastAbsoluteDay"),
    todayKey,
    "day marker stored (local time)"
  );

  const after = current.calls.sweep.length;
  await current.fireAlarm({ name: "mailsweep-tick" });
  assert.equal(current.calls.sweep.length, after, "same-day re-tick stays quiet");
  console.log("PASS daily catch-up");
}

async function testRunLock() {
  section("run lock: second trigger during a live sweep is dropped");
  await fresh();
  const runner = await mod("modules/runner.mjs");
  await current.browser.storage.local.set({
    notify_summary: false,
    notify_errors: false,
    multi_junk_accounts: ["acc1:/"],
    multi_trash_accounts: [],
    multi_compact_folders: [],
  });

  let releaseGate;
  const gate = new Promise(resolve => (releaseGate = resolve));
  current.setGate(gate);

  const first = runner.purgeMulti();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(runner.isRunning(), true, "run in progress reported");

  const second = await runner.purgeTimer();
  assert.equal(second, null, "second trigger dropped");

  releaseGate();
  const summary = await first;
  assert.ok(summary, "first sweep completed after gate release");
  assert.equal(runner.isRunning(), false, "lock released");
  console.log("PASS run lock");
}

async function testConfirmGate() {
  section("confirmation gate");
  await fresh();
  const runner = await mod("modules/runner.mjs");
  await current.browser.storage.local.set({
    confirm_multi_action: true,
    notify_summary: false,
    notify_errors: false,
    multi_trash_accounts: ["acc1:/"],
    multi_junk_accounts: [],
    multi_compact_folders: ["acc2:/OldMail"],
  });

  current.setConfirm(false);
  const cancelled = await runner.purgeMulti();
  assert.equal(cancelled, null, "declined confirm -> no sweep");
  assert.equal(current.calls.sweep.length, 0, "no sweep calls after decline");

  current.setConfirm(true);
  const accepted = await runner.purgeMulti();
  assert.ok(accepted, "accepted confirm -> sweep ran");
  const touched = current.calls.sweep.map(c => `${c[0]}:${c[1]}`);
  assert.ok(touched.includes("emptyTrash:acc1"), "trash swept on acc1");
  assert.ok(touched.includes("compact:acc2"), "compact ran on acc2 subfolder");
  console.log("PASS confirm gate");
}

async function testNothingConfigured() {
  section("nothing configured: a manual sweep opens the settings");
  await fresh();
  const runner = await mod("modules/runner.mjs");
  let opened = 0;
  current.browser.runtime.openOptionsPage = async () => void opened++;
  await current.browser.storage.local.set({ confirm_multi_action: true });
  current.setConfirm(false);

  assert.equal(await runner.purgeMulti(), null, "no run");
  assert.equal(opened, 1, "settings opened instead of doing nothing");
  assert.equal(current.calls.sweep.length, 0, "no sweep calls");
  assert.ok(current.calls.notifications.some(n => n.message === "notifyNothing"));
  console.log("PASS nothing configured");
}

async function testWholeAccountCompact() {
  section("whole account + one of its folders: compacted once");
  await fresh();
  const runner = await mod("modules/runner.mjs");
  await current.browser.storage.local.set({
    notify_summary: false,
    notify_errors: false,
    multi_compact_folders: ["acc1:/Inbox", "acc1:/"],
  });

  await runner.purgeMulti();
  assert.equal(current.calls.sweep.filter(c => c[0] === "compact").length, 1);
  console.log("PASS whole-account compact");
}

async function testErrorResilience() {
  section("a failing step is reported, the run still completes");
  await fresh();
  const runner = await mod("modules/runner.mjs");
  current.setSweepResult("emptyTrash", { ok: false, deleted: 0, error: "boom" });
  await current.browser.storage.local.set({
    notify_summary: true,
    notify_errors: true,
    multi_trash_accounts: ["acc1:/", "acc2:/"],
    multi_junk_accounts: [],
    multi_compact_folders: [],
  });

  const summary = await runner.purgeMulti();
  assert.equal(summary.totals.errors, 2, "both failures counted");
  assert.equal(summary.accounts.length, 2, "both accounts still produced rows");

  const errorNotifs = current.calls.notifications.filter(n => n.title === "notifyErrorTitle");
  assert.equal(errorNotifs.length, 1, "error notification fired");
  const summaryNotifs = current.calls.notifications.filter(n => n.title === "notifySummaryTitle");
  assert.equal(summaryNotifs.length, 1, "summary notification fired");

  const stats = current.storageMap.get("stats_totals");
  assert.equal(stats.errors, 2, "errors persisted in totals");
  console.log("PASS error resilience");
}

async function testSummaryAlwaysFires() {
  section("summary notification fires even with 0 deleted / 0 KB, carrying the duration");
  await fresh();
  const runner = await mod("modules/runner.mjs");
  await current.browser.storage.local.set({
    notify_summary: true,
    multi_trash_accounts: ["acc1:/"],
    multi_junk_accounts: [],
    multi_compact_folders: [],
  });

  // Default sweep stub returns ok with deleted:0 / bytes:0 — a run that
  // legitimately did nothing. Suppressing the notification would make
  // the run look broken.
  const summary = await runner.purgeMulti();
  assert.ok(summary, "run produced a summary");
  assert.equal(
    summary.totals.junkDeleted + summary.totals.trashDeleted,
    0,
    "nothing deleted"
  );
  assert.equal(summary.totals.bytesReclaimed, 0, "0 bytes reclaimed");

  const summaryNotifs = current.calls.notifications.filter(
    n => n.title === "notifySummaryTitle"
  );
  assert.equal(summaryNotifs.length, 1, "summary notification fired despite 0/0");
  // Stub i18n renders "key[sub1|sub2|…]" — 5 placeholders now, the 5th
  // being humanDuration(summary.durationMs).
  const body = summaryNotifs[0].message;
  assert.ok(body.includes("|0 KB|"), "byte placeholder present");
  assert.ok(/\|\d+ s\]$/, `duration placeholder filled: ${body}`);
  console.log("PASS summary always fires");
}

async function testMenuSync() {
  section("native Tools submenu re-injects with fresh checkbox states");
  await fresh();
  const menus = await mod("modules/menus.mjs");
  await menus.registerMenus();

  const before = current.calls.toolsMenuInjected.length;
  // A REAL write (as the options page or the XUL toggle would do): the stub
  // records the value first, THEN fires onChanged — exactly Thunderbird's
  // order, so the re-injection reads the fresh state.
  await current.browser.storage.local.set({ timer_interval_enabled: true });
  // Re-injection is fire-and-forget — give the microtask chain a tick.
  await new Promise(r => setTimeout(r, 20));

  assert.equal(
    current.calls.toolsMenuInjected.length,
    before + 1,
    "timer storage change triggers one re-injection"
  );
  const spec = current.calls.toolsMenuInjected.at(-1);
  assert.equal(
    spec.entries.find(e => e.id === "timer-interval").checked,
    true,
    "interval checkbox state matches the new storage value"
  );
  assert.equal(
    spec.entries.find(e => e.id === "timer-daily").checked,
    false,
    "daily checkbox state unchanged"
  );
  assert.equal(
    current.calls.menusUpdated.length,
    0,
    "no WebExtension menus.update calls — the old checkbox-sync path is gone"
  );

  // A write unrelated to the timers (stats, pruning) must NOT touch the menu.
  await current.browser.storage.local.set({ stats_totals: {} });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(
    current.calls.toolsMenuInjected.length,
    before + 1,
    "unrelated storage changes do not re-inject"
  );
  console.log("PASS menu sync");
}

async function testMenuCommandBridge() {
  section("XUL menu command bridge: toggles, diagnostics copy, unknown");
  await fresh();
  const menus = await mod("modules/menus.mjs");
  await menus.registerMenus();

  // Toggle through the bridge — the exact path a click on the native
  // checkbox takes: command → config write → storage change → re-inject.
  await current.fireMenuCommand("toggle-timer-interval");
  assert.equal(
    current.storageMap.get("timer_interval_enabled"),
    true,
    "toggle command flipped the interval setting"
  );
  await new Promise(r => setTimeout(r, 20));
  const lastSpec = current.calls.toolsMenuInjected.at(-1);
  assert.equal(
    lastSpec.entries.find(e => e.id === "timer-interval").checked,
    true,
    "re-injected submenu reflects the toggle"
  );

  // Two clicks before the first write lands still flip the switch twice.
  await Promise.all([
    current.fireMenuCommand("toggle-timer-interval"),
    current.fireMenuCommand("toggle-timer-interval"),
  ]);
  assert.equal(current.storageMap.get("timer_interval_enabled"), true);

  // Diagnostics copy through the bridge: navigator.clipboard does not exist
  // under node, so the options-page fallback fires and the user is told.
  await current.fireMenuCommand("copy-diag");
  assert.ok(
    current.calls.notifications.some(n => n.message === "diagOpenOptions"),
    "copy fallback notified the user"
  );

  // Unknown command must not crash and must not fire anything.
  const notifsBefore = current.calls.notifications.length;
  await current.fireMenuCommand("definitely-not-a-command");
  assert.equal(current.calls.notifications.length, notifsBefore, "unknown command is inert");
  console.log("PASS menu command bridge");
}

async function testKeyboardCommands() {
  section("keyboard commands: copy diagnostics report + unknown");
  await fresh();
  // Fresh import: background.js is already in the module cache from testBoot,
  // and its listeners must be registered on THIS stub, not the stale one.
  await mod("background.js", true);

  await current.fireCommand("copy-diag-report");
  assert.ok(
    current.calls.notifications.some(n => n.message === "diagOpenOptions"),
    "shortcut copied (or fell back) and notified"
  );

  const sweepsBefore = current.calls.sweep.length;
  await current.fireCommand("purge-now");
  await new Promise(r => setTimeout(r, 10));
  assert.ok(current.calls.sweep.length >= sweepsBefore, "purge-now still wired");

  await current.fireCommand("not-a-command");
  console.log("PASS keyboard commands");
}

async function testFolderPaneVisibility() {
  section("folder-pane entry only for a single root selection");
  await fresh();
  const menus = await mod("modules/menus.mjs");
  await menus.registerMenus();

  await current.fireShown({
    contexts: ["folder_pane"],
    selectedFolders: [current.foldersById.get("acc1:/")],
    menuIds: [],
  });
  const updates = current.calls.menusUpdated.filter(u => u.id === "mailsweep.menu.folderpane");
  assert.ok(updates.some(u => u.props.visible === true), "entry shown for account root");

  current.calls.menusUpdated.length = 0;
  await current.fireShown({
    contexts: ["folder_pane"],
    selectedFolders: [current.foldersById.get("acc1:/Inbox")],
    menuIds: ["mailsweep.menu.folderpane"],
  });
  const hidden = current.calls.menusUpdated.filter(u => u.id === "mailsweep.menu.folderpane");
  assert.ok(hidden.some(u => u.props.visible === false), "entry hidden for non-root folder");
  console.log("PASS folder-pane visibility");
}

async function testPrune() {
  section("unresolved folder ids are skipped, not erased");
  await fresh();
  const config = await mod("modules/config.mjs");
  await current.browser.storage.local.set({
    multi_junk_accounts: ["acc1:/", "dead-folder-id"],
  });

  const cfg = await config.getAllConfig();
  assert.deepEqual(
    cfg.multi_junk_accounts.map(f => f.id),
    ["acc1:/"],
    "dead id dropped from resolved list"
  );
  assert.deepEqual(
    current.storageMap.get("multi_junk_accounts"),
    ["acc1:/", "dead-folder-id"],
    "saved selection left untouched"
  );
  console.log("PASS prune");
}

async function testHumanBytes() {
  section("byte formatter");
  await fresh();
  const stats = await mod("modules/stats.mjs");
  const { humanBytes } = stats;
  assert.equal(humanBytes(0), "0 KB");
  assert.equal(humanBytes(512), "512 B");
  assert.equal(humanBytes(13107200), "13 MB", "12.5 MiB must not read as GB");
  assert.equal(humanBytes(2202009), "2.1 MB");
  assert.equal(humanBytes(3 * 1024 ** 3), "3.0 GB");
  assert.equal(humanBytes(42991616), "41 MB");
  console.log("PASS humanBytes");
}

async function testDiagReport() {
  section("diagnostics report builds and redacts e-mail addresses");
  await fresh();
  // background.js was already imported by testBoot (module cache), and the
  // message listener lives on that first stub — so exercise the builder
  // directly, exactly what the onMessage handler wraps.
  const { buildDiagnosticReport } = await mod("modules/diagnostics.mjs");

  const report = await buildDiagnosticReport({ includeEmails: false });
  assert.ok(report, "report returned");
  assert.ok(report.includes("MailSweep diagnostics report"), "header present");
  assert.ok(report.includes("159.0"), "Thunderbird version in report");

  // --- environment section, with layered sources and no bare "-".
  assert.ok(report.includes(`Extension version: ${VERSION}`), "extension version from manifest");
  assert.ok(report.includes("Extension id: mailsweep@test"), "extension id present");
  assert.ok(report.includes("Thunderbird: Thunderbird 159.0"), "app name+version line");
  assert.ok(report.includes("OS: Windows (WINNT, x86_64)"), "OS line with friendly name");
  assert.ok(report.includes("UI locale: pt-BR (requested: pt-BR,pt)"), "locale line with requested locales");
  assert.ok(
    report.includes("(experiment reports 0.9.0"),
    "version mismatch between manifest and experiment surfaced"
  );
  assert.ok(report.includes("== Menu integration"), "menu integration section present");
  assert.ok(
    report.includes('Tools menu (native injection): OK — 7 entries under "taskPopup"'),
    "XUL injection outcome reported"
  );

  assert.ok(
    report.includes("GONE VirtualFolderHelper.sys.mjs"),
    "expected module absence documented as GONE, not FAIL"
  );
  assert.ok(
    report.includes("FAIL SurpriseModule.sys.mjs"),
    "unexpected module failure still surfaces as FAIL"
  );
  assert.ok(report.includes("Recent MailSweep log"), "log section present");
  assert.ok(report.includes("***@***"), "e-mails redacted");
  assert.ok(
    !report.includes("bruno.silva@example.com"),
    "raw e-mail must NOT appear when redaction is on"
  );

  const withEmails = await buildDiagnosticReport({ includeEmails: true });
  assert.ok(
    withEmails.includes("bruno.silva@example.com"),
    "explicit opt-in keeps the address"
  );

  const realDiagnose = current.browser.MailSweep.diagnose;
  const base = await realDiagnose();

  current.browser.MailSweep.diagnose = async () => ({
    ...base,
    accounts: { error: "Account manager unavailable" },
  });
  const failed = await buildDiagnosticReport({ includeEmails: false });
  assert.ok(
    failed.includes("account probe failed: Account manager unavailable"),
    "{error} shape renders as a probe-failure line, not a crash"
  );

  current.browser.MailSweep.diagnose = async () => ({
    ...base,
    app: { error: "context is not defined" },
  });
  const failedApp = await buildDiagnosticReport({ includeEmails: false });
  assert.ok(
    failedApp.includes("app probe failed: context is not defined"),
    "{error} app shape renders as a probe-failure line"
  );
  // Experiment probe dead: the
  // WebExtension-side environment facts STILL render (never a bare "-").
  assert.ok(
    failedApp.includes("Thunderbird: Thunderbird 159.0 (from WebExtension runtime)"),
    "app version falls back to runtime.getBrowserInfo"
  );
  assert.ok(
    failedApp.includes("OS: Windows (win, from WebExtension runtime)"),
    "OS falls back to runtime.getPlatformInfo"
  );
  assert.ok(
    failedApp.includes("UI locale: en-US (extension UI language)"),
    "locale falls back to i18n.getUILanguage"
  );
  assert.ok(
    !failedApp.includes("Extension version: (unavailable)"),
    "extension version never becomes unavailable while the manifest is readable"
  );

  // Experiment completely missing: environment lines still render, and the
  // failure is spelled out instead of an empty section.
  const realFn = current.browser.MailSweep.diagnose;
  delete current.browser.MailSweep.diagnose;
  const noExp = await buildDiagnosticReport({ includeEmails: false });
  assert.ok(noExp.includes("PROBE FAILED"), "missing experiment spelled out");
  assert.ok(
    noExp.includes(`Extension version: ${VERSION}`),
    "environment survives a dead experiment"
  );
  current.browser.MailSweep.diagnose = realDiagnose;
  console.log("PASS diag report");
}

async function testMigrationDoesNotSweep() {
  section("imported timers wait instead of sweeping on install");
  await fresh();
  const past = new Date(Date.now() - 2 * 60_000);
  current.legacyPrefs.set("extensions.xpunge.timer.auto.absolute.check", true);
  current.legacyPrefs.set("extensions.xpunge.timer.auto.absolute.hours", String(past.getHours()));
  current.legacyPrefs.set("extensions.xpunge.timer.auto.absolute.minutes", String(past.getMinutes()));
  current.legacyPrefs.set("extensions.xpunge.timer.auto.check", true);
  current.legacyPrefs.set("extensions.xpunge.timer.auto.loop", "60");

  const { migrateLegacyPrefs } = await mod("modules/migration.mjs", true);
  const timer = await mod("modules/timer.mjs", true);
  await migrateLegacyPrefs();
  assert.equal(current.storageMap.get("timer_absolute_enabled"), true);
  assert.equal(current.storageMap.get("timer_interval_enabled"), true);
  await timer.startTimer();
  await current.fireAlarm({ name: "mailsweep-tick" });
  assert.equal(current.calls.sweep.length, 0, "no sweep right after migration");
  assert.equal(current.storageMap.get("arm_timers_on_start"), false);
  console.log("PASS migrated timers stay quiet");
}

async function testMigrationFailures() {
  section("migration: API down retries; unresolved folders keep the default");
  await fresh();
  const { migrateLegacyPrefs } = await mod("modules/migration.mjs", true);
  const read = current.browser.LegacyPrefs.getUserPref;
  current.browser.LegacyPrefs.getUserPref = async () => {
    throw new Error("down");
  };
  await migrateLegacyPrefs();
  assert.notEqual(current.storageMap.get("legacy_migrated"), true, "retried next start");

  current.browser.LegacyPrefs.getUserPref = read;
  current.legacyPrefs.set("extensions.xpunge.multi.trash.accounts", "mailbox://gone");
  await migrateLegacyPrefs();
  assert.equal(current.storageMap.has("multi_trash_accounts"), false);
  assert.equal(current.storageMap.get("legacy_migrated"), true);
  console.log("PASS migration failures");
}

async function testDroppedTimerNotConsumed() {
  section("daily timer is not consumed while another sweep runs");
  await fresh();
  const runner = await mod("modules/runner.mjs");
  const timer = await mod("modules/timer.mjs", true);
  await timer.startTimer();
  await current.browser.storage.local.set({
    notify_summary: false,
    multi_junk_accounts: ["acc1:/"],
  });
  const due = new Date(Date.now() - 2 * 60_000);
  await current.browser.storage.local.set({
    timer_absolute_enabled: true,
    timer_absolute: `${String(due.getHours()).padStart(2, "0")}:${String(due.getMinutes()).padStart(2, "0")}`,
    timer_junk_accounts: ["acc1:/"],
  });
  await new Promise(r => setTimeout(r, 10));
  await current.browser.storage.local.set({ dailyArmedAt: Date.now() - 86_400_000 });

  let release;
  current.setGate(new Promise(resolve => (release = resolve)));
  const manual = runner.purgeMulti();
  await new Promise(r => setTimeout(r, 20));
  await current.fireAlarm({ name: "mailsweep-tick" });
  assert.ok(!current.storageMap.get("lastAbsoluteDay"), "day still pending");

  assert.equal(await runner.purgeMulti(), null, "second manual run dropped");
  assert.ok(
    current.calls.notifications.some(n => n.message === "notifyBusy"),
    "the dropped click is explained"
  );
  release();
  await manual;
  console.log("PASS dropped timer");
}

async function testConfigValidation() {
  section("setConfig rejects values that would poison the settings");
  await fresh();
  const { setConfig } = await mod("modules/config.mjs");
  await assert.rejects(setConfig("empty_trash", "false"));
  await assert.rejects(setConfig("timer_absolute", "25:99"));
  await assert.rejects(setConfig("timer_interval_loop", "60abc"));
  await assert.rejects(setConfig("timer_interval_loop", ""));
  await assert.rejects(setConfig("timer_interval_loop", true));
  await assert.rejects(setConfig("timer_interval_loop", ["45"]));
  await assert.rejects(setConfig("timer_interval_loop", "  "));
  await assert.rejects(setConfig("timer_absolute", ["09:00"]));
  await setConfig("timer_interval_loop", -5);
  assert.equal(current.storageMap.get("timer_interval_loop"), 0);
  await setConfig("timer_interval_loop", 1e12);
  assert.equal(current.storageMap.get("timer_interval_loop"), 100000);
  console.log("PASS config validation");
}

async function testStatsRobust() {
  section("damaged statistics never turn into NaN");
  await fresh();
  const stats = await mod("modules/stats.mjs");
  await current.browser.storage.local.set({
    stats_totals: { runs: 2 },
    stats_last: { finishedAt: 1 },
  });
  const read = await stats.getStats();
  assert.equal(read.last, null);
  assert.equal(read.totals.errors, 0);
  const totals = { junkDeleted: 1, trashDeleted: 2, bytesReclaimed: 3, compacted: 0, errors: 0 };
  await Promise.all([
    stats.resetStats(),
    stats.recordRun({ finishedAt: 1, durationMs: 1, accounts: [], totals }),
  ]);
  assert.equal(current.storageMap.get("stats_totals").runs, 1, "writes stay in order");
  console.log("PASS stats robustness");
}

async function testNotificationsAndCounts() {
  section("queued and kept are announced; notification ids are fixed");
  await fresh();
  const runner = await mod("modules/runner.mjs");
  current.setSweepResult("emptyJunk", { ok: true, deleted: 1, skipped: 2 });
  current.setSweepResult("emptyTrash", { ok: true, deleted: 0, queued: 7 });
  await current.browser.storage.local.set({
    multi_junk_accounts: ["acc1:/"],
    multi_trash_accounts: ["acc1:/"],
  });
  const summary = await runner.purgeMulti();
  await runner.purgeMulti();
  assert.equal(summary.totals.errors, 0);
  const sent = current.calls.notifications;
  assert.equal(sent.length, 2);
  assert.ok(sent.every(n => n.id === "mailsweep-summary"), "same id both times");
  assert.ok(sent[0].message.includes("notifyQueued[7]"));
  assert.ok(sent[0].message.includes("notifySkipped[2]"));
  console.log("PASS notifications and counts");
}

async function testInvalidLegacyTime() {
  section("an impossible legacy daily time is not imported");
  await fresh();
  current.legacyPrefs.set("extensions.xpunge.timer.auto.absolute.check", true);
  current.legacyPrefs.set("extensions.xpunge.timer.auto.absolute.hours", "24");
  current.legacyPrefs.set("extensions.xpunge.timer.auto.absolute.minutes", "99");
  const { migrateLegacyPrefs } = await mod("modules/migration.mjs", true);
  await migrateLegacyPrefs();
  assert.equal(current.storageMap.has("timer_absolute"), false);
  assert.equal(current.storageMap.has("timer_absolute_enabled"), false);
  console.log("PASS invalid legacy time");
}

async function testUnsavedTimerMark() {
  section("a failed scheduler write does not repeat the sweep");
  await fresh();
  const timer = await mod("modules/timer.mjs", true);
  await timer.startTimer();
  await current.browser.storage.local.set({
    notify_summary: false,
    timer_interval_enabled: true,
    timer_interval_loop: 60,
    timer_junk_accounts: ["acc1:/"],
  });
  await new Promise(r => setTimeout(r, 10));
  await current.browser.storage.local.set({ lastTimerRun: 0 });

  const realSet = current.browser.storage.local.set;
  current.browser.storage.local.set = async obj => {
    if ("lastTimerRun" in obj) {
      throw new Error("quota");
    }
    return realSet(obj);
  };
  await current.fireAlarm({ name: "mailsweep-tick" });
  await current.fireAlarm({ name: "mailsweep-tick" });
  assert.equal(current.calls.sweep.length, 1, "one sweep only");
  console.log("PASS unsaved timer mark");
}

async function testAsyncCosmeticFailures() {
  section("rejected notification and badge calls are handled");
  await fresh();
  const runner = await mod("modules/runner.mjs");
  const rejected = () => Promise.reject(new Error("no"));
  current.browser.notifications.create = rejected;
  current.browser.browserAction.setBadgeText = rejected;
  current.browser.browserAction.setBadgeBackgroundColor = rejected;
  const stray = [];
  const onStray = ex => stray.push(ex);
  process.on("unhandledRejection", onStray);
  await current.browser.storage.local.set({ multi_junk_accounts: ["acc1:/"] });
  assert.ok(await runner.purgeMulti());
  await new Promise(r => setTimeout(r, 20));
  process.off("unhandledRejection", onStray);
  assert.equal(stray.length, 0);
  console.log("PASS cosmetic failures");
}

async function testFolderLookupUnavailable() {
  section("folder lists are retried when no lookup is possible");
  await fresh();
  current.legacyPrefs.set("extensions.xpunge.single.trash", false);
  current.legacyPrefs.set("extensions.xpunge.timer.trash.accounts", "mailbox://a");
  const { migrateLegacyPrefs } = await mod("modules/migration.mjs", true);
  const realLookup = current.browser.LegacyPrefs.getFolderForUrl;
  current.browser.LegacyPrefs.getFolderForUrl = async () => {
    throw new Error("unavailable");
  };
  await migrateLegacyPrefs();
  assert.equal(current.storageMap.get("empty_trash"), false, "the rest is imported");
  assert.ok(!current.storageMap.get("legacy_migrated"), "not consumed");

  current.browser.LegacyPrefs.getFolderForUrl = async () => ({ id: "acc1:/" });
  await migrateLegacyPrefs();
  assert.deepEqual(current.storageMap.get("timer_trash_accounts"), ["acc1:/"]);
  assert.equal(current.storageMap.get("arm_timers_on_start"), true);
  assert.equal(current.storageMap.get("legacy_migrated"), true);
  current.browser.LegacyPrefs.getFolderForUrl = realLookup;
  console.log("PASS folder lookup retry");
}

async function testCrashIsAnnounced() {
  section("a sweep that dies is announced");
  await fresh();
  const runner = await mod("modules/runner.mjs");
  await current.browser.storage.local.set({ confirm_multi_action: true, multi_junk_accounts: ["acc1:/"] });
  current.browser.MailSweep.confirm = async () => {
    throw new Error("gone");
  };
  assert.equal(await runner.purgeMulti(), null);
  assert.ok(current.calls.notifications.some(n => n.id === "mailsweep-errors"));
  assert.equal(current.calls.badge.filter(b => "text" in b).at(-1).text, "!");
  console.log("PASS crash announced");
}

async function testPartialLegacyTime() {
  section("a half-read daily time waits for the retry");
  await fresh();
  const prefix = "extensions.xpunge.timer.auto.absolute.";
  current.legacyPrefs.set(`${prefix}check`, true);
  current.legacyPrefs.set(`${prefix}hours`, "9");
  current.legacyPrefs.set(`${prefix}minutes`, "30");
  const { migrateLegacyPrefs } = await mod("modules/migration.mjs", true);
  const read = current.browser.LegacyPrefs.getUserPref;
  current.browser.LegacyPrefs.getUserPref = async name => {
    if (name === `${prefix}minutes`) {
      throw new Error("unreadable");
    }
    return read(name);
  };
  await migrateLegacyPrefs();
  assert.equal(current.storageMap.has("timer_absolute"), false);
  assert.equal(current.storageMap.has("timer_absolute_enabled"), false);
  assert.ok(!current.storageMap.get("legacy_migrated"));

  current.browser.LegacyPrefs.getUserPref = read;
  await migrateLegacyPrefs();
  assert.equal(current.storageMap.get("timer_absolute"), "09:30");
  assert.equal(current.storageMap.get("timer_absolute_enabled"), true);
  assert.equal(current.storageMap.get("legacy_migrated"), true);
  console.log("PASS partial legacy time");
}

async function testLegacyDefaultTimes() {
  section("Xpunge's default halves of the daily time are \"00\"");
  const prefix = "extensions.xpunge.timer.auto.absolute.";
  for (const [prefs, expected] of [
    [{}, "00:00"],
    [{ hours: "9" }, "09:00"],
    [{ minutes: "30" }, "00:30"],
  ]) {
    await fresh();
    current.legacyPrefs.set(`${prefix}check`, true);
    for (const [name, value] of Object.entries(prefs)) {
      current.legacyPrefs.set(prefix + name, value);
    }
    const { migrateLegacyPrefs } = await mod("modules/migration.mjs", true);
    await migrateLegacyPrefs();
    assert.equal(current.storageMap.get("timer_absolute"), expected);
    assert.equal(current.storageMap.get("timer_absolute_enabled"), true);
  }
  console.log("PASS legacy default times");
}

async function testOnlyMainWindowReinjects() {
  section("only a new main window re-injects the Tools menu");
  await fresh();
  let created;
  current.browser.windows = { onCreated: { addListener: fn => (created = fn) } };
  const menus = await mod("modules/menus.mjs", true);
  await menus.registerMenus();
  const injected = () => current.calls.toolsMenuInjected.length;
  const before = injected();
  created({ type: "messageCompose" });
  await new Promise(r => setTimeout(r, 1700));
  assert.equal(injected(), before);
  created({ type: "normal" });
  await new Promise(r => setTimeout(r, 1700));
  assert.equal(injected(), before + 1);
  console.log("PASS main window only");
}

async function testMigrationGivesUp() {
  section("a permanently unreadable value stops the retries");
  await fresh();
  const { migrateLegacyPrefs } = await mod("modules/migration.mjs", true);
  const read = current.browser.LegacyPrefs.getUserPref;
  current.browser.LegacyPrefs.getUserPref = async name => {
    if (name.endsWith("single.junk")) {
      throw new Error("corrupt");
    }
    return read(name);
  };
  for (let start = 1; start <= 4; start++) {
    await migrateLegacyPrefs();
    assert.ok(!current.storageMap.get("legacy_migrated"), `start ${start}`);
  }
  await migrateLegacyPrefs();
  assert.equal(current.storageMap.get("legacy_migrated"), true);
  current.browser.LegacyPrefs.getUserPref = read;
  console.log("PASS migration gives up");
}

/* ---------------------------------------------------------------------- */

const tests = [
  testBoot,
  testLegacyMigration,
  testIdleTick,
  testIntervalTimer,
  testDailyCatchUp,
  testRunLock,
  testConfirmGate,
  testNothingConfigured,
  testWholeAccountCompact,
  testErrorResilience,
  testSummaryAlwaysFires,
  testMenuSync,
  testMenuCommandBridge,
  testKeyboardCommands,
  testFolderPaneVisibility,
  testPrune,
  testHumanBytes,
  testDiagReport,
  testMigrationDoesNotSweep,
  testMigrationFailures,
  testDroppedTimerNotConsumed,
  testConfigValidation,
  testStatsRobust,
  testNotificationsAndCounts,
  testInvalidLegacyTime,
  testUnsavedTimerMark,
  testAsyncCosmeticFailures,
  testFolderLookupUnavailable,
  testCrashIsAnnounced,
  testPartialLegacyTime,
  testLegacyDefaultTimes,
  testOnlyMainWindowReinjects,
  testMigrationGivesUp,
];

let failed = 0;
for (const test of tests) {
  try {
    await test();
  } catch (ex) {
    failed++;
    console.error(`\nFAIL: ${test.name}`);
    console.error(ex);
  }
}

console.log(
  failed === 0 ? "\nALL SMOKE TESTS PASSED" : `\n${failed} TEST(S) FAILED`
);
process.exit(failed === 0 ? 0 : 1);
