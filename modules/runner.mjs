/**
 * MailSweep — sweep runner (background)
 * ---------------------------------------------
 * The engine that turns configuration into actual sweeping.
 *
 * Execution model:
 *   1. Build one job per involved account (deduped): { doJunk, doTrash,
 *      compactFolders[] }.
 *   2. Run the per-account jobs IN PARALLEL across accounts — emptying
 *      account A's Trash never depends on account B's, and accounts on
 *      different servers genuinely benefit from overlapping I/O.
 *   3. Inside one account, the steps stay strictly sequential
 *      (junk → trash → compaction): emptying Trash while its Junk folder is
 *      mid-purge would have the folder DB moving under two operations.
 *
 * Everything is wrapped in a run lock: a second click on the toolbar while a
 * scheduled sweep is mid-flight can never start a second, interleaved purge
 * of the same folders (the original had no guard — two overlapping
 * compactAll() calls on the same folder DB are a data-corruption gamble).
 */

import { accountNameOf, getAllConfig } from "./config.mjs";
import { recordRun, humanBytes, humanDuration } from "./stats.mjs";
import { getMessage } from "./i18n.mjs";
import { LOG_PREFIX } from "./shared.mjs";

/* ---------------------------------------------------------------------- */
/* Run lock                                                                */
/* ---------------------------------------------------------------------- */

let runInProgress = false;

/**
 * True while a sweep is executing (queried by the scheduler tick to skip a
 * minute, and by the options page to disable the "Sweep now" button).
 *
 * @returns {boolean}
 */
export function isRunning() {
  return runInProgress;
}

/**
 * Run `task` under the exclusive run lock. When a run is already active the
 * new request is dropped with a warning (never queued — a stale queued
 * sweep firing hours later would surprise the user). A dropped manual
 * request also notifies the user, so the click does not look ignored.
 *
 * @param {() => Promise<object|null>} task
 * @param {string} source - human label for logs ("toolbar", "menu", "timer"…)
 * @returns {Promise<object|null>} the task's summary, or null when skipped
 */
async function withRunLock(task, source) {
  if (runInProgress) {
    console.warn(
      LOG_PREFIX,
      `A sweep is already running — dropping "${source}" request instead of interleaving it.`
    );
    if (source !== "timer") {
      notify("busy", getMessage("extensionName"), getMessage("notifyBusy"));
    }
    return null;
  }

  runInProgress = true;
  updateBadge("running");
  const startedAt = Date.now();
  let summary = null;
  let crashed = false;
  try {
    summary = await task();
    return summary;
  } catch (ex) {
    // Per-step failures are caught inside; this is anything else (settings
    // unreadable, confirmation dialog gone…). It must not look like a dead
    // button.
    console.error(LOG_PREFIX, `Unexpected failure in "${source}" sweep:`, ex);
    crashed = true;
    await notifyCrash(ex);
    return null;
  } finally {
    runInProgress = false;
    // The error badge must win over the plain clear: check the kept summary
    // here, where nothing can overwrite it afterwards.
    if (crashed || summary?.totals?.errors > 0) {
      markBadgeError();
    } else {
      updateBadge("done");
    }
    console.info(
      LOG_PREFIX,
      `"${source}" sweep finished in ${Date.now() - startedAt} ms.`
    );
  }
}

/** Report a run that died, unless error notifications are switched off. */
async function notifyCrash(ex) {
  let wanted = true;
  try {
    wanted = (await getAllConfig()).notify_errors;
  } catch {
    // The settings may be what failed: better to say something.
  }
  if (wanted) {
    notify(
      "errors",
      getMessage("notifyErrorTitle"),
      getMessage("notifyErrorBody", [ex?.message ?? String(ex)])
    );
  }
}

const BADGE_COLOR = "#2563EB";
/** Pending "!" clean-up; it must not wipe the next run's badge. */
let badgeTimer;

/**
 * Run a cosmetic browser call. It may throw or reject; either way it is only
 * logged and never breaks the sweep.
 */
