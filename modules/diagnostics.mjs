/**
 * MailSweep — diagnostics report builder (background)
 * ---------------------------------------------
 * One call → a plain-text report a user can paste into a support chat,
 * covering everything MailSweep can know about its own health:
 *
 *   1. version stamp (extension, Thunderbird, platform) — from the
 *      experiment-side diagnose() probe;
 *   2. module import probes — chrome modules differ between Thunderbird versions;
 *   3. per-account folder state (junk/trash names, message counts,
 *      reclaimable bytes) WITHOUT touching any message;
 *   4. which native operations exist on a real folder;
 *   5. configured sweep targets (multi/timer), so misconfiguration shows up;
 *   6. the recent MailSweep log ring (see logger.mjs) — the errors the user
 *      would otherwise have to copy out of the Thunderbird debugger.
 *
 * The builder never throws: any failure becomes a section in the report.
 * E-mail addresses are redacted by default (privacy first); the options
 * page can turn redaction off when a case genuinely needs them. The
 * extension id is EXEMPT — it matches the e-mail pattern (…@…), but it is
 * the add-on's identity, not personal data, and hiding it from the very
 * report whose job is to identify the installation would be useless.
 */

import { getAllConfig, PROBE_FAILED } from "./config.mjs";
import { recentLogLines } from "./logger.mjs";
import { getMenuState } from "./menustate.mjs";
import { LOG_PREFIX } from "./shared.mjs";

/** Matches an e-mail address anywhere in a line. */
const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

/** Guard token for the extension id — NUL can never match EMAIL_PATTERN. */
const EXTID_SENTINEL = "\u0000EXTENSION-ID\u0000";

/**
 * Collapse an e-mail address to "***@***" so a shared report cannot leak
 * the user's contacts. Account display names survive (they help identify
 * which account failed) — the address itself does not.
 *
 * The extension id (mailsweep@hanatarou.github.io) matches the pattern but
 * is not personal data, so it is kept verbatim.
 *
 * @param {string} text
 * @param {string|null} extensionId - id to exempt from redaction
 * @returns {string}
 */
function redactEmails(text, extensionId = null) {
  if (extensionId && text.includes(extensionId)) {
    text = text.split(extensionId).join(EXTID_SENTINEL);
    text = text.replace(EMAIL_PATTERN, "***@***");
    return text.split(EXTID_SENTINEL).join(extensionId);
  }
  return text.replace(EMAIL_PATTERN, "***@***");
}

/**
 * OS codes → human names. Two vocabularies exist and both must map:
 * nsIAppInfo reports WINNT/Darwin/Linux (experiment probe), while
 * runtime.getPlatformInfo() reports win/mac/linux (WebExtension fallback).
 */
function osFriendly(os) {
  const map = {
    WINNT: "Windows",
    Darwin: "macOS",
    Linux: "Linux",
    Android: "Android",
    win: "Windows",
    mac: "macOS",
    linux: "Linux",
    android: "Android",
  };
  return map[os] ?? os;
}

/**
 * Run one environment source. A failure is recorded under its label, so the
 * report says which sources are dead instead of a bare "-".
 *
 * @param {string} label - source name for the error trail
 * @param {Function} fn - sync or async setter
 * @param {object} weEnv - accumulator ({values, errors})
 */
async function trySource(label, fn, weEnv) {
  try {
    await fn();
  } catch (ex) {
    weEnv.errors.push(`${label}: ${ex?.message ?? String(ex)}`);
  }
}

/**
 * Collect every WebExtension-side environment fact available in the
 * background context. None of these need the experiment, so they survive
 * even a broken experiment API — which is exactly when they matter most.
 * The runtime info calls return Promises and are awaited; every source
 * fails independently.
 *
 * @returns {Promise<object>} {manifestVersion, extensionId, uiLanguage,
 *                             browserInfo, platformInfo, errors[]}
 */
