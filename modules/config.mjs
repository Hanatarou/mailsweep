/**
 * MailSweep — configuration access (background + options page)
 * ---------------------------------------------
 * Single source of truth for every stored setting. One batched
 * storage.local.get() per read (the original made one round-trip per key).
 * Folder ids that cannot be resolved are left out of the result but stay in
 * storage: a lookup can fail for a moment (accounts still loading) and must
 * not erase the user's selection.
 */

const LOG_PREFIX = "MAILSWEEP:";

/** Unresolved ids already reported: the config is read often. */
const warnedIds = new Set();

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
const FOLDER_LIST_KEYS = new Set([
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
      const num = Number(raw);
      stored[name] = Number.isFinite(num) && num > 0 ? Math.floor(num) : 0;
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
    value = !!value;
  }
  return browser.storage.local.set({ [name]: value });
}
