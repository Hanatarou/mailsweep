/**
 * MailSweep — Experiment API (parent process)
 * ---------------------------------------------
 * Implements the three sweep primitives the background script drives:
 *
 *   - emptyJunk(folder)  → permanently delete every message in every Junk
 *     folder of an account (batched, so a 100k-message Junk folder never
 *     materialises one giant header array in memory).
 *   - emptyTrash(folder) → empty the account Trash.
 *   - compact(folder)    → compact one folder or a whole account, retrying
 *     automatically while Thunderbird reports NS_MSG_ERROR_BLOCKED_COMPACTION
 *     (pending IMAP offline operations). See compactWithRetry() below.
 *   - diagnose()         → non-destructive capability report: which sandbox
 *     globals exist, which chrome modules import cleanly, which XPCOM
 *     interfaces resolve, and what every account looks like (junk/trash
 *     folders, message counts, reclaimable bytes). This is what powers the
 *     one-click Diagnostics report in the options page.
 *   - injectToolsMenu(spec) / onMenuCommand → builds a native XUL submenu
 *     in the menu bar's Tools menu (tasksMenu ▸ taskPopup) and a subview in
 *     the app menu's Tools view (appMenu-toolsView), and bridges their clicks
 *     back to the background script. The menus API cannot reach the app menu.
 *
 * Design notes:
 *
 * 1. Operations never throw toward the caller. Every primitive returns a
 *    SweepResult; one broken account (detached IMAP, corrupt folder, server
 *    type that changed under us) must not abort a multi-account sweep that
 *    is already halfway through.
 *
 * 2. Sandbox globals vs imports:
 *    all experiment implementation files of an extension are evaluated into
 *    ONE SHARED scope, and on TB 128+ that scope already provides `Services`,
 *    `ExtensionCommon`, `Ci`, `Cc`, `Cr` and `Components` as globals.
 *
 *    Importing gre modules (resource://gre/…) from the sandbox fails. App
 *    modules are not safe at the top level either: they come and go between
 *    versions (VirtualFolderHelper.sys.mjs is gone in TB 159), and a failing
 *    top-level import breaks every API function in the file.
 *
 *    Therefore this file has ZERO top-level imports:
 *      - Services/ExtensionCommon/Ci/Cc/Cr/Components are used as the
 *        sandbox globals they are;
 *      - MailServices is resolved lazily on first use (real import, with an
 *        XPCOM-contract fallback shim — see getMailServices());
 *      - unified ("smart") folders need no handling: their hidden account is
 *        not exposed by the accounts API, so no sweep target can name one;
 *      - every chrome-module import an operation would need is probed inside
 *        try/catch and reported by diagnose() instead of trusted.
 *
 * 3. nsIMsgFolder signatures differ between releases (a msgWindow argument
 *    became a boolean, compactAll gained `expunge`). The calls pass null and
 *    false, which convert to both shapes, so every native operation is
 *    started exactly ONCE — never retried with another argument list, which
 *    could repeat a permanent deletion that had already begun.
 *
 * 4. nsMsgFolder::prettyName is deprecated (TB 141+); localizedName is the
 *    replacement. folderLabel()/serverLabel() keep the same binary running
 *    from TB 128 (original ESR) through current releases.
 *
 * Everything below lives inside an IIFE — the shared scope sees exactly one
 * binding, `var MailSweep`. Regression-tested by test/experiment-scope.test.mjs.
 */

/* global ExtensionCommon, Services, Ci, Cc, Cr, Components, ChromeUtils */

"use strict";