async function collectWebExtensionEnv() {
  const weEnv = {
    manifestVersion: null,
    extensionId: null,
    uiLanguage: null,
    browserInfo: null,
    platformInfo: null,
    errors: [],
  };
  await trySource("runtime.getManifest", () => {
    weEnv.manifestVersion = browser.runtime.getManifest()?.version ?? null;
  }, weEnv);
  await trySource("runtime.id", () => {
    weEnv.extensionId = browser.runtime.id ?? null;
  }, weEnv);
  await trySource("i18n.getUILanguage", () => {
    weEnv.uiLanguage =
      typeof browser.i18n?.getUILanguage === "function"
        ? browser.i18n.getUILanguage()
        : null;
  }, weEnv);
  await trySource("runtime.getBrowserInfo", async () => {
    weEnv.browserInfo =
      typeof browser.runtime?.getBrowserInfo === "function"
        ? await browser.runtime.getBrowserInfo()
        : null;
  }, weEnv);
  await trySource("runtime.getPlatformInfo", async () => {
    weEnv.platformInfo =
      typeof browser.runtime?.getPlatformInfo === "function"
        ? await browser.runtime.getPlatformInfo()
        : null;
  }, weEnv);
  return weEnv;
}

/**
 * Render the environment lines (OS, versions, locale) from LAYERED sources:
 * the experiment's appinfo probe is primary; the WebExtension runtime APIs
 * are the fallback; every unavailable field says which sources failed
 * instead of printing a bare "-".
 *
 * @param {object} diag - browser.MailSweep.diagnose() result
 * @param {object} weEnv - collectWebExtensionEnv() result
 * @returns {string[]} report lines
 */
function renderEnvironment(diag, weEnv) {
  const lines = [];

  const appRaw = diag?.app;
  const app = appRaw && !appRaw.error ? appRaw : null;
  if (appRaw?.error) {
    lines.push(`  app probe failed: ${appRaw.error}`);
  } else if (!app) {
    lines.push("  app probe returned nothing");
  }
  const exp = field => (app && app[field] != null ? app[field] : null);

  /* Extension identity — manifest first (never depends on the experiment);
   * a mismatch with the experiment-side copy is itself a reportable fact. */
  const extVersion = weEnv.manifestVersion ?? exp("extensionVersion");
  lines.push(`  Extension version: ${extVersion ?? "(unavailable)"}`);
  if (
    weEnv.manifestVersion &&
    exp("extensionVersion") &&
    weEnv.manifestVersion !== exp("extensionVersion")
  ) {
    lines.push(
      `    (experiment reports ${exp("extensionVersion")} — extension updated while Thunderbird was running?)`
    );
  }
  lines.push(`  Extension id: ${weEnv.extensionId ?? "(unavailable)"}`);

  /* Application name + version — experiment appinfo → getBrowserInfo. */
  const appName = exp("app");
  const appVersion = exp("version");
  const platformVersion = exp("platformVersion");
  if (appName && appVersion) {
    lines.push(
      `  Thunderbird: ${appName} ${appVersion}${
        platformVersion && platformVersion !== appVersion
          ? ` (platform ${platformVersion})`
          : ""
      }`
    );
  } else if (weEnv.browserInfo?.name && weEnv.browserInfo?.version) {
    lines.push(
      `  Thunderbird: ${weEnv.browserInfo.name} ${weEnv.browserInfo.version} (from WebExtension runtime)`
    );
  } else {
    const parts = [probeTrail(appRaw, app),
      weEnv.browserInfo ? null : "runtime.getBrowserInfo: unavailable",
    ].filter(Boolean);
    lines.push(`  Thunderbird: (unavailable — ${parts.join("; ")})`);
  }

  /* OS — experiment appinfo.OS → getPlatformInfo().os. */
  const expOs = exp("os");
  if (expOs) {
    const abi = exp("abi");
    lines.push(
      `  OS: ${osFriendly(expOs)} (${expOs}${abi ? `, ${abi}` : ""})`
    );
  } else if (weEnv.platformInfo?.os) {
    lines.push(
      `  OS: ${osFriendly(weEnv.platformInfo.os)} (${weEnv.platformInfo.os}, from WebExtension runtime)`
    );
  } else {
    const parts = [probeTrail(appRaw, app),
      weEnv.platformInfo ? null : "runtime.getPlatformInfo: unavailable",
    ].filter(Boolean);
    lines.push(`  OS: (unavailable — ${parts.join("; ")})`);
  }

  /* Locale — experiment appLocaleAsBCP47 → i18n.getUILanguage(). */
  const expLocale = exp("locale");
  const requested = exp("requestedLocales");
  if (expLocale) {
    lines.push(
      `  UI locale: ${expLocale}${requested ? ` (requested: ${requested})` : ""}`
    );
  } else if (weEnv.uiLanguage) {
    lines.push(`  UI locale: ${weEnv.uiLanguage} (extension UI language)`);
  } else {
    const parts = [probeTrail(appRaw, app),
      weEnv.uiLanguage ? null : "i18n.getUILanguage: unavailable",
    ].filter(Boolean);
    lines.push(`  UI locale: (unavailable — ${parts.join("; ")})`);
  }

  if (weEnv.errors.length) {
    lines.push(`  WebExtension environment sources failed: ${weEnv.errors.join("; ")}`);
  }
  return lines;
}

