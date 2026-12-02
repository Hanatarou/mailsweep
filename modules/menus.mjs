/**
 * MailSweep — menus (background)
 * ---------------------------------------------
 * Two UI layers:
 *
 * 1. Native entries built by the MailSweep experiment: a "MailSweep" submenu
 *    under the menu bar's Tools menu (shown with Alt) and a subview under
 *    app menu (three bars) ▸ Tools. The menus API cannot reach the app menu.
 *    Both hold: Sweep now, Copy diagnostics report, live Interval and Daily
 *    checkboxes, and Settings.
 *
 * 2. Folder-pane context entry (menus API): Quick Sweep on one account root.
 *
 * Kept deliberately visible here because they are easy to regress:
 *   1. The storage-change sync uses the REAL storage keys
 *      ("timer_interval_enabled", not "preferences.timer_interval_enabled")
 *      — the original compared dotted names against underscored keys, so
 *      its Tools-menu checkboxes never reflected toggles made elsewhere.
 *   2. Checkbox state means what it says: checked = enabled, with enable
 *      labels — the original shipped inverted checks under "Disable …"
 *      labels, which read as the opposite of their actual state.
 */

import { getTimerConfig, setConfig } from "./config.mjs";
import { purgeAccount, purgeMulti, notify } from "./runner.mjs";
import { copyDiagnosticReport } from "./diagnostics.mjs";
import { setMenuState } from "./menustate.mjs";
import { getMessage } from "./i18n.mjs";
import { createQueue, LOG_PREFIX } from "./shared.mjs";

/** One {id, ok} row per safeCreate() call of the current registration run. */
let createResults = [];

/** Last outcome of the native Tools-menu injection, for the diagnostics report. */
let lastInjection = null;

/** Re-entrancy guard: a toggle writes storage, storage change re-injects —
 * the flag keeps a slow injection from stacking onto itself. */
let injecting = false;
let injectionPending = false;

/** Bounded retry budget for TRANSIENT injection failures — at background
 * start the first mail:3pane window may still be loading (no window yet, or
 * the Tools menu not built yet). Fixed number of attempts, reset on success
 * and on externally-triggered cycles: never an endless retry loop. */
const INJECTION_MAX_RETRIES = 3;
const INJECTION_RETRY_DELAY_MS = 2000;
const WINDOW_OPEN_DELAY_MS = 1500;
let retriesLeft = INJECTION_MAX_RETRIES;
let retryTimer = null;
let windowTimer = null;

const MENU_IDS = {
  folderPane: "mailsweep.menu.folderpane",
};

/** Queued, so two quick clicks flip a switch twice instead of once. */
const toggleQueue = createQueue();

function toggleSetting(key) {
  return toggleQueue(async () => {
    const cfg = await getTimerConfig();
    await setConfig(key, !cfg[key]);
  });
}

/** Commands understood by the onMenuCommand bridge (XUL → background). */
const XUL_COMMANDS = {
  "purge-multi": () => purgeMulti(),
  "copy-diag": () => copyDiagFromMenu(),
  "open-settings": () => browser.runtime.openOptionsPage(),
  "toggle-timer-interval": () => toggleSetting("timer_interval_enabled"),
  "toggle-timer-daily": () => toggleSetting("timer_absolute_enabled"),
};

/**
 * browser.menus.create() that logs instead of throws. Thunderbird reports a
 * refused entry through the creation callback and runtime.lastError, not
 * only by throwing, so both are checked. A refusal must not abort
 * registerMenus(), and it must land in the diagnostics ring.
 *
 * @param {object} properties
 * @returns {Promise<boolean>} whether the entry was created
 */
function safeCreate(properties) {
  return new Promise(resolve => {
    const finish = error => {
      if (error) {
        console.error(
          LOG_PREFIX,
          `Menu entry "${properties.id}" could not be created: ${error?.message ?? error}`
        );
      }
      createResults.push({ id: properties.id, ok: !error });
      resolve(!error);
    };
    try {
      browser.menus.create(properties, () => finish(browser.runtime.lastError));
    } catch (ex) {
      finish(ex);
    }
  });
}

/**
 * Shared click handler for both diagnostics paths (native Tools menu and the
 * keyboard shortcut): copy the report to the clipboard, and tell the user
 * what happened either way. Failures of the copy itself are already handled
 * inside copyDiagnosticReport() (it opens the options page as fallback).
 */
export async function copyDiagFromMenu() {
  const outcome = await copyDiagnosticReport();
  notify(
    "diag",
    getMessage("extensionName"),
    getMessage(outcome === "copied" ? "diagCopied" : "diagOpenOptions")
  );
}

