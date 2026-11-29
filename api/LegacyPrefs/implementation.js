/**
 * MailSweep — LegacyPrefs Experiment API (parent process)
 * ---------------------------------------------
 * Deliberately tiny: three primitives used ONCE by the one-shot migration in
 * modules/migration.mjs to import settings from the original Xpunge add-on
 * (pre-5.0 stored its configuration in the extensions.xpunge.* pref tree,
 * with folder selections saved as space-separated folder URLs).
 *
 * This API is intentionally read/clear-only. It never writes prefs: the new
 * add-on's settings live exclusively in storage.local, so uninstalling it
 * leaves zero residue in about:config.
 *
 * Sandbox rules (same as api/MailSweep/implementation.js — see its design
 * note 2 for the full story): all experiment implementation files share one
 * scope, `Services` and `ExtensionCommon` arrive as TB 128+ sandbox globals,
 * and gre modules (resource://gre/…) must NOT be imported. App modules are
 * imported lazily inside try/catch, because they come and go between
 * Thunderbird versions; nothing in this file may fail at evaluation time. Everything lives inside an
 * IIFE so the shared scope sees exactly one binding, `var LegacyPrefs`.
 * Regression-tested by test/experiment-scope.test.mjs.
 */

/* global ExtensionCommon, Services */

"use strict";

var LegacyPrefs = (() => {
  let _mailUtils;

  /**
   * Lazily import MailUtils (used only by getFolderForUrl during one-shot
   * migration). Returns null when the module cannot be imported on this
   * Thunderbird build — the migration then simply finds no folders, instead
   * of breaking the whole experiment file.
   */
  function getMailUtils() {
    if (_mailUtils !== undefined) {
      return _mailUtils;
    }
    try {
      _mailUtils =
        ChromeUtils.importESModule("resource:///modules/MailUtils.sys.mjs")
          .MailUtils ?? null;
    } catch (ex) {
      console.warn(
        "MAILSWEEP:",
        "MailUtils.sys.mjs import failed:",
        ex?.message ?? String(ex)
      );
      _mailUtils = null;
    }
    return _mailUtils;
  }

  return class LegacyPrefs extends ExtensionCommon.ExtensionAPI {
    getAPI(context) {
      return {
        LegacyPrefs: {
          /**
           * User-set value of a pref, or null when the user never touched it.
           * Migration must not copy factory defaults — only choices the user
           * actually made.
           */
          async getUserPref(prefName) {
            if (!Services.prefs.prefHasUserValue(prefName)) {
              return null;
            }
            switch (Services.prefs.getPrefType(prefName)) {
              case Services.prefs.PREF_BOOL:
                return Services.prefs.getBoolPref(prefName);
              case Services.prefs.PREF_INT:
                return Services.prefs.getIntPref(prefName);
              case Services.prefs.PREF_STRING:
                return Services.prefs.getStringPref(prefName);
              default:
                return null;
            }
          },

          /**
           * Clear a user pref after successful migration. Never throws:
           * clearing a non-existent pref is a harmless no-op here.
           */
          async clearUserPref(prefName) {
            try {
              Services.prefs.clearUserPref(prefName);
              return true;
            } catch (ex) {
              // NOTE: plain literals here, never a shared LOG_PREFIX — the
              // experiment scope has no such binding, and an undeclared identifier
              // inside a catch would mask the original error.
              console.error(
                "MAILSWEEP:",
                `Could not clear legacy pref <${prefName}>:`,
                ex
              );
              return false;
            }
          },

          /**
           * Resolve a legacy folder URL to a current MailFolder. Returns null
           * for folders that no longer exist (removed accounts are expected
           * after years of use — dropping them is the correct migration, not
           * an error).
           */
          async getFolderForUrl(url) {
            try {
              const mailUtils = getMailUtils();
              if (!mailUtils?.getExistingFolder) {
                console.warn(
                  "MAILSWEEP:",
                  "MailUtils unavailable — skipping legacy folder lookup."
                );
                return null;
              }
              const nativeFolder = mailUtils.getExistingFolder(url, true);
              if (!nativeFolder) {
                return null;
              }
              return context.extension.folderManager.convert(nativeFolder);
            } catch (ex) {
              console.error("MAILSWEEP:", `Failed to read folder: ${url}`);
              return null;
            }
          },
        },
      };
    }
  };
})();
