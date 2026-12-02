/**
 * MailSweep — LegacyPrefs Experiment API (parent process)
 * ---------------------------------------------
 * Deliberately tiny: two primitives used ONCE by the one-shot migration in
 * modules/migration.mjs to import settings from the original Xpunge add-on
 * (pre-5.0 stored its configuration in the extensions.xpunge.* pref tree,
 * with folder selections saved as space-separated folder URLs).
 *
 * This API is intentionally read-only. The old prefs may still be in use by
 * Xpunge or a fork of it, so they are left untouched; MailSweep's own
 * settings live exclusively in storage.local.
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
  var LOG_PREFIX = "MAILSWEEP:";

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
        LOG_PREFIX,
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
           * Resolve a legacy folder URL to a current MailFolder. Returns null
           * for folders that no longer exist (removed accounts are expected
           * after years of use — dropping them is the correct migration, not
           * an error). Rejects when no lookup is possible at all, so the
           * migration can tell the two apart and try again.
           */
          async getFolderForUrl(url) {
            const mailUtils = getMailUtils();
            if (!mailUtils?.getExistingFolder) {
              throw new Error("MailUtils unavailable — cannot look up folders");
            }
            try {
              const nativeFolder = mailUtils.getExistingFolder(url, true);
              if (!nativeFolder) {
                return null;
              }
              return context.extension.folderManager.convert(nativeFolder);
            } catch (ex) {
              console.error(LOG_PREFIX, `Failed to read folder: ${url}`, ex);
              return null;
            }
          },
        },
      };
    }
  };
})();
