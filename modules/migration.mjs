/**
 * MailSweep — one-shot migration from the original Xpunge add-on (background)
 * ---------------------------------------------
 * The original Xpunge stored its settings in the `extensions.xpunge.*`
 * pref tree with folder selections as space-separated folder URLs (up to
 * and including version 4.x; 5.x moved them into its own storage.local,
 * which is sandboxed per add-on and NOT reachable from here).
 *
 * So this migration covers users coming straight from Xpunge ≤ 4.x.
 * Users of Xpunge 5.x re-enter their (few) settings once — every option
 * screen was deliberately laid out like the original to make that a
 * two-minute job. The migration runs exactly once (guarded by a storage
 * flag) and never touches the legacy prefs: Xpunge or a fork of it may
 * still be using them.
 */

import { DEFAULTS, FOLDER_LIST_KEYS, parseAbsoluteTime } from "./config.mjs";
import { LOG_PREFIX } from "./shared.mjs";

/** Starts that may try an unreadable value before the migration gives up. */
const MAX_ATTEMPTS = 5;

/** Separator Xpunge ≤ 4.x used between folder URLs in one pref. */
const URL_SEPARATOR = "   ";

/** Legacy pref name → new config key. */
const LEGACY_PREF_NAMES = {
  empty_trash: "extensions.xpunge.single.trash",
  empty_junk: "extensions.xpunge.single.junk",
  compact_folders: "extensions.xpunge.single.compact",
  multi_trash_accounts: "extensions.xpunge.multi.trash.accounts",
  multi_junk_accounts: "extensions.xpunge.multi.junk.accounts",
  multi_compact_folders: "extensions.xpunge.multi.compact.accounts",
  timer_trash_accounts: "extensions.xpunge.timer.trash.accounts",
  timer_junk_accounts: "extensions.xpunge.timer.junk.accounts",
  timer_compact_folders: "extensions.xpunge.timer.compact.accounts",
  timer_interval_enabled: "extensions.xpunge.timer.auto.check",
  timer_interval_startup: "extensions.xpunge.timer.auto.startup",
  timer_interval_loop: "extensions.xpunge.timer.auto.loop",
  timer_absolute_enabled: "extensions.xpunge.timer.auto.absolute.check",
  timer_absolute_hours: "extensions.xpunge.timer.auto.absolute.hours",
  timer_absolute_minutes: "extensions.xpunge.timer.auto.absolute.minutes",
  confirm_single_action: "extensions.xpunge.settings.single.confirm",
  confirm_multi_action: "extensions.xpunge.settings.multi.confirm",
};

/**
 * Run the migration once. Errors are caught per-entry: one unreadable
 * legacy value must not abort importing the rest.
 *
 * @returns {Promise<void>}
 */