var MailSweep = (() => {
  var LOG_PREFIX = "MAILSWEEP:";

  /**
   * Lazily-resolved MailServices facade. undefined = not resolved yet,
   * null = unresolvable, object = real MailServices or an XPCOM shim.
   */
  let _mailServices;

  /**
   * Resolve MailServices once: prefer the real ESModule import (proven to
   * work from the sandbox on TB 128 through TB 159), fall back to direct
   * XPCOM service contracts for builds where that import stops working.
   * The shim exposes the two members this file uses: accounts and
   * mailSession (contract ids as in MailServices.sys.mjs).
   */
  function getMailServices() {
    if (_mailServices !== undefined) {
      return _mailServices;
    }
    try {
      const { MailServices } = ChromeUtils.importESModule(
        "resource:///modules/MailServices.sys.mjs"
      );
      if (MailServices?.accounts) {
        _mailServices = MailServices;
        return _mailServices;
      }
    } catch (ex) {
      console.warn(
        LOG_PREFIX,
        "MailServices.sys.mjs import failed, falling back to XPCOM contracts:",
        formatError(ex)
      );
    }
    try {
      const part = (contract, iface) => {
        try {
          return Cc[contract].getService(iface);
        } catch {
          return null;
        }
      };
      const shim = {
        accounts: part(
          "@mozilla.org/messenger/account-manager;1",
          Ci.nsIMsgAccountManager
        ),
        mailSession: part(
          "@mozilla.org/messenger/services/session;1",
          Ci.nsIMsgMailSession
        ),
      };
      _mailServices = shim.accounts || shim.mailSession ? shim : null;
    } catch (ex) {
      _mailServices = null;
      console.warn(LOG_PREFIX, "XPCOM MailServices shim failed:", formatError(ex));
    }
    return _mailServices;
  }

  /**
   * Error code Thunderbird returns when a folder has pending IMAP offline
   * operations and cannot be compacted right now (NS_MSG_ERROR_BLOCKED_COMPACTION).
   */
  const NS_MSG_ERROR_BLOCKED_COMPACTION = 0x80550025;

  /**
   * How many times a blocked compaction is retried, and how long (ms) we wait
   * per retry for the folder's OfflineEvents flag to clear before giving up.
   * 5 attempts x 60 s covers slow IMAP servers without hanging a run forever.
   */
  const COMPACT_RETRY_LIMIT = 5;
  const COMPACT_BLOCKED_TIMEOUT_MS = 60_000;

  /**
   * Safety net for UrlListener-based operations. Thunderbird does not call the
   * urlListener for some server types (local/POP3/RSS/Owl emptyTrash), and
   * compaction of an enormous folder could in theory outlive the listener.
   * A stalled promise must never deadlock the whole sweep run, so every
   * listener wait is raced against this watchdog. Generous: real compactions
   * of multi-GB folders legitimately take minutes.
   */
  const LISTENER_WATCHDOG_MS = 30 * 60_000;

  /** Same safety net for deletions (one batch, or one emptyTrash): these are
   * quick, so a silent listener is given up on much sooner. */
  const DELETE_WATCHDOG_MS = 2 * 60_000;
  /** Extra delete wait per message, so a large or slow job is not an "error". */
  const DELETE_MS_PER_MESSAGE = 150;

  /** Pause before retrying a blocked compaction when no folder is flagged. */
  const BLOCKED_RETRY_DELAY_MS = 5_000;

  /** Junk messages are deleted in batches of this size (memory bound). */
  const JUNK_DELETE_BATCH_SIZE = 1000;

  /**
   * Server types whose emptyTrash() never calls the urlListener. The local
   * folder implementation does all of its work before returning, so there is
   * nothing to wait for either.
   */
  const NO_URL_LISTENER_TYPES = new Set(["none", "rss", "pop3", "owl"]);

  /**
   * Best available display name for a folder. localizedName exists since
   * TB 141; on older versions it is undefined and we fall back to name.
   *
   * @param {nsIMsgFolder} folder
   * @returns {string}
   */
  function folderLabel(folder) {
    return folder.localizedName ?? folder.name;
  }

  /**
   * Best available display name for a server across TB versions.
   *
   * @param {nsIMsgIncomingServer} server
   * @returns {string}
   */
  function serverLabel(server) {
    return server.localizedName ?? server.prettyName ?? server.hostName;
  }

  /**
   * Folders that must never be emptied as Junk. Thunderbird flags whatever
   * folder is chosen as the junk destination, so a special folder can end up
   * carrying the Junk flag; deleting its messages permanently would be a
   * disaster.
   */
  function isProtectedFromJunkPurge(folder) {
    const flags = Ci.nsMsgFolderFlags;
    return !!(
      folder.flags &
      (flags.Inbox |
        flags.Trash |
        flags.SentMail |
        flags.Drafts |
        flags.Templates |
        flags.Archive |
        flags.Queue)
    );
  }

  /** Messages in `folder` and below, saved searches excluded. */
  function countMessages(folder) {
    let total = 0;
    for (const item of withSubfolders(folder)) {
      if (item.flags & Ci.nsMsgFolderFlags.Virtual) {
        continue;
      }
      try {
        // -1 means unknown.
        total += Math.max(0, item.getTotalMessages(false));
      } catch {
        // No database yet: the count is only informative.
      }
    }
    return total;
  }

  /**
   * Native operations still running, keyed by folder URI. The watchdog only
   * stops WAITING; Thunderbird may still be working on the folder after the
   * run lock was released, and a second operation must not pile onto it.
   * Entries older than the longest watchdog are treated as abandoned.
   */
  const inFlight = new Map();

  function assertIdle(folder) {
    const started = inFlight.get(folder.URI);
    if (started !== undefined && Date.now() - started < LISTENER_WATCHDOG_MS) {
      throw new Error(
        `An earlier operation on "${folderLabel(folder)}" is still running`
      );
    }
  }

  /** Remember `promise` as the running operation of `folder` until it settles. */
  function track(folder, promise) {
    const uri = folder.URI;
    inFlight.set(uri, Date.now());
    const done = () => inFlight.delete(uri);
    promise.then(done, done);
    return promise;
  }

  /** Armed timers: an unreferenced nsITimer can be collected before firing. */
  const activeTimers = new Set();

  /**
   * Call `onTimeout` after `delayMs`. Uses nsITimer because the
   * experiment sandbox has no window (no setTimeout) — and unlike
   * ChromeUtils.idleDispatch, a real timer cannot fire early while the thread
   * happens to be idle.
   *
   * @returns {{ timer: nsITimer, cancel(): void }}
   */
  function startWatchdog(onTimeout, delayMs) {
    const timer = Cc["@mozilla.org/timer;1"].createInstance(Ci.nsITimer);
    timer.initWithCallback(
      {
        QueryInterface: ChromeUtils.generateQI(["nsITimerCallback"]),
        notify() {
          activeTimers.delete(timer);
          onTimeout();
        },
      },
      delayMs,
      Ci.nsITimer.TYPE_ONE_SHOT
    );
    activeTimers.add(timer);
    return {
      timer,
      cancel() {
        activeTimers.delete(timer);
        try {
          timer.cancel();
        } catch {
          // Already fired — nothing to cancel.
        }
      },
    };
  }

  /**
   * nsIUrlListener that turns OnStopRunningUrl into a settled promise.
   * reject() passes the exitCode through so callers can tell *which* error
   * happened (e.g. NS_MSG_ERROR_BLOCKED_COMPACTION) instead of a bare
   * "undefined" rejection.
   */
  class UrlListener {
    QueryInterface = ChromeUtils.generateQI(["nsIUrlListener"]);

    constructor() {
      this.PromiseWithResolvers = Promise.withResolvers();
      this.settled = false;
    }

    OnStartRunningUrl() {}

    OnStopRunningUrl(_url, exitCode) {
      if (this.settled) {
        // Defensive: a promise settles once.
        return;
      }
      this.settled = true;
      if (Components.isSuccessCode(exitCode)) {
        this.PromiseWithResolvers.resolve();
      } else {
        this.PromiseWithResolvers.reject(exitCode);
      }
    }

    isDone() {
      return this.PromiseWithResolvers.promise;
    }
  }

  /** How long to wait for the deletion of `count` messages. */
  function deleteTimeoutMs(count) {
    return Math.min(
      DELETE_WATCHDOG_MS + Math.max(0, count) * DELETE_MS_PER_MESSAGE,
      LISTENER_WATCHDOG_MS
    );
  }

  /**
   * Race a urlListener promise against the watchdog. Resolves with
   * { ok: true } when the listener settled first; { ok: false, exitCode,
   * error } when the listener rejected (raw xpcom exitCode preserved) or the
   * watchdog fired first (the underlying mail operation, if still running,
   * is left to Thunderbird — we only stop *waiting* for it).
   */
  function withWatchdog(listenerPromise, timeoutMs = LISTENER_WATCHDOG_MS) {
    return new Promise(resolve => {
      let settled = false;
      const settle = value => {
        if (settled) {
          return;
        }
        settled = true;
        watchdog.cancel();
        resolve(value);
      };

      const watchdog = startWatchdog(() => {
        settle({
          ok: false,
          exitCode: null,
          error: `Gave up waiting after ${timeoutMs / 60000} minutes (watchdog)`,
        });
      }, timeoutMs);

      listenerPromise.then(
        () => settle({ ok: true, exitCode: null, error: null }),
        exitCode =>
          settle({ ok: false, exitCode, error: formatError(exitCode) })
      );
    });
  }

  /**
   * Render an arbitrary rejection (xpcom error code, Error, string) as text.
   *
   * @param {*} err
   * @returns {string}
   */
  function formatError(err) {
    if (err instanceof Error) {
      return err.message;
    }
    if (typeof err === "number") {
      // Print both hex and decimal — searchfox lookups want the hex form.
      return `0x${(err >>> 0).toString(16)} (${err})`;
    }
    return String(err);
  }

  /**
   * Wait until the OfflineEvents flag is cleared on `folder`, meaning all
   * pending IMAP operations have been synced and the folder is safe to compact.
   * Resolves when the flag clears; rejects if it does not within
   * COMPACT_BLOCKED_TIMEOUT_MS (real nsITimer — see startWatchdog() for why a
   * plain idleDispatch fallback would be wrong here).
   *
   * @param {nsIMsgFolder} folder
   * @returns {Promise<void>}
   */
  function waitForOfflineEventsClear(folder) {
    return new Promise((resolve, reject) => {
      if (!(folder.flags & Ci.nsMsgFolderFlags.OfflineEvents)) {
        resolve();
        return;
      }

      const mailSession = getMailServices()?.mailSession;
      if (!mailSession) {
        reject(new Error("MailServices.mailSession unavailable"));
        return;
      }

      let done = false;
      const timer = Cc["@mozilla.org/timer;1"].createInstance(Ci.nsITimer);
      const finish = (ok, err) => {
        if (done) {
          return;
        }
        done = true;
        timer.cancel();
        try {
          mailSession.RemoveFolderListener(listener);
        } catch {
          // Session already gone — nothing to detach.
        }
        if (ok) {
          resolve();
        } else {
          reject(err);
        }
      };

      const isClear = () => !(folder.flags & Ci.nsMsgFolderFlags.OfflineEvents);

      const listener = {
        QueryInterface: ChromeUtils.generateQI(["nsIFolderListener"]),
        onFolderIntPropertyChanged(item, property, oldValue, newValue) {
          if (
            property === "FolderFlag" &&
            item instanceof Ci.nsIMsgFolder &&
            // By URI: the notification may hand over another wrapper.
            item.URI === folder.URI &&
            oldValue & Ci.nsMsgFolderFlags.OfflineEvents &&
            !(newValue & Ci.nsMsgFolderFlags.OfflineEvents)
          ) {
            finish(true);
          }
        },
      };

      timer.initWithCallback(
        {
          QueryInterface: ChromeUtils.generateQI(["nsITimerCallback"]),
          notify() {
            finish(
              isClear(),
              new Error(
                `Timed out after ${COMPACT_BLOCKED_TIMEOUT_MS / 1000}s waiting for pending IMAP operations on "${folderLabel(folder)}" to sync`
              )
            );
          },
        },
        COMPACT_BLOCKED_TIMEOUT_MS,
        Ci.nsITimer.TYPE_ONE_SHOT
      );

      mailSession.AddFolderListener(
        listener,
        Ci.nsIFolderListener.intPropertyChanged
      );
      if (isClear()) {
        finish(true);
      }
    });
  }

  /** The folder and everything below it. */
  function withSubfolders(folder) {
    return [folder, ...[...folder.subFolders].flatMap(withSubfolders)];
  }

  /**
   * Wait until a blocked compaction is worth retrying. For a whole account the
   * pending operations sit on subfolders, not on the root, so wait on every
   * flagged one; with none flagged, pause briefly instead of retrying at once.
   */
  async function waitBeforeRetry(folder, all) {
    const candidates = all ? withSubfolders(folder) : [folder];
    const pending = candidates.filter(
      item => item.flags & Ci.nsMsgFolderFlags.OfflineEvents
    );
    if (pending.length) {
      await Promise.all(pending.map(waitForOfflineEventsClear));
      return;
    }
    await new Promise(resolve => startWatchdog(resolve, BLOCKED_RETRY_DELAY_MS));
  }

  /**
   * Permanently delete `headers` (deleteStorage=true, no undo). The second
   * argument is msgWindow on current ESRs and `interactive` on newer builds;
   * null converts to both.
   *
   * @param {nsIMsgFolder} folder
   * @param {nsIMsgDBHdr[]} headers
   * @param {nsIMsgCopyServiceListener} listener
   */
  function callDeleteMessages(folder, headers, listener) {
    folder.deleteMessages(headers, null, true, false, listener, false);
  }

  /**
   * compactAll(listener, msgWindow) on current ESRs, compactAll(listener,
   * interactive, expunge) on newer builds, where the extra argument is
   * required. expunge=false: reclaim local space and leave the server alone.
   *
   * @param {nsIMsgFolder} folder
   * @param {nsIUrlListener} listener
   */
  function callCompactAll(folder, listener) {
    folder.compactAll(listener, null, false);
  }

  /**
   * compact(listener, msgWindow | interactive).
   *
   * @param {nsIMsgFolder} folder
   * @param {nsIUrlListener} listener
   */
  function callCompact(folder, listener) {
    folder.compact(listener, null);
  }

  /**
   * Compact a single folder (all=true → compactAll, for account roots),
   * retrying automatically when the folder has pending IMAP offline
   * operations. Thunderbird clears the block as soon as the folder syncs,
   * which this loop waits for instead of spamming blind retries.
   *
   * @param {nsIMsgFolder} folder
   * @param {boolean} all
   * @returns {Promise<void>} rejects with the last exit code on final failure
   */
  async function compactWithRetry(folder, all) {
    const verb = all ? "compactAll" : "compact";
    let lastError = null;

    for (let attempt = 1; attempt <= COMPACT_RETRY_LIMIT; attempt++) {
      assertIdle(folder);
      const listener = new UrlListener();
      // Both calls can throw synchronously (folder already compacting).
      if (all) {
        callCompactAll(folder, listener);
      } else {
        callCompact(folder, listener);
      }

      const { ok, exitCode, error } = await withWatchdog(
        track(folder, listener.isDone())
      );
      if (ok) {
        return;
      }

      lastError = error;
      if (
        exitCode === NS_MSG_ERROR_BLOCKED_COMPACTION &&
        attempt < COMPACT_RETRY_LIMIT
      ) {
        console.warn(
          LOG_PREFIX,
          `Folder "${folderLabel(folder)}" has pending IMAP operations;`,
          `waiting for sync before retrying (attempt ${attempt}/${COMPACT_RETRY_LIMIT - 1})…`
        );
        try {
          await waitBeforeRetry(folder, all);
        } catch (waitError) {
          console.error(LOG_PREFIX, waitError.message);
          break;
        }
      } else {
        break;
      }
    }

    throw lastError ?? new Error(`${verb} failed without an exit code`);
  }

  /**
   * Sum the reclaimable bytes of `folder` and all its subfolders, BEFORE
   * compaction runs. expungedBytes drops to 0 as folders are compacted, so
   * this pre-pass is the honest estimate of what the compaction reclaims.
   *
   * @param {nsIMsgFolder} folder
   * @returns {number}
   */
  function sumExpungedBytes(folder) {
    let total = folder.expungedBytes || 0;
    for (const sub of folder.subFolders) {
      total += sumExpungedBytes(sub);
    }
    return total;
  }

  /**
   * Delete every message in `folder`, permanently (deleteStorage=true, same
   * semantics as the original junk purge), in batches of
   * JUNK_DELETE_BATCH_SIZE. A fresh enumerator is taken per batch because
   * deleting invalidates the ones taken earlier; re-enumerating from the head
   * also keeps each round O(remaining), which is cheap against in-memory .msf
   * headers.
   *
   * Endless-loop guard: if two consecutive batches start with the SAME first
   * message, the deletions are not sticking (a server silently refusing
   * deleteStorage) — abort with an error instead of spinning forever.
   *
   * @param {nsIMsgFolder} folder
   * @param {(count: number) => void} onBatch - called after each batch, so a
   *   later failure does not lose what was already deleted
   * @returns {Promise<number>} number of messages deleted
   */
  async function deleteAllMessages(folder, onBatch) {
    let deleted = 0;
    let previousFirstKey = null;
    // Hard cap: 1000 batches × 1000 messages = 1M per folder. Beyond any
    // real Junk/Trash, and a final belt for the pathological case the
    // consecutive-first-key guard cannot see (a server returning headers
    // with no messageKey at all).
    const MAX_DELETE_BATCHES = 1000;
    let batches = 0;

    assertIdle(folder);
    while (true) {
      const enumerator = folder.messages;
      const batch = [];
      while (enumerator.hasMoreElements() && batch.length < JUNK_DELETE_BATCH_SIZE) {
        const header = enumerator.getNext().QueryInterface(Ci.nsIMsgDBHdr);
        // With the IMAP "just mark it as deleted" model, deleted messages
        // stay in the folder until compaction; they are already done.
        if (!(header.flags & Ci.nsMsgMessageFlags.IMAPDeleted)) {
          batch.push(header);
        }
      }
      if (!batch.length) {
        break;
      }
      batches++;
      if (batches > MAX_DELETE_BATCHES) {
        throw new Error(
          `"${folderLabel(folder)}" did not empty after ${deleted} deleted ` +
            `in ${MAX_DELETE_BATCHES} batches — aborting`
        );
      }

      const firstKey = batch[0].messageKey;
      if (firstKey != null && firstKey === previousFirstKey) {
        throw new Error(
          `deleteMessages made no progress in "${folderLabel(folder)}" ` +
            `(same first message twice; ${deleted} deleted so far) — aborting`
        );
      }
      previousFirstKey = firstKey;

      const done = new Promise((resolve, reject) => {
        callDeleteMessages(folder, batch, {
          /** @implements {nsIMsgCopyServiceListener} */
          QueryInterface: ChromeUtils.generateQI(["nsIMsgCopyServiceListener"]),
          onStartCopy() {},
          onProgress() {},
          setMessageKey() {},
          getMessageId() {
            return null;
          },
          onStopCopy(status) {
            if (status == Cr.NS_OK) {
              resolve();
            } else {
              reject(status);
            }
          },
        });
      });
      const { ok, error } = await withWatchdog(
        track(folder, done),
        deleteTimeoutMs(batch.length)
      );
      if (!ok) {
        throw new Error(error);
      }

      deleted += batch.length;
      onBatch(batch.length);
    }

    return deleted;
  }

  /* ---------------------------------------------------------------------- */
  /* Diagnostics                                                              */
  /* ---------------------------------------------------------------------- */

  /**
   * Run `fn`, returning {ok, value} / {ok:false, error} — one probe failing
   * must never abort the whole report.
   */
  function probe(fn) {
    try {
      return { ok: true, value: fn() };
    } catch (ex) {
      return { ok: false, error: formatError(ex) };
    }
  }

  /** Iterate an nsIArray or plain JS array into a real JS array. */
  function enumerateArray(list, iface) {
    if (Array.isArray(list)) {
      return [...list];
    }
    const out = [];
    if (!list) {
      return out;
    }
    for (let i = 0; i < list.length; i++) {
      out.push(list.queryElementAt(i, iface));
    }
    return out;
  }

  /**
   * Non-destructive capability report backing the options-page Diagnostics
   * tab. Every section is independent; a broken section is reported as a
   * failure inside the report instead of aborting it. Returns plain
   * JSON-serialisable data only.
   *
   * `context` MUST be passed in: this function lives in the IIFE scope,
   * OUTSIDE getAPI(), so the identifier `context` does not exist here.
   *
   * @param {object} context - the ExtensionAPI context from getAPI()
   * @returns {Promise<object>} DiagReport
   */
  async function collectDiagReport(context) {
    const report = { app: {}, globals: {}, modules: [], accountManager: {}, mailSession: {}, accounts: [], operations: {} };

    const appProbe = probe(() => ({
      app: Services.appinfo?.name ?? null,
      version: Services.appinfo?.version ?? null,
      platformVersion: Services.appinfo?.platformVersion ?? null,
      os: Services.appinfo?.OS ?? null,
      abi: Services.appinfo?.XPCOMABI ?? null,
      // appLocale = the UI locale Thunderbird actually renders in;
      // requestedLocales = what the user asked for (can differ).
      locale: Services.locale?.appLocaleAsBCP47 ?? null,
      requestedLocales:
        (Services.locale?.requestedLocales ?? []).join(",") || null,
      extensionVersion: context?.extension?.manifest?.version ?? null,
    }));
    // The report builder expects plain fields, or {error}.
    report.app = appProbe.ok
      ? appProbe.value
      : { error: appProbe.error ?? "unknown error" };

    for (const name of [
      "Services",
      "ChromeUtils",
      "Ci",
      "Cc",
      "Cr",
      "Components",
      "ExtensionCommon",
    ]) {
      report.globals[name] = typeof globalThis[name];
    }

    // The import probe list — including modules this extension no longer
    // uses — is the point: it documents which chrome modules actually exist
    // on the running Thunderbird. Probes with a `note` are EXPECTED to fail:
    // the report renders them as "GONE — <note>", not "FAIL".
    for (const [label, url, note] of [
      ["MailServices.sys.mjs", "resource:///modules/MailServices.sys.mjs"],
      ["FolderUtils.sys.mjs", "resource:///modules/FolderUtils.sys.mjs"],
      [
        "VirtualFolderHelper.sys.mjs",
        "resource:///modules/VirtualFolderHelper.sys.mjs",
        "expected: module removed from Thunderbird in TB 159 — probe kept on purpose",
      ],
      ["MailUtils.sys.mjs", "resource:///modules/MailUtils.sys.mjs"],
    ]) {
      try {
        ChromeUtils.importESModule(url);
        report.modules.push({ name: label, ok: true, error: null, note: null });
      } catch (ex) {
        report.modules.push({
          name: label,
          ok: false,
          error: formatError(ex),
          note: note ?? null,
        });
      }
    }

    const ms = getMailServices();
    report.accountManager = probe(() => {
      const am = ms?.accounts;
      if (!am) {
        throw new Error(
          "Account manager unavailable (import + XPCOM fallback both failed)"
        );
      }
      return {
        ok: true,
        accountCount: enumerateArray(am.accounts, Ci.nsIMsgAccount).length,
      };
    });
    report.accountManager = {
      ok: report.accountManager.ok,
      error: report.accountManager.error ?? null,
      accountCount: report.accountManager.value?.accountCount ?? null,
    };

    // Needed by the blocked-compaction wait.
    report.mailSession = { ok: !!ms?.mailSession };

    const accountsProbe = probe(() => {
      const am = ms?.accounts;
      if (!am) {
        throw new Error("Account manager unavailable");
      }
      return enumerateArray(am.accounts, Ci.nsIMsgAccount).map(account => {
        const row = { key: account.key, error: null };
        for (const [field, fn] of [
          ["type", () => account.incomingServer?.type ?? null],
          ["name", () => serverLabel(account.incomingServer) ?? null],
          ["rootUri", () => account.incomingServer?.rootFolder?.URI ?? null],
          [
            "junk",
            () =>
              enumerateArray(
                account.incomingServer.rootFolder.getFoldersWithFlags(
                  Ci.nsMsgFolderFlags.Junk
                ),
                Ci.nsIMsgFolder
              ).map(folder => ({
                name: folderLabel(folder),
                messages: folder.getTotalMessages(false),
              })),
          ],
          [
            "trash",
            () =>
              enumerateArray(
                account.incomingServer.rootFolder.getFoldersWithFlags(
                  Ci.nsMsgFolderFlags.Trash
                ),
                Ci.nsIMsgFolder
              ).map(folder => ({
                name: folderLabel(folder),
                messages: folder.getTotalMessages(false),
                expungedBytes: folder.expungedBytes || 0,
              })),
          ],
          [
            "rootExpungedBytes",
            () => account.incomingServer.rootFolder.expungedBytes || 0,
          ],
        ]) {
          try {
            row[field] = fn();
          } catch (ex) {
            row[field] = null;
            row.error = `${field}: ${formatError(ex)}`;
          }
        }
        return row;
      });
    });
    // A plain array on success, {error} on failure.
    report.accounts = accountsProbe.ok
      ? accountsProbe.value
      : { error: accountsProbe.error ?? "unknown error" };

    // Which native operations exist on a real folder of the first account
    // with a Trash — the exact surface the sweep primitives rely on.
    report.operations = (() => {
      try {
        const am = ms?.accounts;
        const accounts = am
          ? enumerateArray(am.accounts, Ci.nsIMsgAccount)
          : [];
        for (const account of accounts) {
          const trash = account.incomingServer?.rootFolder?.getFolderWithFlags(
            Ci.nsMsgFolderFlags.Trash
          );
          if (!trash) {
            continue;
          }
          return {
            probeFolder: `${account.key}: ${folderLabel(trash)}`,
            emptyTrash: typeof trash.emptyTrash === "function",
            deleteMessages: typeof trash.deleteMessages === "function",
            compact: typeof trash.compact === "function",
            compactAll: typeof trash.compactAll === "function",
            getFoldersWithFlags:
              typeof trash.getFoldersWithFlags === "function",
            subFolders: Array.isArray(trash.subFolders),
            messages: typeof trash.messages !== "undefined",
            expungedBytes: trash.expungedBytes !== undefined,
          };
        }
        return { probeFolder: null, error: "no account with a Trash folder" };
      } catch (ex) {
        return { probeFolder: null, error: formatError(ex) };
      }
    })();

    // Live DOM state of the most recent mail:3pane window — lets the report
    // tell "injected and present, menu bar hidden" apart from "wiped after
    // injection" (see renderMenuIntegration on the WebExtension side).
    report.menuProbe = probeMenuDom();

    return report;
  }

  /**
   * Inspect the DOM of the most recent mail:3pane window for the Tools-menu
   * integration state: which candidate id matched, how many entries the
   * Tools popup holds, how many injected nodes survive in the whole window,
   * and whether the classic menu bar is hidden (autohide). Null when there
   * is no window; {error} when the probe itself fails.
   *
   * @returns {object|null}
   */
  function probeMenuDom() {
    try {
      const win = Services.wm.getMostRecentWindow?.("mail:3pane");
      if (!win?.document) {
        return null;
      }
      const doc = win.document;
      const menubarMenus = [...doc.querySelectorAll("menubar > menu")].map(
        menu => menu.id || "?"
      );
      let toolsId = null;
      for (const id of ["tasksMenu", "menu_Tools"]) {
        if (doc.getElementById(id)) {
          toolsId = id;
          break;
        }
      }
      let popupChildren = null;
      let injectedUnderPopup = null;
      if (toolsId) {
        const popup =
          doc.getElementById(toolsId)?.querySelector(":scope > menupopup") ??
          null;
        if (popup) {
          popupChildren = popup.children.length;
          injectedUnderPopup = popup.querySelectorAll(
            ":scope > .mailsweep-injected"
          ).length;
        }
      }
      const injectedTotal = doc.querySelectorAll(".mailsweep-injected").length;
      const toolbar = doc.getElementById("toolbar-menubar");
      const menubarHidden = toolbar
        ? toolbar.getAttribute("autohide") === "true" ||
          toolbar.collapsed === true
        : null;
      return {
        windowUrl: doc.location?.href ?? null,
        menubarMenus,
        toolsId,
        popupChildren,
        injectedUnderPopup,
        injectedTotal,
        menubarHidden,
      };
    } catch (ex) {
      return { error: formatError(ex) };
    }
  }

  return class MailSweep extends ExtensionCommon.ExtensionAPI {
    /* Disable / uninstall / update: take the injected menus out of the open
     * windows. At application quit the windows are going away anyway. */
    onShutdown(isAppShutdown) {
      if (isAppShutdown) {
        return;
      }
      console.info(
        LOG_PREFIX,
        `onShutdown: removing menus (cleanup ${this.removeInjectedMenus ? "ready" : "MISSING"}).`
      );
      this.removeInjectedMenus?.();
      // Otherwise a reinstall at the same path can run the cached old script.
      Services.obs?.notifyObservers(null, "startupcache-invalidate");
    }

    getAPI(context) {
      const extensionApi = this;
      /* Privileged → WebExtension command bridge. injectToolsMenu() closes
       * over this slot; menu clicks call it and EventManager forwards to the
       * background listener. Null whenever no listener is registered (the
       * XUL click handler then warns instead of throwing). */
      let fireMenuCommand = null;

      /* Native menu injection helpers. Every open mail:3pane window gets the
       * entries; there is deliberately no popupshowing hook, which could bring
       * them back after the add-on is disabled. */

      /** Every OPEN mail:3pane window. */
      function collect3PaneWindows() {
        try {
          if (typeof Services.wm.getEnumerator !== "function") {
            const win = Services.wm.getMostRecentWindow?.("mail:3pane");
            return win ? [win] : [];
          }
          return [...Services.wm.getEnumerator("mail:3pane")];
        } catch {
          return [];
        }
      }

      /** Label, checkbox state and click handler of one entry — the same for
       * the menu bar and the app menu. */
      function setupEntry(element, entry) {
        element.setAttribute("label", String(entry.label));
        if (entry.type === "checkbox") {
          element.setAttribute("type", "checkbox");
          // Gecko treats the mere presence of "checked" as ticked, even
          // with the value "false": set it only when the option is on.
          if (entry.checked) {
            element.setAttribute("checked", "true");
          }
        }
        const command = String(entry.command);
        element.addEventListener("command", () => {
          if (typeof fireMenuCommand === "function") {
            fireMenuCommand(command);
          } else {
            console.warn(
              LOG_PREFIX,
              `Menu command "${command}" dropped — no onMenuCommand listener (background reloaded?)`
            );
          }
        });
      }

      /** Build the root <menu> with its entries from the (pre-validated)
       * spec. Returns { rootMenu, inserted }. */
      function buildToolsRootMenu(doc, spec) {
        const rootMenu = doc.createXULElement("menu");
        rootMenu.id = "mailsweep-tools-menu";
        rootMenu.className = "mailsweep-injected";
        rootMenu.setAttribute("label", String(spec.rootLabel ?? "MailSweep"));
        const popup = doc.createXULElement("menupopup");
        popup.id = "mailsweep-tools-popup";
        popup.className = "mailsweep-injected";
        rootMenu.appendChild(popup);

        let inserted = 0;
        for (const entry of spec.entries) {
          if (entry?.type === "separator") {
            const sep = doc.createXULElement("menuseparator");
            sep.className = "mailsweep-injected";
            popup.appendChild(sep);
            inserted++;
            continue;
          }
          const item = doc.createXULElement("menuitem");
          item.id = `mailsweep-xul-${entry.id}`;
          item.className = "mailsweep-injected";
          setupEntry(item, entry);
          popup.appendChild(item);
          inserted++;
        }
        return { rootMenu, inserted };
      }

      /** Add one "MailSweep" button to the app menu (three bars) > Tools
       * view; it slides in a subview with the same entries as the menu bar.
       * Returns false when this window has no Tools view. */
      function injectIntoAppMenu(doc, spec) {
        const toolsView = doc.getElementById("appMenu-toolsView");
        const toolsBody = toolsView?.querySelector(".panel-subview-body");
        if (!toolsBody) {
          return false;
        }
        const label = String(spec.rootLabel ?? "MailSweep");
        const add = (parent, tag, className) => {
          const element = doc.createXULElement(tag);
          element.className = `${className} mailsweep-injected`.trim();
          parent.appendChild(element);
          return element;
        };
        const view = add(toolsView.parentNode, "panelview", "PanelUI-subView");
        view.id = "mailsweep-appmenu-view";
        view.setAttribute("title", label);
        const body = add(view, "vbox", "panel-subview-body");

        add(toolsBody, "toolbarseparator", "");
        const opener = add(
          toolsBody,
          "toolbarbutton",
          "subviewbutton subviewbutton-iconic subviewbutton-nav"
        );
        opener.id = "mailsweep-appmenu-button";
        opener.setAttribute("label", label);
        opener.setAttribute("closemenu", "none");
        opener.addEventListener("command", () => {
          opener.closest("panelmultiview")?.showSubView(view.id, opener);
        });

        for (const entry of spec.entries) {
          if (entry?.type === "separator") {
            add(body, "toolbarseparator", "");
            continue;
          }
          const button = add(body, "toolbarbutton", "subviewbutton subviewbutton-iconic");
          button.id = `mailsweep-appmenu-${entry.id}`;
          setupEntry(button, entry);
        }
        return true;
      }

      /** Inject into ONE window. Returns { ok, inserted?, parent?, error? }.
       * Never throws — per-window failures are aggregated by the caller. */
      function injectIntoWindow(win, spec, candidates) {
        const doc = win.document;

        let toolsMenu = null;
        for (const candidate of candidates) {
          const element = doc.getElementById(candidate);
          if (element) {
            toolsMenu = element;
            break;
          }
        }
        if (!toolsMenu) {
          // Diagnose the DOM instead of failing mute: which menus DO exist?
          // This line goes straight into the diagnostics report.
          const menubarMenus = [
            ...doc.querySelectorAll("menubar > menu"),
          ]
            .map(menu => menu.id || menu.getAttribute("label") || "?")
            .join(", ");
          return {
            ok: false,
            error: `Tools menu not found (tried: ${candidates.join(", ")}; menubar: ${menubarMenus || "none"})`,
          };
        }

        // Entries must land INSIDE the menu's <menupopup> — appending a
        // <menu> as a direct child of another <menu> element does not render
        // reliably. Thunderbird ships taskPopup; a popup is only created
        // when a build somehow has none.
        let toolsPopup = null;
        try {
          toolsPopup = toolsMenu.querySelector(":scope > menupopup") ?? null;
        } catch {
          toolsPopup = null;
        }
        if (!toolsPopup) {
          toolsPopup = doc.createXULElement("menupopup");
          toolsMenu.appendChild(toolsPopup);
        }

        // Idempotent on background reload / extension update: drop the
        // previous injection before rebuilding it.
        for (const stale of [...doc.querySelectorAll(".mailsweep-injected")]) {
          stale.remove();
        }

        const { rootMenu, inserted } = buildToolsRootMenu(doc, spec);
        toolsPopup.appendChild(rootMenu);

        // An append that silently no-ops (wrong document, detached popup)
        // must surface, not lie about success.
        const attached = rootMenu.parentNode === toolsPopup;

        // A failure here must not take down the menu-bar submenu above.
        let appMenu = false;
        try {
          appMenu = injectIntoAppMenu(doc, spec);
        } catch (ex) {
          console.warn(LOG_PREFIX, "App-menu injection failed:", formatError(ex));
        }

        console.info(
          LOG_PREFIX,
          `Native Tools submenu injected into ${toolsMenu.id}/${toolsPopup.id || "menupopup"} (${inserted} entries${attached ? "" : " — ATTACH FAILED"}).`
        );
        return {
          ok: attached,
          appMenu,
          inserted,
          parent: toolsPopup.id || toolsMenu.id,
          error: attached ? undefined : "appended menu did not attach to the popup",
        };
      }

      return {
        MailSweep: {
          /**
           * Native confirmation dialog, parented to the most recent 3-pane
           * window (falls back to no parent when Thunderbird has none —
           * e.g. the confirm was triggered right at startup).
           */
          async confirm(dialogTitle, dialogMessage) {
            const win = Services.wm.getMostRecentWindow("mail:3pane");
            return Services.prompt.confirm(win, dialogTitle, dialogMessage);
          },

          /**
           * Non-destructive capability report — powers the Diagnostics tab.
           * Never throws: sections that fail are reported as failures inside
           * the report object itself.
           */
          async diagnose() {
            try {
              return await collectDiagReport(context);
            } catch (ex) {
              return { app: {}, globals: {}, modules: [], accountManager: {}, accounts: [], operations: {}, fatal: formatError(ex) };
            }
          },

          /**
           * Add the entries to the menu bar and app menu of EVERY open
           * mail:3pane window (see the helper block above). Idempotent.
           * "tasksMenu" is Thunderbird's Tools menu; "menu_Tools" is only a
           * fallback candidate.
           *
           * @param {{rootLabel: string, entries: Array<object>}} spec
           * @returns {Promise<{ok: boolean, value?: object, error?: string}>}
           *   ok=true carries {inserted, parent, windows, failedWindows}.
           */
          async injectToolsMenu(spec) {
            try {
              if (!spec || typeof spec !== "object" || !Array.isArray(spec.entries)) {
                return { ok: false, error: "spec must be {rootLabel, entries[]}" };
              }
              // Validate EVERY entry BEFORE touching the DOM — a bad spec
              // must fail without leaving a half-built menu behind.
              for (let i = 0; i < spec.entries.length; i++) {
                const entry = spec.entries[i];
                if (entry?.type === "separator") {
                  continue;
                }
                if (!entry?.id || !entry?.label || !entry?.command) {
                  return {
                    ok: false,
                    error: `invalid entry ${i}: needs id, label, command (${JSON.stringify(entry)})`,
                  };
                }
              }

              const windows = collect3PaneWindows();
              if (!windows.length) {
                return { ok: false, error: "no mail:3pane window open yet" };
              }

              // The Tools menu hunt — see the doc comment above for the id
              // history. First existing candidate wins.
              const TOOLS_MENU_CANDIDATES = ["tasksMenu", "menu_Tools"];
              // Set here, not in getAPI(): other pages calling getAPI() must
              // not replace the cleanup of the context that injected.
              extensionApi.removeInjectedMenus = () => {
                for (const win of collect3PaneWindows()) {
                  try {
                    const doc = win.document;
                    for (const node of [...doc.querySelectorAll(".mailsweep-injected")]) {
                      node.remove();
                    }
                  } catch (ex) {
                    console.warn(LOG_PREFIX, "Menu cleanup failed:", formatError(ex));
                  }
                }
              };

              const results = [];
              for (const win of windows) {
                try {
                  results.push(injectIntoWindow(win, spec, TOOLS_MENU_CANDIDATES));
                } catch (ex) {
                  results.push({ ok: false, error: formatError(ex) });
                }
              }

              const injected = results.filter(result => result.ok);
              if (!injected.length) {
                return { ok: false, error: results[0]?.error ?? "injection failed" };
              }
              const first = injected[0];
              return {
                ok: true,
                value: {
                  inserted: first.inserted,
                  parent: first.parent,
                  windows: injected.length,
                  failedWindows: results.length - injected.length,
                  appMenuWindows: injected.filter(result => result.appMenu).length,
                },
              };
            } catch (ex) {
              return { ok: false, error: formatError(ex) };
            }
          },

          /**
           * Command bridge for the injected Tools submenu. Registered by the
           * background BEFORE injectToolsMenu() is called, so clicks can
           * never land on a null dispatcher.
           */
          onMenuCommand: new ExtensionCommon.EventManager({
            context,
            name: "MailSweep.onMenuCommand",
            register: fire => {
              fireMenuCommand = command => {
                try {
                  fire.async(command);
                } catch (ex) {
                  console.error(
                    LOG_PREFIX,
                    `onMenuCommand("${command}") dispatch failed:`,
                    ex
                  );
                }
              };
              return () => {
                fireMenuCommand = null;
              };
            },
          }).api(),

          /**
           * Empty every Junk folder of the account `selectedFolder` belongs to.
           * Subfolders of Junk are removed first, with their contents, as
           * Thunderbird's own "Empty Junk" does. Saved searches and special
           * folders are never emptied.
           */
          async emptyJunk(selectedFolder) {
            let deletedTotal = 0;
            let skipped = 0;
            let firstError = null;

            try {
              const rootFolder = context.extension.folderManager.get(
                selectedFolder.accountId,
                selectedFolder.path
              ).rootFolder;

              const emptyOne = async nativeFolder => {
                if (nativeFolder.flags & Ci.nsMsgFolderFlags.Virtual) {
                  return; // A saved search holds no messages of its own.
                }
                if (isProtectedFromJunkPurge(nativeFolder)) {
                  // The protection working as intended, not a failure.
                  skipped++;
                  console.warn(
                    LOG_PREFIX,
                    `"${folderLabel(nativeFolder)}" is flagged as Junk but is also a special folder — not emptied.`
                  );
                  return;
                }
                assertIdle(nativeFolder);

                for (const sub of [...nativeFolder.subFolders]) {
                  // The same rule holds anywhere below the subfolder.
                  if (withSubfolders(sub).some(isProtectedFromJunkPurge)) {
                    // The protection working as intended, not a failure.
                    skipped++;
                    console.warn(
                      LOG_PREFIX,
                      `Subfolder "${folderLabel(sub)}" of Junk holds a special folder — kept.`
                    );
                    continue;
                  }
                  // propagateDelete() removes the local folder only: on
                  // IMAP the server keeps its copy, so nothing is counted.
                  const messages =
                    nativeFolder.server.type === "imap"
                      ? 0
                      : countMessages(sub);
                  try {
                    nativeFolder.propagateDelete(sub, true);
                    deletedTotal += messages;
                  } catch (ex) {
                    console.error(
                      LOG_PREFIX,
                      `Could not delete junk subfolder "${folderLabel(sub)}":`,
                      ex
                    );
                    firstError ??= formatError(ex);
                  }
                }

                const deleted = await deleteAllMessages(nativeFolder, count => {
                  deletedTotal += count;
                });
                console.info(
                  LOG_PREFIX,
                  `Emptied junk folder "${folderLabel(nativeFolder)}" on "${serverLabel(nativeFolder.server)}" (${deleted} messages).`
                );
              };

              const flagged = enumerateArray(
                rootFolder.getFoldersWithFlags(Ci.nsMsgFolderFlags.Junk),
                Ci.nsIMsgFolder
              );
              // A Junk folder nested in another one is removed with its
              // parent, so only the outermost ones are visited.
              const junkFolders = flagged.filter(
                folder =>
                  !flagged.some(
                    other =>
                      other.URI !== folder.URI &&
                      folder.URI.startsWith(`${other.URI}/`)
                  )
              );
              for (const junkFolder of junkFolders) {
                try {
                  await emptyOne(junkFolder);
                } catch (ex) {
                  console.error(
                    LOG_PREFIX,
                    `Failed emptying junk folder "${folderLabel(junkFolder)}" on "${serverLabel(rootFolder.server)}":`,
                    ex
                  );
                  firstError ??= formatError(ex);
                }
              }
            } catch (ex) {
              console.error(
                LOG_PREFIX,
                `Failed resolving junk folders for ${selectedFolder.accountId}${selectedFolder.path}:`,
                ex
              );
              firstError ??= formatError(ex);
            }

            return { ok: firstError === null, deleted: deletedTotal, skipped, error: firstError };
          },

          /**
           * Empty the Trash of the account `selectedFolder` belongs to.
           */
          async emptyTrash(selectedFolder) {
            let deletedTotal = 0;
            let queued = 0;
            let firstError = null;

            try {
              const rootFolder = context.extension.folderManager.get(
                selectedFolder.accountId,
                selectedFolder.path
              ).rootFolder;

              const emptyOne = async trashFolder => {
                // Count BEFORE emptying (getTotalMessages reads the folder DB
                // index — no header enumeration, O(1) even for huge Trashes).
                let count = 0;
                try {
                  count = trashFolder.getTotalMessages(false) || 0;
                } catch {
                  count = 0;
                }

                const type = trashFolder.server.type;
                assertIdle(trashFolder);
                if (NO_URL_LISTENER_TYPES.has(type)) {
                  trashFolder.emptyTrash(null);
                } else if (type === "imap" && Services.io.offline) {
                  // Offline, the operation is only queued for the next sync
                  // and the listener is never called.
                  trashFolder.emptyTrash(null);
                  console.info(
                    LOG_PREFIX,
                    `Offline: emptying the Trash (${count} messages) was queued for the next sync.`
                  );
                  queued += count;
                  return;
                } else {
                  const listener = new UrlListener();
                  trashFolder.emptyTrash(listener);
                  const { ok, error } = await withWatchdog(
                    track(trashFolder, listener.isDone()),
                    deleteTimeoutMs(count)
                  );
                  if (!ok) {
                    throw new Error(error);
                  }
                }

                console.info(
                  LOG_PREFIX,
                  `Emptied trash folder "${folderLabel(trashFolder)}" on "${serverLabel(trashFolder.server)}" (${count} messages).`
                );
                deletedTotal += count;
              };

              const trashFolder = rootFolder.getFolderWithFlags(
                Ci.nsMsgFolderFlags.Trash
              );
              if (trashFolder) {
                await emptyOne(trashFolder);
              }
            } catch (ex) {
              console.error(
                LOG_PREFIX,
                `Failed emptying trash for ${selectedFolder.accountId}${selectedFolder.path}:`,
                ex
              );
              firstError ??= formatError(ex);
            }

            return { ok: firstError === null, deleted: deletedTotal, queued, error: firstError };
          },

          /**
           * Compact `selectedFolder`, or the whole account when a root folder
           * is given. Blocked compactions (pending IMAP offline ops) are
           * retried up to COMPACT_RETRY_LIMIT times, waiting for the folder to
           * sync in between instead of failing like Thunderbird's own
           * "Compact folders" does (bug 1977840).
           */
          async compact(selectedFolder) {
            let bytes = 0;

            try {
              const nativeFolder = context.extension.folderManager.get(
                selectedFolder.accountId,
                selectedFolder.path
              );

              if (nativeFolder.isServer) {
                bytes = sumExpungedBytes(nativeFolder);
                // IMAP may carry pending deletions even when this reads 0.
                if (!bytes && nativeFolder.server.type !== "imap") {
                  console.info(
                    LOG_PREFIX,
                    `Nothing to reclaim on "${serverLabel(nativeFolder.server)}", skipping compaction.`
                  );
                  return { ok: true, bytes: 0 };
                }

                console.info(
                  LOG_PREFIX,
                  `Compacting all folders of "${serverLabel(nativeFolder.server)}" (~${bytes} bytes to reclaim)…`
                );
                await compactWithRetry(nativeFolder, true);
                console.info(LOG_PREFIX, "Compaction of account finished.");
                return { ok: true, bytes };
              }

              // Single folder. IMAP folders may carry pending deletions even
              // when expungedBytes reads 0, so only local folders are skipped
              // when there is nothing to reclaim.
              const isImap = nativeFolder.server.type === "imap";
              if (!isImap && !nativeFolder.expungedBytes) {
                console.info(
                  LOG_PREFIX,
                  `Nothing to reclaim in "${folderLabel(nativeFolder)}", skipping compaction.`
                );
                return { ok: true, bytes: 0 };
              }

              bytes = nativeFolder.expungedBytes || 0;
              console.info(
                LOG_PREFIX,
                `Compacting folder "${folderLabel(nativeFolder)}" on "${serverLabel(nativeFolder.server)}"…`
              );
              await compactWithRetry(nativeFolder, false);
              console.info(LOG_PREFIX, "Compaction finished.");
              return { ok: true, bytes };
            } catch (ex) {
              console.error(
                LOG_PREFIX,
                `Failed compacting ${selectedFolder.accountId}${selectedFolder.path}:`,
                ex
              );
              return { ok: false, bytes: 0, error: formatError(ex) };
            }
          },
        },
      };
    }
  };
})();
