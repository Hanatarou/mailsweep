/**
 * MailSweep — options page logic
 * ---------------------------------------------
 * Loads, renders and persists every setting through modules/config.mjs and
 * modules/stats.mjs (same storage the background reads — no second source
 * of truth). Anything changed here is live immediately: the background's
 * scheduler and menus read storage on every tick / toggle.
 *
 * Wiring overview:
 *   - elements with [data-preference] auto-load and auto-save (checkbox,
 *     number, time);
 *   - the two account trees (multi / timer) are checkbox grids per account,
 *     saved as folder-id arrays;
 *   - the compact lists are managed through <mail-folder-picker> + a
 *     multi-select, also saved as folder-id arrays;
 *   - Statistics renders modules/stats.mjs documents and live-refreshes on
 *     storage.onChanged, so a "Sweep now" run updates the numbers in place;
 *   - Settings backup: JSON export/import for moving configuration between
 *     profiles or machines.
 */

import { registerMailFolderPicker } from "./folderPicker.mjs";
import { DEFAULTS, getAllConfig, setConfig } from "../modules/config.mjs";
import { getStats, resetStats, humanBytes, humanDuration } from "../modules/stats.mjs";
import { getMessage } from "../modules/i18n.mjs";

const LOG_PREFIX = "MAILSWEEP:";

function $(selector) {
  return document.querySelector(selector);
}

function $$(selector) {
  return document.querySelectorAll(selector);
}

/** Save `text` as a downloaded file. */
function downloadFile(fileName, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = fileName;
  anchor.click();
  URL.revokeObjectURL(url);
}

/* ---------------------------------------------------------------------- */
/* Localization of static HTML                                             */
/* ---------------------------------------------------------------------- */

/**
 * Manifest fields get their __MSG_…__ placeholders substituted automatically;
 * plain HTML does not. Walk text nodes and the translatable attributes once at
 * load.
 */
function localizePage() {
  const pattern = /__MSG_([A-Za-z0-9_]+)__/g;
  const substitute = text =>
    text.replace(pattern, (_, key) => getMessage(key));

  document.title = substitute(document.title);

  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  let node;
  while ((node = walker.nextNode())) {
    if (node.nodeValue.includes("__MSG_")) {
      node.nodeValue = substitute(node.nodeValue);
    }
  }

  for (const element of document.body.querySelectorAll("*")) {
    for (const attribute of ["title", "placeholder", "aria-placeholder", "aria-label"]) {
      const value = element.getAttribute?.(attribute);
      if (value?.includes("__MSG_")) {
        element.setAttribute(attribute, substitute(value));
      }
    }
  }
}

/* ---------------------------------------------------------------------- */
/* Tabs                                                                    */
/* ---------------------------------------------------------------------- */

const LAST_TAB_KEY = "mailsweep.activeTab";

function initTabs() {
  const tabs = [...$$("#tabList [role='tab']")];

  const activate = tab => {
    for (const candidate of tabs) {
      const selected = candidate === tab;
      candidate.setAttribute("aria-selected", String(selected));
      const panel = document.getElementById(candidate.getAttribute("aria-controls"));
      if (panel) {
        panel.setAttribute("aria-hidden", String(!selected));
      }
    }
    try {
      localStorage.setItem(LAST_TAB_KEY, tab.id);
    } catch {
      // Private window — remembering the tab is optional.
    }
  };

  for (const tab of tabs) {
    tab.addEventListener("click", () => activate(tab));
    tab.addEventListener("keydown", event => {
      // Left/Right arrows walk the tablist, like native tab widgets.
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") {
        return;
      }
      event.preventDefault();
      const index = tabs.indexOf(tab);
      const next = tabs[(index + (event.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length];
      next.focus();
      activate(next);
    });
  }

  let remembered = null;
  try {
    remembered = localStorage.getItem(LAST_TAB_KEY);
  } catch {
    remembered = null;
  }
  activate(tabs.find(tab => tab.id === remembered) ?? tabs[0]);
}

/* ---------------------------------------------------------------------- */
/* Simple preference bindings                                              */
/* ---------------------------------------------------------------------- */

/* Show a stored value in its control. Setting it from code fires no
 * "change" event, so this never writes back to storage. */
function showPreference(element, value) {
  switch (element.type) {
    case "checkbox":
      element.checked = !!value;
      break;
    case "number":
      element.value = Number(value) || 0;
      break;
    default:
      element.value = value ?? "";
  }
}

/* Live refresh while the page is open: a toggle made in the menus (or any
 * other writer) shows up here without reopening the settings. */
function bindPreferenceSync() {
  browser.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") {
      return;
    }
    for (const element of $$("[data-preference]")) {
      const name = element.dataset.preference;
      if (name in DEFAULTS && name in changes) {
        showPreference(element, changes[name].newValue ?? DEFAULTS[name]);
      }
    }
  });
}

