/**
 * MailSweep — statistics (background)
 * ---------------------------------------------
 * Persists the last sweep summary and all-time totals. Both are plain
 * storage.local documents; the Statistics tab of the options page only
 * reads and renders them.
 *
 * Why keep per-run stats at all? The original showed a bare console log and
 * users had no idea whether the scheduler had actually run overnight. A
 * "last sweep: finished 03:00, 57 junk + 210 trash deleted, 12.4 MB
 * reclaimed" line answers that in two seconds.
 */

const LOG_PREFIX = "MAILSWEEP:";

const STATS_LAST_KEY = "stats_last";
const STATS_TOTALS_KEY = "stats_totals";

/** Shape of the all-time totals document. */
function emptyTotals() {
  return {
    runs: 0,
    junkDeleted: 0,
    trashDeleted: 0,
    messagesDeleted: 0,
    bytesReclaimed: 0,
    errors: 0,
  };
}

/**
 * Format a byte count as a human string. Language-neutral digits with SI
 * units; every locale understands "12.4 MB".
 *
 * @param {number} bytes
 * @returns {string}
 */
export function humanBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return "0 KB";
  }
  // units[0] is the byte's own unit — dividing from BYTES keeps value and
  // unit in lockstep.
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index++;
  }
  const unit = units[index];
  if (index === 0) {
    return `${Math.round(value)} ${unit}`;
  }
  return value < 10 ? `${value.toFixed(1)} ${unit}` : `${Math.round(value)} ${unit}`;
}

/**
 * Format a duration in ms as "45 s" / "2 min 10 s".
 *
 * @param {number} ms
 * @returns {string}
 */
export function humanDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) {
    return "0 s";
  }
  const totalSeconds = Math.round(ms / 1000);
  if (totalSeconds < 60) {
    return `${totalSeconds} s`;
  }
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return seconds ? `${minutes} min ${seconds} s` : `${minutes} min`;
}

/**
 * Record a finished sweep: store the per-run summary and increment the
 * all-time totals. The totals write uses read-modify-write; sweeps are
 * serialised by the runner's run lock, so no cross-run race exists.
 *
 * @param {object} summary - produced by runner.executeJobs()
 */
export async function recordRun(summary) {
  const totalsStored = await browser.storage.local.get({
    [STATS_TOTALS_KEY]: emptyTotals(),
  });
  const totals = totalsStored[STATS_TOTALS_KEY];

  totals.runs += 1;
  totals.junkDeleted += summary.totals.junkDeleted;
  totals.trashDeleted += summary.totals.trashDeleted;
  totals.messagesDeleted += summary.totals.junkDeleted + summary.totals.trashDeleted;
  totals.bytesReclaimed += summary.totals.bytesReclaimed;
  totals.errors += summary.totals.errors;

  await browser.storage.local.set({
    [STATS_LAST_KEY]: summary,
    [STATS_TOTALS_KEY]: totals,
  });
  console.info(
    LOG_PREFIX,
    `Stats updated: run #${totals.runs} recorded.`,
  );
}

/**
 * Read both stats documents (with safe fallbacks for first use).
 *
 * @returns {Promise<{last: object|null, totals: object}>}
 */
export async function getStats() {
  const stored = await browser.storage.local.get({
    [STATS_LAST_KEY]: null,
    [STATS_TOTALS_KEY]: emptyTotals(),
  });
  return { last: stored[STATS_LAST_KEY], totals: stored[STATS_TOTALS_KEY] };
}

/** Wipe both stats documents (Statistics tab "reset" button). */
export async function resetStats() {
  await browser.storage.local.set({
    [STATS_LAST_KEY]: null,
    [STATS_TOTALS_KEY]: emptyTotals(),
  });
  console.info(LOG_PREFIX, "Statistics reset.");
}