/**
 * First element of an unavailability trail: why the experiment-side value is
 * missing. Shared by the Thunderbird / OS / UI-locale fallback blocks.
 *
 * @param {object} appRaw - raw diag.app (may be an {error} wrapper or null)
 * @param {object|null} app - unwrapped app object (null when unavailable)
 * @returns {string|null} trail entry, or null when the probe simply succeeded
 */
function probeTrail(appRaw, app) {
  if (appRaw?.error) {
    return `app probe: ${appRaw.error}`;
  }
  if (!app) {
    return "app probe: no data";
  }
  return null;
}

/**
 * Render the experiment-side DiagReport into readable lines.
 *
 * @param {object} diag - browser.MailSweep.diagnose() result
 * @returns {string[]} report lines
 */
function renderDiag(diag) {
  const lines = [];
  if (!diag || typeof diag !== "object") {
    lines.push("  experiment diagnose() returned nothing");
    return lines;
  }
  if (diag.fatal) {
    lines.push(`  collection failed: ${diag.fatal}`);
    return lines;
  }

  lines.push("Sandbox globals:");
  for (const [name, type] of Object.entries(diag.globals ?? {})) {
    lines.push(`  ${name}: ${type}`);
  }

  lines.push("Chrome modules (import probe):");
  for (const mod of diag.modules ?? []) {
    if (mod.ok) {
      lines.push(`  OK   ${mod.name}`);
    } else if (mod.note) {
      // Expected absence (a module Thunderbird no longer ships). Rendering
      // it as FAIL would make a healthy build look broken — the note explains
      // why the probe targets a module that is gone.
      lines.push(`  GONE ${mod.name} — ${mod.note}`);
    } else {
      lines.push(`  FAIL ${mod.name} — ${mod.error}`);
    }
  }

  lines.push(
    `Account manager: ${diag.accountManager?.ok ? "OK" : "UNAVAILABLE"}${
      diag.accountManager?.accountCount != null
        ? ` (${diag.accountManager.accountCount} account(s))`
        : ""
    }${diag.accountManager?.error ? ` — ${diag.accountManager.error}` : ""}`
  );

  if (diag.mailSession) {
    lines.push(`Mail session: ${diag.mailSession.ok ? "OK" : "UNAVAILABLE"}`);
  }

  // A plain array on success, {error} on failure.
  const accounts = diag.accounts;
  lines.push("Accounts:");
  if (!Array.isArray(accounts)) {
    lines.push(`  account probe failed: ${accounts?.error ?? "unknown error"}`);
  } else {
    for (const account of accounts) {
      lines.push(`  - ${account.name} (key=${account.key}, type=${account.type})`);
      if (account.error) {
        lines.push(`    probe error: ${account.error}`);
      }
      for (const junk of account.junk ?? []) {
        lines.push(`    junk : ${junk.name} — ${junk.messages} message(s)`);
      }
      if (!(account.junk ?? []).length) {
        lines.push("    junk : (none found)");
      }
      for (const trash of account.trash ?? []) {
        lines.push(
          `    trash: ${trash.name} — ${trash.messages} message(s), ${trash.expungedBytes} byte(s) reclaimable`
        );
      }
      if (!(account.trash ?? []).length) {
        lines.push("    trash: (none found)");
      }
      lines.push(`    root reclaimable: ${account.rootExpungedBytes} byte(s)`);
    }
  }

  lines.push("Native folder operations available:");
  for (const [op, present] of Object.entries(diag.operations ?? {})) {
    if (typeof present === "boolean") {
      lines.push(`  ${op}: ${present ? "yes" : "no"}`);
    }
  }
  if (diag.operations?.probeFolder) {
    lines.push(`  (probed on: ${diag.operations.probeFolder})`);
  }
  if (diag.operations?.error) {
    lines.push(`  probe error: ${diag.operations.error}`);
  }

  return lines;
}