async function bindPreference(element, config) {
  const name = element.dataset.preference;
  if (!(name in DEFAULTS)) {
    console.warn(LOG_PREFIX, `Unknown preference "${name}" — skipped.`);
    return;
  }

  showPreference(element, config[name]);

  element.addEventListener("change", () => {
    let next = element.value;
    if (element.type === "checkbox") {
      next = element.checked;
    } else if (element.type === "number") {
      const parsed = Math.floor(Number(next));
      next = Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
    }
    setConfig(name, next).catch(ex =>
      console.error(LOG_PREFIX, `Could not save "${name}":`, ex)
    );
  });
}

/* ---------------------------------------------------------------------- */
/* Account trees (Trash / Junk per account)                                */
/* ---------------------------------------------------------------------- */

const PREFIXES = ["multi", "timer"];

/**
 * Build the account × (Trash, Junk) grid for one prefix and wire its
 * select-all / clear buttons. Every toggle saves immediately.
 */
async function buildAccountTree(prefix, accounts, config) {
  const tbody = $(`#${prefix}-tree tbody`);

  for (const account of accounts) {
    const row = document.createElement("tr");

    const nameCell = document.createElement("td");
    nameCell.textContent = account.name;
    row.append(nameCell);

    for (const kind of ["trash", "junk"]) {
      const cell = document.createElement("td");
      cell.className = "tree-checkbox";
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.dataset.prefKey = `${prefix}_${kind}_accounts`;
      checkbox.dataset.folderId = account.rootFolder.id;
      checkbox.setAttribute("aria-label", `${account.name} — ${getMessage(kind === "trash" ? "colTrash" : "colJunk")}`);
      cell.append(checkbox);
      row.append(cell);
    }

    tbody.append(row);
  }

  const collect = kind =>
    $$(`#panel-${prefix} [data-folder-id][data-pref-key="${prefix}_${kind}_accounts"]`);

  const save = async kind => {
    const ids = [...collect(kind)]
      .filter(box => box.checked)
      .map(box => box.dataset.folderId);
    await setConfig(`${prefix}_${kind}_accounts`, ids);
  };

  for (const kind of ["trash", "junk"]) {
    $(`#${prefix}-${kind}-select-all`).addEventListener("click", () => {
      for (const box of collect(kind)) {
        box.checked = true;
      }
      save(kind);
    });
    $(`#${prefix}-${kind}-clear`).addEventListener("click", () => {
      for (const box of collect(kind)) {
        box.checked = false;
      }
      save(kind);
    });
    for (const box of collect(kind)) {
      box.addEventListener("change", () => save(kind));
    }
  }

  // Restore stored selections (already resolved by getAllConfig).
  for (const kind of ["trash", "junk"]) {
    const storedIds = new Set(
      config[`${prefix}_${kind}_accounts`].map(folder => folder.id)
    );
    for (const box of collect(kind)) {
      box.checked = storedIds.has(box.dataset.folderId);
    }
  }
}

/* ---------------------------------------------------------------------- */
/* Compact folder lists                                                    */
/* ---------------------------------------------------------------------- */

const COMPACT_WHOLE_SUFFIX = () => getMessage("compactWhole");

/**
 * Human label for a stored folder: "Account" for roots,
 * "Account / Parent / Folder" for the rest.
 */
async function describeFolder(folder) {
  let accountName = folder.accountId;
  try {
    const account = await browser.accounts.get(folder.accountId);
    if (account) {
      accountName = account.name;
    }
  } catch {
    // Raw id fallback.
  }

  if (folder.isRoot) {
    return { label: `${accountName} ${COMPACT_WHOLE_SUFFIX()}`, isRoot: true };
  }

  const parts = [accountName];
  try {
    const parents = await browser.folders.getParentFolders(folder.id);
    for (const parent of parents) {
      if (!parent.isRoot && parent.id !== folder.id) {
        parts.push(parent.name);
      }
    }
  } catch {
    // Missing parents — degrade to the folder's own name.
  }
  parts.push(folder.name);
  return { label: parts.join(" / "), isRoot: false };
}