/**
 * True for the two injection failures that a later attempt can cure (window
 * still loading). Schema errors, missing menus and DOM failures are final —
 * retrying them would only spam the log.
 *
 * @param {string|undefined} error
 * @returns {boolean}
 */
function isTransientInjectionError(error) {
  return (
    typeof error === "string" &&
    (error.includes("no mail:3pane window open yet") ||
      // Wording of the experiment-side miss (injectToolsMenu hunts
      // tasksMenu, then menu_Tools, and reports both in the error).
      error.includes("Tools menu not found"))
  );
}

/**
 * One bounded, debounced re-injection attempt (see INJECTION_MAX_RETRIES).
 */
function scheduleInjectionRetry() {
  if (retriesLeft <= 0) {
    return;
  }
  retriesLeft -= 1;
  if (retryTimer) {
    clearTimeout(retryTimer);
  }
  retryTimer = setTimeout(() => {
    retryTimer = null;
    injectToolsMenuNow();
  }, INJECTION_RETRY_DELAY_MS);
}

/**
 * Build the injection spec from the current config — checkbox states
 * included, so the native menu can be rebuilt in one call whenever the
 * settings change.
 *
 * @param {object} cfg - getTimerConfig() result
 * @returns {{rootLabel: string, entries: Array<object>}}
 */
function buildInjectionSpec(cfg) {
  return {
    rootLabel: getMessage("extensionName"),
    entries: [
      { id: "multi", label: getMessage("menuMulti"), command: "purge-multi" },
      { id: "diag", label: getMessage("menuDiag"), command: "copy-diag" },
      { type: "separator" },
      {
        id: "timer-interval",
        label: getMessage("menuTimerInterval"),
        command: "toggle-timer-interval",
        type: "checkbox",
        checked: cfg.timer_interval_enabled,
      },
      {
        id: "timer-daily",
        label: getMessage("menuTimerDaily"),
        command: "toggle-timer-daily",
        type: "checkbox",
        checked: cfg.timer_absolute_enabled,
      },
      { type: "separator" },
      {
        id: "settings",
        label: getMessage("menuSettings"),
        command: "open-settings",
      },
    ],
  };
}

/**
 * Inject (or re-inject) the native Tools submenu via the experiment API.
 * Never throws: the outcome — including the exact error from the privileged
 * side — is stored for the diagnostics report and logged into the ring.
 */
async function injectToolsMenuNow() {
  if (injecting) {
    injectionPending = true;
    return;
  }
  injecting = true;
  try {
    const inject = browser.MailSweep?.injectToolsMenu;
    if (typeof inject !== "function") {
      lastInjection = {
        ok: false,
        error: "browser.MailSweep.injectToolsMenu is not available (experiment not loaded)",
      };
    } else {
      const cfg = await getTimerConfig();
      lastInjection = await inject.call(browser.MailSweep, buildInjectionSpec(cfg));
    }
  } catch (ex) {
    // The experiment call itself rejected (schema mismatch, sandbox killed…).
    lastInjection = { ok: false, error: ex?.message ?? String(ex) };
  } finally {
    injecting = false;
  }

  if (lastInjection?.ok) {
    retriesLeft = INJECTION_MAX_RETRIES;
    const wins = lastInjection.value?.windows;
    console.info(
      LOG_PREFIX,
      `Tools menu injected: ${lastInjection.value?.inserted ?? "?"} entries under "${lastInjection.value?.parent ?? "?"}"` +
        (wins != null
          ? ` (${wins} window(s)${lastInjection.value.failedWindows ? `, ${lastInjection.value.failedWindows} failed` : ""})`
          : "") +
        "."
    );
  } else {
    console.warn(
      LOG_PREFIX,
      `Tools menu injection failed: ${lastInjection?.error ?? "unknown error"}`
    );
    if (isTransientInjectionError(lastInjection?.error)) {
      scheduleInjectionRetry();
    }
  }
  publishMenuState();
  if (injectionPending) {
    injectionPending = false;
    await injectToolsMenuNow();
  }
}

/**
 * Publish the current menu integration state for the diagnostics report
 * (modules/menustate.mjs), so a silent UI failure can never hide again.
 */
function publishMenuState() {
  setMenuState({
    folderPane: {
      // every() is true for an empty list: nothing created is not success.
      created: createResults.length > 0 && createResults.every(entry => entry.ok),
      refused: createResults.filter(entry => !entry.ok).map(entry => entry.id),
    },
    xulToolsMenu: lastInjection,
  });
}