function bestEffort(what, call) {
  const failed = ex => console.warn(LOG_PREFIX, `${what} failed:`, ex);
  try {
    Promise.resolve(call()).catch(failed);
  } catch (ex) {
    failed(ex);
  }
}

function setBadge(text, color) {
  bestEffort("Badge update", () => browser.browserAction?.setBadgeText?.({ text }));
  if (color) {
    bestEffort("Badge color", () =>
      browser.browserAction?.setBadgeBackgroundColor?.({ color })
    );
  }
}

/** Toolbar badge as a run indicator: "…" while sweeping, then cleared. */
function updateBadge(state) {
  if (state === "running") {
    clearTimeout(badgeTimer);
    setBadge("…", BADGE_COLOR);
  } else {
    setBadge("");
  }
}

/** Flash "!" on the toolbar badge after a run that hit errors. */
function markBadgeError() {
  setBadge("!", "#D70022");
  badgeTimer = setTimeout(() => setBadge(""), 5000);
}

/* ---------------------------------------------------------------------- */
/* i18n helpers                                                            */
/* ---------------------------------------------------------------------- */

function getYesOrNo(value) {
  return getMessage(value ? "yes" : "no");
}

/**
 * Pretty-print a folder list for the confirmation dialog: one " - name"
 * line per entry, account-qualified for non-root folders. Silent about
 * entries whose account vanished — the sweep itself reports missing
 * folders properly.
 *
 * @param {object[]} folders
 * @param {boolean} isForCompacting - annotate account roots with "(whole account)"
 * @returns {Promise<string>} "\n - a\n - b" or "" when the list is empty
 */
async function prettyPrintFolderList(folders, isForCompacting = false) {
  if (!folders?.length) {
    return "";
  }
  const lines = [];
  for (const folder of folders) {
    const accountName = await accountNameOf(folder.accountId);
    if (folder.isRoot) {
      lines.push(
        isForCompacting
          ? ` - ${accountName} ${getMessage("compactWhole")}`
          : ` - ${accountName}`
      );
    } else {
      lines.push(` - ${folder.name} @ ${accountName}`);
    }
  }
  return `\n${lines.join("\n")}`;
}

/* ---------------------------------------------------------------------- */
/* Job building                                                            */
/* ---------------------------------------------------------------------- */

/**
 * Collapse the three target lists into one deduped job per account.
 * Junk/Trash lists hold account roots (their experiment side always works
 * on the account root anyway), the compact list may hold any folder —
 * compaction jobs for the same folder twice are deduped per account.
 *
 * @param {object[]} junkFolders
 * @param {object[]} trashFolders
 * @param {object[]} compactFolders
 * @returns {Promise<object[]>} [{ accountId, accountName, rootFolder, doJunk, doTrash, compactFolders }]
 */
async function buildJobs(junkFolders, trashFolders, compactFolders) {
  const jobsByAccount = new Map();

  const jobFor = async folder => {
    const accountId = folder.accountId;
    if (!jobsByAccount.has(accountId)) {
      let accountName = accountId;
      let rootFolder = folder;
      try {
        const account = await browser.accounts.get(accountId, false);
        if (account) {
          accountName = account.name;
          rootFolder = account.rootFolder;
        }
      } catch {
        // Unknown account — keep the folder as root stand-in; the experiment
        // resolves the real root through folderManager anyway.
      }
      jobsByAccount.set(accountId, {
        accountId,
        accountName,
        rootFolder,
        doJunk: false,
        doTrash: false,
        compactFolders: [],
        compactSeen: new Set(),
      });
    }
    return jobsByAccount.get(accountId);
  };

  for (const folder of junkFolders ?? []) {
    (await jobFor(folder)).doJunk = true;
  }
  for (const folder of trashFolders ?? []) {
    (await jobFor(folder)).doTrash = true;
  }
  for (const folder of compactFolders ?? []) {
    const job = await jobFor(folder);
    if (!job.compactSeen.has(folder.id)) {
      job.compactSeen.add(folder.id);
      job.compactFolders.push(folder);
    }
  }

  const jobs = [...jobsByAccount.values()];
  // Compacting a whole account already covers each of its folders.
  for (const job of jobs) {
    const wholeAccount = job.compactFolders.find(folder => folder.isRoot);
    if (wholeAccount) {
      job.compactFolders = [wholeAccount];
    }
  }
  return jobs;
}