export async function migrateLegacyPrefs() {
  const stored = await browser.storage.local.get({
    legacy_migrated: false,
    legacy_attempts: 0,
  });
  if (stored.legacy_migrated) {
    return;
  }

  const migrated = {};
  let reads = 0;
  const failed = new Set();

  for (const [name, legacyPref] of Object.entries(LEGACY_PREF_NAMES)) {
    try {
      const value = await browser.LegacyPrefs.getUserPref(legacyPref);
      reads++;
      if (value === null || value === undefined) {
        continue;
      }

      if (FOLDER_LIST_KEYS.has(name)) {
        const folderIds = await migrateFolderList(String(value));
        // Nothing resolved: keep the default rather than store an empty
        // selection that looks like a choice.
        if (!folderIds.length) {
          continue;
        }
        migrated[name] = folderIds;
      } else if (name === "timer_absolute_hours" || name === "timer_absolute_minutes") {
        // Merged into timer_absolute after the loop.
        migrated[name] = String(value);
      } else if (typeof DEFAULTS[name] === "boolean") {
        migrated[name] = Boolean(value);
      } else if (typeof DEFAULTS[name] === "number") {
        const num = Number(value);
        migrated[name] = Number.isFinite(num) ? num : DEFAULTS[name];
      } else {
        migrated[name] = value;
      }

      console.info(
        LOG_PREFIX,
        `Migrated legacy pref ${legacyPref} → ${name}.`
      );
    } catch (ex) {
      failed.add(name);
      console.error(
        LOG_PREFIX,
        `Could not migrate legacy pref ${legacyPref}:`,
        ex
      );
    }
  }

  // Half a time must not be completed with "00": leave the whole daily timer
  // for the retry.
  if (failed.has("timer_absolute_hours") || failed.has("timer_absolute_minutes")) {
    delete migrated.timer_absolute_hours;
    delete migrated.timer_absolute_minutes;
    delete migrated.timer_absolute_enabled;
  }

  // Merge the old hours/minutes pair into the new "HH:MM" string. Xpunge
  // defaulted both to "00" and a value left at its default is not read, so a
  // missing half is "00" — midnight when the timer is on and neither was set.
  if (
    migrated.timer_absolute_enabled ||
    Object.hasOwn(migrated, "timer_absolute_hours") ||
    Object.hasOwn(migrated, "timer_absolute_minutes")
  ) {
    const hours = String(migrated.timer_absolute_hours ?? "0").padStart(2, "0");
    const minutes = String(migrated.timer_absolute_minutes ?? "0").padStart(2, "0");
    migrated.timer_absolute = `${hours}:${minutes}`;
    delete migrated.timer_absolute_hours;
    delete migrated.timer_absolute_minutes;

    // An impossible legacy time: do not run a daily sweep at an hour the
    // user never chose, so the switch is not imported either.
    if (!parseAbsoluteTime(migrated.timer_absolute)) {
      console.warn(
        LOG_PREFIX,
        `Legacy daily time "${migrated.timer_absolute}" is invalid; daily timer not imported.`
      );
      delete migrated.timer_absolute;
      delete migrated.timer_absolute_enabled;
    }
  }

  // The prefs API itself is down: leave the flag unset and try next start.
  if (failed.size && !reads) {
    return;
  }

  // Never overwrite something already stored (a retried migration).
  const existing = await browser.storage.local.get(Object.keys(migrated));
  for (const key of Object.keys(migrated)) {
    if (existing[key] !== undefined) {
      delete migrated[key];
    }
  }

  if (Object.keys(migrated).length) {
    // Any imported timer setting, folder lists of a later retry included.
    if (Object.keys(migrated).some(key => key.startsWith("timer_"))) {
      migrated.arm_timers_on_start = true;
    }
    await browser.storage.local.set(migrated);
    console.info(LOG_PREFIX, "Imported settings from legacy Xpunge prefs.");
  } else {
    console.info(LOG_PREFIX, "No legacy Xpunge prefs to migrate.");
  }

  // Something could not be read: what was imported stays, and the next start
  // tries the rest (stored settings are never overwritten).
  if (failed.size) {
    const attempts = stored.legacy_attempts + 1;
    if (attempts < MAX_ATTEMPTS) {
      await browser.storage.local.set({ legacy_attempts: attempts });
      console.warn(LOG_PREFIX, `${failed.size} setting(s) not imported yet; retrying at the next start.`);
      return;
    }
    console.warn(
      LOG_PREFIX,
      `Giving up after ${attempts} starts; not imported: ${[...failed].join(", ")}.`
    );
  }
  await browser.storage.local.set({ legacy_migrated: true });
}

/**
 * Convert a legacy "url   url   url" string into an array of current
 * MailFolder ids. Folder URLs pointing at removed accounts/folders are
 * dropped — a migration must never resurrect dead references.
 *
 * @param {string} rawValue
 * @returns {Promise<string[]>}
 */
async function migrateFolderList(rawValue) {
  const urls = rawValue
    .split(URL_SEPARATOR)
    .map(url => url.trim())
    .filter(Boolean);
  const folderIds = [];
  for (const url of urls) {
    // null: the folder is gone. A rejection (no lookup possible) propagates.
    const folder = await browser.LegacyPrefs.getFolderForUrl(url);
    if (folder?.id) {
      folderIds.push(folder.id);
    }
  }
  return folderIds;
}