/**
 * Wire one prefix's compact list UI: picker + add button, multi-select
 * list, remove / add-all-accounts / remove-all buttons, and persistence.
 */
function bindCompactList(prefix, accounts, config) {
  const picker = $(`#${prefix}-folder-picker`);
  const addButton = $(`#${prefix}-compact-add`);
  const list = $(`#${prefix}-compact-list`);
  const removeButton = $(`#${prefix}-compact-remove`);
  const addAllButton = $(`#${prefix}-compact-add-all`);
  const removeAllButton = $(`#${prefix}-compact-remove-all`);
  const prefKey = `${prefix}_compact_folders`;

  const updateButtons = () => {
    removeButton.disabled = list.selectedOptions.length === 0;
    removeAllButton.disabled = list.options.length === 0;
  };

  const save = async () => {
    await setConfig(
      prefKey,
      [...list.options].map(option => option.value)
    );
    updateButtons();
  };

  const addOption = (folderId, label) => {
    const existing = [...list.options].find(item => item.value === folderId);
    if (existing) {
      return existing;
    }
    const option = document.createElement("option");
    option.value = folderId;
    option.textContent = label;
    list.append(option);
    return option;
  };

  picker.addEventListener("change", () => {
    addButton.disabled = !picker.selectedFolderId;
  });

  addButton.addEventListener("click", async () => {
    const folderId = picker.selectedFolderId;
    if (!folderId) {
      return;
    }
    try {
      const folder = await browser.folders.get(folderId);
      const { label } = await describeFolder(folder);
      addOption(folderId, label);
      await save();
    } catch (ex) {
      console.error(LOG_PREFIX, `Could not add folder ${folderId}:`, ex);
    }
    addButton.disabled = true;
  });

  addAllButton.addEventListener("click", async () => {
    for (const account of accounts) {
      addOption(account.rootFolder.id, `${account.name} ${COMPACT_WHOLE_SUFFIX()}`);
    }
    await save();
  });

  removeButton.addEventListener("click", async () => {
    for (const option of [...list.selectedOptions]) {
      option.remove();
    }
    await save();
  });

  removeAllButton.addEventListener("click", async () => {
    list.innerHTML = "";
    await save();
  });

  list.addEventListener("change", updateButtons);

  // Restore stored selections at once, so a save made while the labels are
  // still loading cannot drop entries; then refresh each label (accounts may
  // have been renamed since the setting was saved).
  for (const folder of config[prefKey]) {
    const option = addOption(folder.id, folder.name);
    describeFolder(folder)
      .then(({ label }) => (option.textContent = label))
      .catch(ex =>
        console.warn(LOG_PREFIX, `Could not label compact entry ${folder.id}:`, ex)
      );
  }
  updateButtons();
}

/* ---------------------------------------------------------------------- */
/* Run-now button                                                          */
/* ---------------------------------------------------------------------- */

function bindRunNow() {
  const button = $("#run-now");
  const idleLabel = button.textContent;
  const runningLabel = getMessage("btnRunNowRunning");

  const setRunning = running => {
    button.disabled = running;
    button.textContent = running ? runningLabel : idleLabel;
  };

  button.addEventListener("click", () => {
    browser.runtime.sendMessage({ type: "purge-multi" }).catch(ex =>
      console.error(LOG_PREFIX, "Could not trigger MultiSweep:", ex)
    );
  });

  // Poll the run lock; cheap message, and the button state self-corrects
  // even when a scheduled run started outside this page.
  const poll = async () => {
    try {
      const { running } = await browser.runtime.sendMessage({ type: "is-running" });
      setRunning(!!running);
    } catch {
      // Background unreachable (e.g. mid-reload) — leave the button alone.
    }
  };
  poll();
  setInterval(poll, 1500);
}

/* ---------------------------------------------------------------------- */
/* Statistics                                                              */
/* ---------------------------------------------------------------------- */