/* ---------------------------------------------------------------------- */
/* Execution                                                               */
/* ---------------------------------------------------------------------- */

/**
 * Execute one account's job sequentially (junk → trash → compaction) and
 * collect its result. Per-step failures are recorded, never thrown — a
 * broken account must not stall the other accounts running in parallel.
 *
 * @param {object} job - from buildJobs()
 * @returns {Promise<object>} per-account result row
 */
async function runAccountJob(job) {
  const result = {
    name: job.accountName,
    junkDeleted: 0,
    trashDeleted: 0,
    bytesReclaimed: 0,
    compacted: 0,
    queued: 0,
    skipped: 0,
    errors: [],
  };

  if (job.doJunk) {
    try {
      const r = await browser.MailSweep.emptyJunk(job.rootFolder);
      result.junkDeleted = r.deleted || 0;
      result.skipped = r.skipped || 0;
      if (!r.ok && r.error) {
        result.errors.push(`Junk: ${r.error}`);
      }
    } catch (ex) {
      console.error(LOG_PREFIX, `emptyJunk failed for "${job.accountName}":`, ex);
      result.errors.push(`Junk: ${ex?.message ?? String(ex)}`);
    }
  }

  if (job.doTrash) {
    try {
      const r = await browser.MailSweep.emptyTrash(job.rootFolder);
      result.trashDeleted = r.deleted || 0;
      result.queued = r.queued || 0;
      if (!r.ok && r.error) {
        result.errors.push(`Trash: ${r.error}`);
      }
    } catch (ex) {
      console.error(LOG_PREFIX, `emptyTrash failed for "${job.accountName}":`, ex);
      result.errors.push(`Trash: ${ex?.message ?? String(ex)}`);
    }
  }

  for (const folder of job.compactFolders) {
    try {
      const r = await browser.MailSweep.compact(folder);
      if (r.ok) {
        result.bytesReclaimed += r.bytes || 0;
        result.compacted += 1;
      } else if (r.error) {
        const label = folder.isRoot ? job.accountName : folder.name;
        result.errors.push(`Compact "${label}": ${r.error}`);
      }
    } catch (ex) {
      console.error(LOG_PREFIX, `compact failed for "${job.accountName}":`, ex);
      result.errors.push(`Compact: ${ex?.message ?? String(ex)}`);
    }
  }

  return result;
}

/**
 * Execute a batch of account jobs (in parallel across accounts), record the
 * summary and fire notifications. This is the single exit path of every
 * sweep flavour — single, multi and timer all funnel through here.
 *
 * @param {object[]} jobs
 * @param {object} cfg - getAllConfig() result (notification flags)
 * @param {string} source - label for the log trail
 * @returns {Promise<object|null>} run summary, or null when nothing to do
 */