/**
 * Render the menu-integration lines — what actually happened to every UI
 * entry point, so a UI failure is never silent.
 *
 * @returns {string[]} report lines
 */
function renderMenuIntegration(diag) {
  const lines = [];
  const state = getMenuState();
  if (!state) {
    lines.push("  (menu state not published yet — menus module did not run)");
    return lines;
  }
  const xul = state.xulToolsMenu;
  if (!xul) {
    lines.push("  Tools menu (native injection): (not attempted yet)");
  } else if (xul.ok) {
    const wins = xul.value?.windows;
    lines.push(
      `  Tools menu (native injection): OK — ${xul.value?.inserted ?? "?"} entries under "${xul.value?.parent ?? "?"}"` +
        (wins != null
          ? ` in ${wins} window(s)` +
            (xul.value?.failedWindows ? ` (${xul.value.failedWindows} window(s) failed)` : "")
          : "") +
        (xul.value?.appMenuWindows != null
          ? `; app menu in ${xul.value.appMenuWindows} window(s)`
          : "")
    );
  } else {
    lines.push(`  Tools menu (native injection): FAILED — ${xul.error}`);
    lines.push("    (toolbar button and keyboard shortcuts remain available)");
  }

  // Live DOM probe from the experiment — distinguishes "injected and
  // present, menubar hidden" from "wiped after injection".
  const mp = diag?.menuProbe;
  if (mp && !mp.error) {
    const parts = [`menubar: ${mp.menubarMenus?.join(", ") || "none"}`];
    if (mp.toolsId) {
      parts.push(`Tools menu id: ${mp.toolsId}`);
      if (mp.popupChildren != null) {
        parts.push(`popup children: ${mp.popupChildren}`);
      }
      if (mp.injectedUnderPopup != null) {
        parts.push(`${mp.injectedUnderPopup} injected under popup`);
      }
    } else {
      parts.push("Tools menu: NOT FOUND in window DOM");
    }
    parts.push(`injected nodes in window: ${mp.injectedTotal ?? 0}`);
    if (mp.menubarHidden != null) {
      parts.push(
        `menu bar hidden: ${mp.menubarHidden ? "yes — press Alt to show it" : "no"}`
      );
    }
    if (mp.windowUrl) {
      parts.push(`probed window: ${mp.windowUrl}`);
    }
    lines.push(`  Window DOM probe: ${parts.join(" | ")}`);
  } else if (mp?.error) {
    lines.push(`  Window DOM probe failed: ${mp.error}`);
  } else if (!mp) {
    lines.push("  Window DOM probe: (no mail window open, or older experiment build)");
  }
  const fp = state.folderPane;
  if (!fp) {
    lines.push("  Folder-pane context menu: (unknown)");
  } else if (fp.created) {
    lines.push("  Folder-pane context menu: OK (WebExtension menus API)");
  } else {
    lines.push(
      `  Folder-pane context menu: FAILED — refused entries: ${fp.refused.join(", ") || "(none listed)"}`
    );
  }
  return lines;
}

/** Damaged data costs one section of the report, never the whole report. */
function renderSafely(render) {
  try {
    return render();
  } catch (ex) {
    return [`  (section failed: ${ex?.message ?? String(ex)})`];
  }
}

/**
 * Build the full report text. Never throws.
 *
 * @param {{ includeEmails?: boolean }} options
 * @returns {Promise<string>}
 */
