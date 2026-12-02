/**
 * MailSweep — configuration access (background + options page)
 * ---------------------------------------------
 * Single source of truth for every stored setting. One batched
 * storage.local.get() per read (the original made one round-trip per key).
 * Folder ids that cannot be resolved are left out of the result but stay in
 * storage: a lookup can fail for a moment (accounts still loading) and must
 * not erase the user's selection.
 */

import { LOG_PREFIX } from "./shared.mjs";

/** Unresolved ids already reported: the config is read often. */
const warnedIds = new Set();

/** Heading of a failed probe in the diagnostics report; the page looks for it. */
export const PROBE_FAILED = "PROBE FAILED";

/** Display name of an account, falling back to its raw id. */
export async function accountNameOf(accountId) {
  try {
    // false: the folder tree is not needed, only the name.
    return (await browser.accounts.get(accountId, false))?.name ?? accountId;
  } catch {
    return accountId;
  }
}

/** Every stored key, with its default value. */
export const DEFAULTS = {
  // Quick Sweep (single account) actions.
  empty_trash: true,
  empty_junk: false,
  compact_folders: true,

  // MultiSweep target lists — arrays of MailFolder ids. Trash/Junk lists
  // hold account roots; the compact list may hold any folder.
  multi_trash_accounts: [],
  multi_junk_accounts: [],
  multi_compact_folders: [],

  // Scheduler target lists — same shape as the multi_* lists.
  timer_trash_accounts: [],
  timer_junk_accounts: [],
  timer_compact_folders: [],

  // Interval scheduler (minutes, 0 = off).
  timer_interval_enabled: false,
  timer_interval_startup: 0,
  timer_interval_loop: 0,

  // Daily scheduler ("HH:MM", local time).
  timer_absolute_enabled: false,
  timer_absolute: "09:00",

  // Confirmations.
  confirm_single_action: false,
  confirm_multi_action: false,

  // Notifications.
  notify_summary: true,
  notify_errors: true,
};

/** Keys whose stored value is an array of MailFolder ids. */
export const FOLDER_LIST_KEYS = new Set([
  "multi_trash_accounts",
  "multi_junk_accounts",
  "multi_compact_folders",
  "timer_trash_accounts",
  "timer_junk_accounts",
  "timer_compact_folders",
]);

/** Numeric keys (scheduler inputs arrive as text from the options page). */
const NUMBER_KEYS = new Set([
  "timer_interval_startup",
  "timer_interval_loop",
]);

/** The scheduler's switches and times: every timer_* key that is not a list. */
const TIMER_KEYS = Object.keys(DEFAULTS).filter(
  key => key.startsWith("timer_") && !FOLDER_LIST_KEYS.has(key)
);

/** Largest accepted delay in minutes (the max of the options-page inputs). */
const MAX_MINUTES = 100000;

/** A stored or imported delay as a whole number of minutes, 0 = off. */
function toMinutes(raw) {
  const num = Math.floor(Number(raw));
  return Number.isFinite(num) && num > 0 ? Math.min(num, MAX_MINUTES) : 0;
}

/**
 * Parse "HH:MM" (24h) with strict validation.
 *
 * @param {string} value
 * @returns {{ hours: number, minutes: number } | null}
 */
export function parseAbsoluteTime(value) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(value ?? "").trim());
  if (!match) {
    return null;
  }
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) {
    return null;
  }
  return { hours, minutes };
}

/**
 * The scheduler switches and times only — no folder is resolved, so this is
 * cheap enough to call on every tick.
 *
 * @returns {Promise<object>}
 */
export async function getTimerConfig() {
  const stored = await browser.storage.local.get(
    Object.fromEntries(TIMER_KEYS.map(key => [key, DEFAULTS[key]]))
  );
  for (const name of NUMBER_KEYS) {
    stored[name] = toMinutes(stored[name]);
  }
  return stored;
}

/**
 * Read every setting in one batched call, normalised to DEFAULTS' types.
 *
 * Folder lists are resolved to full MailFolder objects; unresolved ids are
 * skipped for this read only.
 *
 * @returns {Promise<object>} all settings; folder lists contain folder objects
 */
export async function getAllConfig() {
  const stored = await browser.storage.local.get(DEFAULTS);

  for (const [name, raw] of Object.entries(stored)) {
    if (FOLDER_LIST_KEYS.has(name)) {
      const ids = Array.isArray(raw) ? raw : [];
      // Resolve all ids in parallel, keeping their order. allSettled: a dead
      // folder id rejects (account removed) and must not abort the whole list.
      const settled = await Promise.allSettled(
        ids.map(id => browser.folders.get(id))
      );
      const folders = [];
      settled.forEach((result, index) => {
        if (result.status === "fulfilled" && result.value) {
          folders.push(result.value);
        } else if (!warnedIds.has(ids[index])) {
          warnedIds.add(ids[index]);
          console.warn(LOG_PREFIX, `Folder "${ids[index]}" from ${name} not found; skipped.`);
        }
      });
      stored[name] = folders;
    } else if (NUMBER_KEYS.has(name)) {
      stored[name] = toMinutes(raw);
    }
  }

  return stored;
}

/**
 * Persist one setting. Validates the shape for known key kinds so a
 * malformed options-page write can never poison the background logic.
 *
 * @param {string} name
 * @param {*} value
 */
export async function setConfig(name, value) {
  if (!(name in DEFAULTS)) {
    throw new Error(`Unknown MailSweep setting: ${name}`);
  }
  if (FOLDER_LIST_KEYS.has(name)) {
    if (!Array.isArray(value) || value.some(v => typeof v !== "string")) {
      throw new Error(`${name} must be an array of folder id strings`);
    }
  } else if (typeof DEFAULTS[name] === "boolean") {
    // Not !!value: the string "false" in a hand-edited backup is truthy.
    if (typeof value !== "boolean") {
      throw new Error(`${name} must be true or false`);
    }
  } else if (NUMBER_KEYS.has(name)) {
    // Number() alone would accept true, null or ["45"].
    const typed =
      typeof value === "number" || (typeof value === "string" && value.trim() !== "");
    if (!typed || !Number.isFinite(Number(value))) {
      throw new Error(`${name} must be a number of minutes`);
    }
    value = toMinutes(value);
  } else if (
    name === "timer_absolute" &&
    (typeof value !== "string" || !parseAbsoluteTime(value))
  ) {
    throw new Error(`${name} must be HH:MM (24h)`);
  }
  return browser.storage.local.set({ [name]: value });
}