async function executeJobs(jobs, cfg, source) {
  if (!jobs.length) {
    console.info(LOG_PREFIX, `"${source}": nothing configured to sweep.`);
    return null;
  }

  console.info(
    LOG_PREFIX,
    `"${source}": sweeping ${jobs.length} account(s) —`,
    jobs.map(j => j.accountName).join(", ")
  );

  const startedAt = Date.now();
  const accounts = await Promise.all(jobs.map(job => runAccountJob(job)));
  const finishedAt = Date.now();

  // One line per account — successes too, so a clean sweep is distinguishable
  // in the diagnostics log ring from a never-attempted one. Step failures
  // that came back as {ok:false, error} instead of a thrown exception are
  // logged HERE: nothing else ever prints them.
  for (const row of accounts) {
    console.info(
      LOG_PREFIX,
      `"${source}": ${row.name} — junk ${row.junkDeleted}, trash ${row.trashDeleted}, ` +
        `${humanBytes(row.bytesReclaimed)} reclaimed, ${row.compacted} folder(s) compacted, ` +
        `${row.errors.length} error(s).`
    );
    for (const err of row.errors) {
      console.error(LOG_PREFIX, `"${source}": ${row.name}: ${err}`);
    }
  }

  const totals = accounts.reduce(
    (acc, row) => ({
      junkDeleted: acc.junkDeleted + row.junkDeleted,
      trashDeleted: acc.trashDeleted + row.trashDeleted,
      bytesReclaimed: acc.bytesReclaimed + row.bytesReclaimed,
      compacted: acc.compacted + row.compacted,
      queued: acc.queued + row.queued,
      skipped: acc.skipped + row.skipped,
      errors: acc.errors + row.errors.length,
    }),
    {
      junkDeleted: 0,
      trashDeleted: 0,
      bytesReclaimed: 0,
      compacted: 0,
      queued: 0,
      skipped: 0,
      errors: 0,
    }
  );

  const summary = {
    startedAt,
    finishedAt,
    durationMs: finishedAt - startedAt,
    source,
    accounts,
    totals,
  };

  try {
    await recordRun(summary);
  } catch (ex) {
    // Stats are a nice-to-have — never fail the sweep over them.
    console.error(LOG_PREFIX, "Could not record run stats:", ex);
  }

  // Summary notification: ALWAYS after a sweep that actually executed — even
  // when 0 messages were deleted and 0 KB were reclaimed. Completion
  // feedback is the point: a silent run is indistinguishable from a broken
  // run, and "0 deleted, 0 KB" IS information. Silence is reserved for the
  // "nothing configured" early exit above (that run never started).
  if (cfg.notify_summary) {
    notifySummary(summary);
  }
  if (cfg.notify_errors && totals.errors > 0) {
    notifyErrors(accounts);
  }

  return summary;
}

/**
 * Show a notification; its failure never affects a sweep. The id is fixed per
 * purpose, so a newer one replaces the older instead of piling up.
 */
export function notify(purpose, title, message) {
  bestEffort("Notification", () =>
    browser.notifications.create(`mailsweep-${purpose}`, {
      type: "basic",
      title,
      message,
    })
  );
}

/**
 * Post the "sweep finished" summary notification.
 *
 * @param {object} summary
 */
function notifySummary(summary) {
  const lines = [
    getMessage("notifySummaryBody", [
      String(summary.accounts.length),
      String(summary.totals.junkDeleted),
      String(summary.totals.trashDeleted),
      // Same formatters as the Statistics tab.
      humanBytes(summary.totals.bytesReclaimed),
      // Sweep duration.
      humanDuration(summary.durationMs),
    ]),
  ];
  if (summary.totals.queued) {
    lines.push(getMessage("notifyQueued", [String(summary.totals.queued)]));
  }
  if (summary.totals.skipped) {
    lines.push(getMessage("notifySkipped", [String(summary.totals.skipped)]));
  }
  notify("summary", getMessage("notifySummaryTitle"), lines.join("\n"));
}

/**
 * Post the "something failed" notification listing the first few errors.
 *
 * @param {object[]} accounts - per-account rows with error strings
 */
function notifyErrors(accounts) {
  const firstErrors = [];
  for (const row of accounts) {
    for (const err of row.errors) {
      firstErrors.push(`${row.name}: ${err}`);
    }
  }
  // Notifications truncate long bodies: three lines, then how many more.
  const shown = firstErrors.slice(0, 3);
  if (firstErrors.length > shown.length) {
    shown.push(`+${firstErrors.length - shown.length}…`);
  }
  notify(
    "errors",
    getMessage("notifyErrorTitle"),
    getMessage("notifyErrorBody", [shown.join("\n")])
  );
}