export async function buildDiagnosticReport({ includeEmails = false } = {}) {
  const sections = [];
  const stamp = new Date().toISOString();

  sections.push(`MailSweep diagnostics report — ${stamp}`);
  sections.push("=".repeat(60));

  let manifest = null;
  try {
    manifest = browser.runtime.getManifest();
  } catch {
    // Report continues without a version stamp.
  }
  sections.push(
    `MailSweep version: ${manifest?.version ?? "unknown"}`
  );

  sections.push("");
  sections.push("== Environment & capability probes");
  /* WebExtension-side facts are collected FIRST and independently: they do
   * not depend on the experiment, so they survive the exact scenario this
   * report exists for (experiment broken → user pastes the report). */
  const weEnv = await collectWebExtensionEnv();
  let diag = null;
  let diagError = null;
  try {
    if (typeof browser.MailSweep?.diagnose !== "function") {
      throw new Error("browser.MailSweep.diagnose is not available (experiment not loaded)");
    }
    diag = await browser.MailSweep.diagnose();
  } catch (ex) {
    diagError = ex?.message ?? String(ex);
  }
  sections.push(...renderSafely(() => renderEnvironment(diag, weEnv)));
  if (diagError) {
    sections.push(
      `  ${PROBE_FAILED}: ${diagError}` +
        `\n  (This usually means the experiment API itself failed to load.` +
        `\n   Remove and re-install the add-on.)`
    );
  } else {
    sections.push(...renderSafely(() => renderDiag(diag)));
  }

  sections.push("");
  sections.push("== Menu integration");
  sections.push(...renderSafely(() => renderMenuIntegration(diag)));

  sections.push("");
  sections.push("== Configured sweep targets");
  try {
    const cfg = await getAllConfig();
    const describe = list =>
      list.length ? list.map(folder => folder.accountId + folder.path).join(", ") : "(none)";
    sections.push(`  MultiSweep trash  : ${describe(cfg.multi_trash_accounts)}`);
    sections.push(`  MultiSweep junk   : ${describe(cfg.multi_junk_accounts)}`);
    sections.push(`  MultiSweep compact: ${describe(cfg.multi_compact_folders)}`);
    sections.push(`  Scheduler trash   : ${describe(cfg.timer_trash_accounts)}`);
    sections.push(`  Scheduler junk    : ${describe(cfg.timer_junk_accounts)}`);
    sections.push(`  Scheduler compact : ${describe(cfg.timer_compact_folders)}`);
    sections.push(
      `  Timers: interval ${cfg.timer_interval_enabled ? `on (startup ${cfg.timer_interval_startup} min, every ${cfg.timer_interval_loop} min)` : "off"}, daily ${cfg.timer_absolute_enabled ? `on (${cfg.timer_absolute})` : "off"}`
    );
    sections.push(
      `  Notifications: summary ${cfg.notify_summary ? "on" : "off"}, errors ${cfg.notify_errors ? "on" : "off"}`
    );
  } catch (ex) {
    sections.push(`  CONFIG READ FAILED: ${ex?.message ?? String(ex)}`);
  }

  sections.push("");
  sections.push("== Recent MailSweep log (last 120 lines, oldest first)");
  const lines = recentLogLines(120);
  if (lines.length) {
    sections.push(...lines.map(line => `  ${line}`));
  } else {
    sections.push("  (no log lines captured)");
  }

  sections.push("");
  sections.push("=".repeat(60));
  sections.push("End of report.");

  let text = sections.join("\n");
  if (!includeEmails) {
    text = redactEmails(text, weEnv.extensionId);
  }
  return text;
}

/**
 * Copy the diagnostics report to the clipboard from a menu click. Thunderbird
 * only allows clipboard writes from a focused document; when the background
 * write is rejected (document focus policy), fall back to opening the
 * options page, whose Diagnostics tab has a reliable in-page copy button.
 *
 * @returns {Promise<"copied"|"opened-options">} what actually happened
 */
export async function copyDiagnosticReport() {
  try {
    const report = await buildDiagnosticReport({ includeEmails: false });
    await navigator.clipboard.writeText(report);
    return "copied";
  } catch (ex) {
    console.warn(
      LOG_PREFIX,
      "Clipboard copy failed from background — opening the options page instead:",
      ex
    );
    try {
      await browser.runtime.openOptionsPage();
    } catch {
      // Nothing else we can do; the user can open the options page manually.
    }
    return "opened-options";
  }
}