function renderStats({ last, totals }) {
  $("#stats-empty").hidden = !!last;
  $("#stats-last").hidden = !last;

  if (last) {
    $("#stat-finished").textContent = new Date(last.finishedAt).toLocaleString();
    $("#stat-duration").textContent = humanDuration(last.durationMs);
    $("#stat-accounts").textContent = String(last.accounts.length);
    $("#stat-junk").textContent = String(last.totals.junkDeleted);
    $("#stat-trash").textContent = String(last.totals.trashDeleted);
    $("#stat-bytes").textContent = humanBytes(last.totals.bytesReclaimed);
    $("#stat-errors").textContent = String(last.totals.errors);

    const tbody = $("#stats-accounts tbody");
    tbody.innerHTML = "";
    for (const row of last.accounts) {
      const tr = document.createElement("tr");
      for (const [value, title] of [
        [row.name, null],
        [String(row.junkDeleted), null],
        [String(row.trashDeleted), null],
        [String(row.compacted), null],
        [humanBytes(row.bytesReclaimed), null],
        [String(row.errors.length), row.errors.join("\n") || null],
      ]) {
        const td = document.createElement("td");
        td.textContent = value;
        if (title) {
          td.title = title;
        }
        tr.append(td);
      }
      tbody.append(tr);
    }
    $("#stats-accounts").hidden = last.accounts.length === 0;
  }

  $("#total-runs").textContent = String(totals.runs);
  $("#total-messages").textContent = String(totals.messagesDeleted);
  $("#total-bytes").textContent = humanBytes(totals.bytesReclaimed);
  $("#total-errors").textContent = String(totals.errors);
}

async function refreshStats() {
  renderStats(await getStats());
}

function bindStats() {
  $("#reset-stats").addEventListener("click", async () => {
    await resetStats();
    await refreshStats();
    console.info(LOG_PREFIX, getMessage("statsResetOk"));
  });

  // Live refresh while the page is open — a sweep triggered from the Multi
  // tab (or the scheduler) updates the numbers in place.
  browser.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && (changes.stats_last || changes.stats_totals)) {
      refreshStats().catch(ex =>
        console.error(LOG_PREFIX, "Stats refresh failed:", ex)
      );
    }
  });

  refreshStats().catch(ex =>
    console.error(LOG_PREFIX, "Initial stats load failed:", ex)
  );
}

/* ---------------------------------------------------------------------- */
/* Diagnostics                                                             */
/* ---------------------------------------------------------------------- */

const DIAG_PRIVACY_KEY = "mailsweep.diagPrivacy";

function bindDiagnostics() {
  const runButton = $("#diag-run");
  const copyButton = $("#diag-copy");
  const downloadButton = $("#diag-download");
  const status = $("#diag-status");
  const output = $("#diag-output");
  const privacy = $("#diag-privacy");

  const idleLabel = runButton.textContent;
  let reportText = "";
  let running = false;
  let rerun = false;
  let ranOnce = false;

  try {
    privacy.checked = localStorage.getItem(DIAG_PRIVACY_KEY) !== "0";
  } catch {
    privacy.checked = true;
  }

  const setRunning = active => {
    runButton.disabled = active;
    runButton.textContent = active ? getMessage("diagRunning") : idleLabel;
  };

  const run = async () => {
    if (running) {
      rerun = true; // e.g. the privacy box changed mid-run
      return;
    }
    running = true;
    setRunning(true);
    status.textContent = "";
    try {
      const response = await browser.runtime.sendMessage({
        type: "build-diag-report",
        includeEmails: !privacy.checked,
      });
      reportText = response?.report ?? "";
      output.textContent = reportText;
      output.hidden = !reportText;
      copyButton.disabled = !reportText;
      downloadButton.disabled = !reportText;
      if (reportText.includes("PROBE FAILED")) {
        status.textContent = getMessage("diagFailed");
      }
    } catch (ex) {
      console.error(LOG_PREFIX, "Diagnostics failed:", ex);
      status.textContent = `${getMessage("diagFailed")}: ${ex?.message ?? ex}`;
    } finally {
      running = false;
      setRunning(false);
      if (rerun) {
        rerun = false;
        run();
      }
    }
  };

  runButton.addEventListener("click", run);

  privacy.addEventListener("change", () => {
    try {
      localStorage.setItem(DIAG_PRIVACY_KEY, privacy.checked ? "1" : "0");
    } catch {
      // Remembering the checkbox is optional.
    }
    // The report already on screen now contradicts the checkbox — refresh it.
    run();
  });

  copyButton.addEventListener("click", async () => {
    if (!reportText) {
      return;
    }
    try {
      await navigator.clipboard.writeText(reportText);
      status.textContent = getMessage("diagCopied");
    } catch (ex) {
      console.error(LOG_PREFIX, "Clipboard copy failed:", ex);
      status.textContent = `${getMessage("diagFailed")}: ${ex?.message ?? ex}`;
    }
  });

  downloadButton.addEventListener("click", () => {
    if (!reportText) {
      return;
    }
    downloadFile("mailsweep-diagnostics.txt", reportText, "text/plain");
  });

  // Auto-run the first time the Diagnostics tab is opened (and once at page
  // load if the page was remembered on that tab) — no hunting for buttons.
  const maybeAutoRun = () => {
    if (ranOnce) {
      return;
    }
    ranOnce = true;
    run();
  };
  const tab = $("#tab-diag");
  if (tab.getAttribute("aria-selected") === "true") {
    maybeAutoRun();
  }
  new MutationObserver(() => {
    if (tab.getAttribute("aria-selected") === "true") {
      maybeAutoRun();
    }
  }).observe(tab, { attributes: true, attributeFilter: ["aria-selected"] });
}