/* ---------------------------------------------------------------------- */
/* Public sweep entry points                                               */
/* ---------------------------------------------------------------------- */

/**
 * Quick Sweep: sweep the account behind `folder` (must be an account root —
 * the folder-pane menu entry only shows for roots). Applies the user's
 * Quick Sweep action checkboxes and optional confirmation.
 *
 * @param {object} folder - a root MailFolder
 * @returns {Promise<object|null>} run summary, or null when cancelled/skipped
 */
export async function purgeAccount(folder) {
  if (!folder?.isRoot) {
    console.warn(LOG_PREFIX, "Quick Sweep needs an account root folder:", folder);
    return null;
  }

  return withRunLock(async () => {
    const cfg = await getAllConfig();

    const accountName = await accountNameOf(folder.accountId);

    if (cfg.confirm_single_action) {
      const accepted = await browser.MailSweep.confirm(
        getMessage("confirmSingleTitle"),
        getMessage("confirmSingleBody", [
          accountName,
          getYesOrNo(cfg.empty_trash),
          getYesOrNo(cfg.empty_junk),
          getYesOrNo(cfg.compact_folders),
        ])
      );
      if (!accepted) {
        console.info(LOG_PREFIX, "Quick Sweep cancelled by the user.");
        return null;
      }
    }

    const jobs = [
      {
        accountId: folder.accountId,
        accountName,
        rootFolder: folder,
        doJunk: cfg.empty_junk,
        doTrash: cfg.empty_trash,
        compactFolders: cfg.compact_folders ? [folder] : [],
        compactSeen: new Set([folder.id]),
      },
    ];

    return executeJobs(jobs, cfg, "quick");
  }, "quick");
}

/**
 * MultiSweep: sweep everything configured on the MultiSweep tab (toolbar
 * button, Tools menu, keyboard shortcut, options "Sweep now" button).
 *
 * @returns {Promise<object|null>} run summary, or null when cancelled/skipped
 */
export async function purgeMulti() {
  return withRunLock(async () => {
    const cfg = await getAllConfig();
    const jobs = await buildJobs(
      cfg.multi_junk_accounts,
      cfg.multi_trash_accounts,
      cfg.multi_compact_folders
    );
    if (!jobs.length) {
      // A click that does nothing looks broken: show where to configure it.
      console.info(LOG_PREFIX, '"multi": nothing configured — opening settings.');
      // The settings may already be open, so opening them alone shows nothing.
      notify("nothing", getMessage("extensionName"), getMessage("notifyNothing"));
      await browser.runtime.openOptionsPage();
      return null;
    }

    if (cfg.confirm_multi_action) {
      const trashList = await prettyPrintFolderList(cfg.multi_trash_accounts);
      const junkList = await prettyPrintFolderList(cfg.multi_junk_accounts);
      const compactList = await prettyPrintFolderList(
        cfg.multi_compact_folders,
        true
      );
      const accepted = await browser.MailSweep.confirm(
        getMessage("confirmMultiTitle"),
        getMessage("confirmMultiBody", [trashList, junkList, compactList])
      );
      if (!accepted) {
        console.info(LOG_PREFIX, "MultiSweep cancelled by the user.");
        return null;
      }
    }

    return executeJobs(jobs, cfg, "multi");
  }, "multi");
}

/**
 * Scheduler run: sweep everything configured on the Scheduler tab. No
 * confirmation — an unattended nightly purge must not block on a dialog.
 *
 * @returns {Promise<object|null>} run summary, or null when skipped
 */
export async function purgeTimer() {
  return withRunLock(async () => {
    const cfg = await getAllConfig();
    const jobs = await buildJobs(
      cfg.timer_junk_accounts,
      cfg.timer_trash_accounts,
      cfg.timer_compact_folders
    );
    return executeJobs(jobs, cfg, "timer");
  }, "timer");
}