/**
 * Register every menu layer and the sync listeners. Idempotent per
 * background load (a fresh background always starts with a fresh menu
 * registry — menus do not survive background reloads in MV2, and the XUL
 * injection drops its previous elements before rebuilding).
 */
export async function registerMenus() {
  createResults = [];
  lastInjection = null;

  /* Command bridge FIRST — a click can never land on a null dispatcher,
   * even if the injection below somehow raced an eager user. Unknown
   * commands are logged, not thrown away silently. */
  if (browser.MailSweep?.onMenuCommand?.addListener) {
    browser.MailSweep.onMenuCommand.addListener(command => {
      const handler = XUL_COMMANDS[command];
      if (!handler) {
        console.warn(LOG_PREFIX, `Unknown Tools-menu command: "${command}"`);
        return;
      }
      /* Returning the promise lets tests (and anything else awaiting the
       * event) observe completion; Thunderbird ignores it. */
      return Promise.resolve()
        .then(handler)
        .catch(ex =>
          console.error(
            LOG_PREFIX,
            `Tools-menu command "${command}" failed:`,
            ex
          )
        );
    });
  }

  await injectToolsMenuNow();

  /* Folder pane context menu (WebExtension menus) — visible only on a
   * single account root. */
  await safeCreate({
    id: MENU_IDS.folderPane,
    contexts: ["folder_pane"],
    title: getMessage("menuFolderPane"),
    visible: false,
    onclick: async info => {
      if (info.selectedFolders.length === 1 && info.selectedFolders[0].isRoot) {
        await purgeAccount(info.selectedFolders[0]);
      } else {
        console.info(
          LOG_PREFIX,
          "Quick Sweep needs exactly one selected account root; got:",
          info.selectedFolders.map(f => `${f.accountId}${f.path}`)
        );
      }
    },
  });

  browser.menus.onShown.addListener(async info => {
    if (!info.contexts.includes("folder_pane")) {
      return;
    }
    const visible =
      info.selectedFolders.length === 1 && info.selectedFolders[0].isRoot;
    // Only touch the menu when visibility actually flips — every
    // update+refresh round-trip makes the context menu flicker.
    const currentlyListed = info.menuIds.includes(MENU_IDS.folderPane);
    if (visible !== currentlyListed) {
      try {
        await browser.menus.update(MENU_IDS.folderPane, { visible });
        await browser.menus.refresh();
        // Defensive reset for the NEXT open: Thunderbird keeps the last
        // visible state, and a stale visible=true would leak the entry into
        // message/folder context menus where it makes no sense.
        await browser.menus.update(MENU_IDS.folderPane, { visible: false });
      } catch (ex) {
        console.warn(LOG_PREFIX, "Folder-pane menu update failed:", ex);
      }
    }
  });

  /* Live-sync the native Tools submenu when the settings change anywhere
   * (options page, XUL toggle, import). Real key names this time; only the
   * timer keys re-inject — other writes (stats, folder lists) must not
   * touch the menu. */
  browser.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") {
      return;
    }
    if (changes.timer_interval_enabled || changes.timer_absolute_enabled) {
      injectToolsMenuNow().catch(ex =>
        console.error(LOG_PREFIX, "Tools menu re-injection failed:", ex)
      );
    }
  });

  /* A mail:3pane window opened AFTER our injection only gets the submenu if
   * we inject again — the experiment touches the most recent window at call
   * time, not every window forever. Debounced and delayed so the new window
   * has finished loading its menu bar before we touch it; a fresh retry
   * budget absorbs a window that is still mid-load.
   * Compose, message and popup windows are ignored: "normal" is the main
   * window, and a window without a type is treated as one. */
  if (browser.windows?.onCreated?.addListener) {
    browser.windows.onCreated.addListener(window => {
      if (window?.type && window.type !== "normal") {
        return;
      }
      if (windowTimer) {
        clearTimeout(windowTimer);
      }
      windowTimer = setTimeout(() => {
        windowTimer = null;
        retriesLeft = INJECTION_MAX_RETRIES;
        injectToolsMenuNow();
      }, WINDOW_OPEN_DELAY_MS);
    });
  }

  const refused = createResults.filter(entry => !entry.ok);
  if (refused.length) {
    console.error(
      LOG_PREFIX,
      `Folder-pane menu entries refused by Thunderbird: ${refused.map(entry => entry.id).join(", ")}`
    );
  } else {
    console.info(
      LOG_PREFIX,
      `Folder-pane menu entry created (${createResults.length}/1).`
    );
  }
  publishMenuState();
}
