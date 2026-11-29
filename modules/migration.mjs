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
 * flag) and clears the legacy prefs afterwards so the old tree does not
 * linger in about:config.
 */

import { DEFAULTS } from "./config.mjs";

const LOG_PREFIX = "MAILSWEEP:";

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

/** Config keys that hold folder id arrays (legacy values are URL strings). */
const FOLDER_KEYS = new Set([
  "multi_trash_accounts",
  "multi_junk_accounts",
  "multi_compact_folders",
  "timer_trash_accounts",
  "timer_junk_accounts",
  "timer_compact_folders",
]);

/**
 * Run the migration once. Errors are caught per-entry: one unreadable
 * legacy value must not abort importing the rest.
 *
 * @returns {Promise<void>}
 */
export async function migrateLegacyPrefs() {
  const stored = await browser.storage.local.get({ legacy_migrated: false });
  if (stored.legacy_migrated) {
    return;
  }

  const migrated = {};
  const imported = [];

  for (const [name, legacyPref] of Object.entries(LEGACY_PREF_NAMES)) {
    try {
      const value = await browser.LegacyPrefs.getUserPref(legacyPref);
      if (value === null || value === undefined) {
        continue;
      }

      if (FOLDER_KEYS.has(name)) {
        const folderIds = await migrateFolderList(String(value));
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

      imported.push(legacyPref);
      console.info(
        LOG_PREFIX,
        `Migrated legacy pref ${legacyPref} → ${name}.`
      );
    } catch (ex) {
      console.error(
        LOG_PREFIX,
        `Could not migrate legacy pref ${legacyPref}:`,
        ex
      );
    }
  }

  // Merge the old hours/minutes pair into the new "HH:MM" string.
  if (
    Object.hasOwn(migrated, "timer_absolute_hours") ||
    Object.hasOwn(migrated, "timer_absolute_minutes")
  ) {
    const hours = String(migrated.timer_absolute_hours ?? "0").padStart(2, "0");
    const minutes = String(migrated.timer_absolute_minutes ?? "0").padStart(2, "0");
    migrated.timer_absolute = `${hours}:${minutes}`;
    delete migrated.timer_absolute_hours;
    delete migrated.timer_absolute_minutes;
  }

  if (Object.keys(migrated).length) {
    await browser.storage.local.set(migrated);
    console.info(
      LOG_PREFIX,
      `Imported ${Object.keys(migrated).length} setting(s) from legacy Xpunge prefs.`
    );
  } else {
    console.info(LOG_PREFIX, "No legacy Xpunge prefs to migrate.");
  }

  await browser.storage.local.set({ legacy_migrated: true });

  // Only now that everything is saved is it safe to drop the old values.
  for (const legacyPref of imported) {
    try {
      await browser.LegacyPrefs.clearUserPref(legacyPref);
    } catch (ex) {
      console.error(LOG_PREFIX, `Could not clear legacy pref ${legacyPref}:`, ex);
    }
  }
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
  const urls = rawValue.split(URL_SEPARATOR).filter(url => url.trim());
  const folderIds = [];
  for (const url of urls) {
    try {
      const folder = await browser.LegacyPrefs.getFolderForUrl(url);
      if (folder?.id) {
        folderIds.push(folder.id);
      }
    } catch (ex) {
      console.error(LOG_PREFIX, `Dropping legacy folder "${url}":`, ex);
    }
  }
  return folderIds;
}