/* ---------------------------------------------------------------------- */
/* Settings backup (export / import)                                       */
/* ---------------------------------------------------------------------- */

function bindSettingsBackup() {
  const status = $("#import-status");

  const setStatus = message => {
    status.textContent = message;
  };

  $("#export-settings").addEventListener("click", async () => {
    // Export the RAW stored values (folder ids included) — a settings file
    // must round-trip exactly, not the resolved view of them.
    const raw = await browser.storage.local.get(DEFAULTS);
    downloadFile(
      "mailsweep-settings.json",
      JSON.stringify(
        { app: "mailsweep", kind: "settings", version: 1, settings: raw },
        null,
        2
      ),
      "application/json"
    );
  });

  $("#import-settings").addEventListener("click", () => {
    $("#import-file").click();
  });

  $("#import-file").addEventListener("change", async event => {
    const file = event.target.files?.[0];
    if (!file) {
      return;
    }
    try {
      const parsed = JSON.parse(await file.text());
      if (parsed?.app !== "mailsweep" || parsed?.kind !== "settings") {
        setStatus(getMessage("importErr"));
        return;
      }
      // Only known keys, coerced through setConfig's validation. One bad
      // entry (hand-edited file, newer format) must not abort the whole
      // import mid-way — apply what is valid, count and REPORT the rest.
      let applied = 0;
      const skipped = [];
      for (const [name, value] of Object.entries(parsed.settings ?? {})) {
        if (!(name in DEFAULTS)) {
          continue;
        }
        try {
          await setConfig(name, value);
          applied++;
        } catch (ex) {
          skipped.push(name);
          console.warn(LOG_PREFIX, `Import skipped "${name}":`, ex);
        }
      }
      if (applied === 0 && skipped.length > 0) {
        setStatus(getMessage("importErr"));
        return;
      }
      setStatus(
        skipped.length
          ? getMessage("importPartial", [String(skipped.length)])
          : getMessage("importOk")
      );
      // Reload so every bound control re-renders from imported state.
      setTimeout(() => location.reload(), 600);
    } catch (ex) {
      console.error(LOG_PREFIX, "Import failed:", ex);
      setStatus(getMessage("importErr"));
    } finally {
      event.target.value = "";
    }
  });
}

/* ---------------------------------------------------------------------- */
/* Init                                                                    */
/* ---------------------------------------------------------------------- */

async function init() {
  localizePage();
  registerMailFolderPicker();
  initTabs();

  try {
    $("#version").textContent = browser.runtime.getManifest().version;
  } catch {
    $("#version").textContent = "";
  }

  const accounts = await browser.accounts.list(false);
  // One resolved read for the whole page: folder lists arrive as real
  // folder objects (ids that cannot be resolved are skipped).
  const config = await getAllConfig();

  for (const prefix of PREFIXES) {
    await buildAccountTree(prefix, accounts, config);
    bindCompactList(prefix, accounts, config);
  }

  for (const element of $$("[data-preference]")) {
    bindPreference(element, config);
  }
  bindPreferenceSync();

  bindRunNow();
  bindStats();
  bindSettingsBackup();
  bindDiagnostics();

  console.info(LOG_PREFIX, "Options page ready.");
}

window.addEventListener("load", () => {
  init().catch(ex => console.error(LOG_PREFIX, "Options init failed:", ex));
});
