/**
 * MailSweep — background script
 * ---------------------------------------------
 * Sweeps the Trash and Junk folders of multiple accounts and compacts
 * folders — manually (Quick Sweep / MultiSweep) or on a schedule, with
 * per-run statistics and summary notifications.
 *
 * Startup order matters:
 *   1. logger.mjs (import side-effect) — console tap + error capture, so
 *      every log line from here on lands in the diagnostics ring.
 *   2. migrateLegacyPrefs()  — import old Xpunge settings BEFORE anything
 *      reads them, so the first UI paint already shows migrated values.
 *   3. registerMenus()       — reads config; must see migrated values.
 *   4. startTimer()          — arms the minute alarm and stamps the session.
 *   5. Wire the keyboard command and the options-page "Sweep now"
 *      message.
 */

import "./modules/logger.mjs";
import { LOG_PREFIX } from "./modules/shared.mjs";
import { migrateLegacyPrefs } from "./modules/migration.mjs";
import { registerMenus, copyDiagFromMenu } from "./modules/menus.mjs";
import { startTimer } from "./modules/timer.mjs";
import { isRunning, purgeMulti } from "./modules/runner.mjs";
import { buildDiagnosticReport } from "./modules/diagnostics.mjs";
import { resetStats } from "./modules/stats.mjs";

// One failing step must not leave the button and shortcuts unregistered.
for (const step of [migrateLegacyPrefs, registerMenus, startTimer]) {
  try {
    await step();
  } catch (ex) {
    console.error(LOG_PREFIX, `Startup step "${step.name}" failed:`, ex);
  }
}

/* Toolbar button: a plain button that runs MultiSweep. */
browser.browserAction.onClicked.addListener(() => {
  purgeMulti();
});

/* Keyboard commands: Ctrl+Shift+X → MultiSweep, Ctrl+Alt+M → copy the
 * diagnostics report (copyDiagFromMenu notifies the user either way). */
if (browser.commands?.onCommand) {
  browser.commands.onCommand.addListener(command => {
    if (command === "purge-now") {
      purgeMulti();
    }
    if (command === "copy-diag-report") {
      // Returned so callers can await the copy+notification round-trip.
      return copyDiagFromMenu();
    }
    return undefined;
  });
}

/* Options page messaging: trigger MultiSweep and query the run lock so the
 * "Sweep now" button can disable itself while a sweep is in flight.
 * Returning a Promise for the state query delivers the answer through the
 * message channel; returning undefined for fire-and-forget messages tells
 * Thunderbird there is no async response. */
browser.runtime.onMessage.addListener(message => {
  if (message?.type === "purge-multi") {
    purgeMulti();
    return undefined;
  }
  if (message?.type === "reset-stats") {
    // Written here so it cannot interleave with a finishing sweep.
    return resetStats().then(() => ({ ok: true }));
  }
  if (message?.type === "is-running") {
    return Promise.resolve({ running: isRunning() });
  }
  if (message?.type === "build-diag-report") {
    // buildDiagnosticReport never throws — failures become report sections.
    return buildDiagnosticReport({
      includeEmails: message.includeEmails === true,
    }).then(report => ({ report }));
  }
  return undefined;
});

console.info(LOG_PREFIX, "Background started.");
