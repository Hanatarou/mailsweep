/**
 * MailSweep — scheduler (background)
 * ---------------------------------------------
 * Two independent automatic triggers, checked once a minute by a browser
 * alarm (the same cadence the original used — but with the bugs fixed):
 *
 *   Interval timer: first run N minutes after Thunderbird starts, then
 *     every M minutes. 0 = off, both combinable.
 *   Daily timer: runs once a day at HH:MM local time — with CATCH-UP. The
 *     original compared the wall clock string minute-by-minute, so a
 *     laptop asleep (or Thunderbird busy compacting) at 09:00 silently
 *     skipped the whole day. Here "today at HH:MM" is compared against a
 *     stored last-run day: if the target minute passed while we couldn't
 *     run, the sweep happens at the first tick that can.
 *
 * State keys in storage.local:
 *   startup          - Date.now() captured at background load (reset per session)
 *   lastTimerRun     - Date.now() of the last interval-triggered run (0 = none this session)
 *   lastAbsoluteDay  - "YYYY-MM-DD" (local) of the last daily-triggered run (persists across restarts)
 */

import { getAllConfig } from "./config.mjs";
import { isRunning, purgeTimer } from "./runner.mjs";

const LOG_PREFIX = "MAILSWEEP:";

const ALARM_NAME = "mailsweep-tick";

const TIMER_STATE_DEFAULTS = {
  startup: 0,
  lastTimerRun: 0,
  lastAbsoluteDay: "",
  dailyArmedAt: 0,
};

let warnedInvalidAbsoluteTime = false;
let warnedMeaninglessInterval = false;

/**
 * Create the minute alarm and reset per-session state. Re-registering the
 * alarm on every background load is safe (alarms.create replaces by name)
 * and keeps the listener attached exactly once.
 */
export async function startTimer() {
  await browser.alarms.create(ALARM_NAME, { periodInMinutes: 1 });
  browser.alarms.onAlarm.addListener(onAlarm);

  browser.storage.onChanged.addListener((changes, area) => {
    if (area === "local") {
      armEditedTimers(changes).catch(ex =>
        console.error(LOG_PREFIX, "Could not arm the timers:", ex)
      );
    }
  });

  // A fresh session starts the interval schedule from scratch. This matches
  // the original's semantics: the "startup delay" is relative to THIS
  // Thunderbird session, not to all of history.
  await browser.storage.local.set({
    startup: Date.now(),
    lastTimerRun: 0,
  });

  console.info(LOG_PREFIX, "Scheduler armed (tick every 60 s).");
}

/**
 * Enabling a timer must not start a sweep for something already overdue: a
 * daily time that has passed waits for tomorrow, and an overdue interval
 * counts from now.
 *
 * @param {object} changes - storage.onChanged payload
 */
async function armEditedTimers(changes) {
  const changed = key =>
    !!changes[key] && changes[key].oldValue !== changes[key].newValue;

  if (changed("timer_absolute_enabled") || changed("timer_absolute")) {
    await browser.storage.local.set({ dailyArmedAt: Date.now() });
  }
  if (changed("timer_interval_enabled") && changes.timer_interval_enabled.newValue) {
    const { startup, timer_interval_startup } = await browser.storage.local.get({
      startup: 0,
      timer_interval_startup: 0,
    });
    const delayMs = Math.max(0, Number(timer_interval_startup) || 0) * 60_000;
    if (Date.now() - startup >= delayMs) {
      await browser.storage.local.set({ lastTimerRun: Date.now() });
    }
  }
}

/**
 * One alarm tick. Cheap early-outs first: with no timer enabled, or a run in
 * progress, nothing else is read and no folder is resolved.
 */
async function onAlarm(alarm) {
  if (alarm.name !== ALARM_NAME) {
    return;
  }
  try {
    const enabled = await browser.storage.local.get({
      timer_interval_enabled: false,
      timer_absolute_enabled: false,
    });
    if (!enabled.timer_interval_enabled && !enabled.timer_absolute_enabled) {
      return;
    }
    if (isRunning()) {
      // A manual sweep is mid-flight — skip this tick; the next minute
      // re-evaluates from the same trigger conditions.
      console.info(LOG_PREFIX, "Tick skipped: a sweep is already running.");
      return;
    }

    const cfg = await getAllConfig();
    const now = new Date();
    if (cfg.timer_absolute_enabled) {
      const ran = await maybeRunDailyTimer(cfg, now);
      if (ran) {
        // Same sweep: the interval counts from here instead of repeating it
        // on the next tick.
        await browser.storage.local.set({ lastTimerRun: now.getTime() });
        return;
      }
    }
    if (cfg.timer_interval_enabled) {
      await maybeRunIntervalTimer(cfg, now);
    }
  } catch (ex) {
    console.error(LOG_PREFIX, "Scheduler tick failed:", ex);
  }
}

/**
 * Daily trigger. Runs when the configured minute has passed today AND the
 * stored last-run day is not today. Marks the day BEFORE running so a
 * failing run is not retried every following minute for the rest of the day.
 *
 * @param {object} cfg
 * @param {Date} now
 * @returns {Promise<boolean>} true when a run was triggered
 */
async function maybeRunDailyTimer(cfg, now) {
  const target = parseAbsoluteTime(cfg.timer_absolute);
  if (!target) {
    if (!warnedInvalidAbsoluteTime) {
      warnedInvalidAbsoluteTime = true;
      console.error(
        LOG_PREFIX,
        `Invalid daily timer time "${cfg.timer_absolute}" — use HH:MM, 24h. Daily timer disabled until fixed.`
      );
    }
    return false;
  }
  warnedInvalidAbsoluteTime = false;

  const targetDate = new Date(now);
  targetDate.setHours(target.hours, target.minutes, 0, 0);

  const todayKey = localDateKey(now);
  const { lastAbsoluteDay, dailyArmedAt } = await browser.storage.local.get(
    TIMER_STATE_DEFAULTS
  );

  if (
    now.getTime() >= targetDate.getTime() &&
    targetDate.getTime() >= dailyArmedAt &&
    lastAbsoluteDay !== todayKey
  ) {
    // Mark first, run second: even a failing run counts as "done for today",
    // otherwise a broken account would retry-fail every minute until midnight.
    await browser.storage.local.set({ lastAbsoluteDay: todayKey });
    console.info(
      LOG_PREFIX,
      `Daily timer due (${cfg.timer_absolute}, last run ${lastAbsoluteDay || "never"}) — sweeping.`
    );
    await purgeTimer();
    return true;
  }
  return false;
}

/**
 * Interval trigger. First run of the session honours the startup delay
 * (when set); afterwards the loop interval governs. With no startup delay
 * and a loop set, the first run happens on the first tick after startup —
 * same effective behaviour as the original, without its division-by-zero
 * path.
 *
 * @param {object} cfg
 * @param {Date} now
 * @returns {Promise<boolean>} true when a run was triggered
 */
async function maybeRunIntervalTimer(cfg, now) {
  const startupDelayMs = Math.max(0, cfg.timer_interval_startup) * 60_000;
  const loopMs = Math.max(0, cfg.timer_interval_loop) * 60_000;

  if (startupDelayMs === 0 && loopMs === 0) {
    if (!warnedMeaninglessInterval) {
      warnedMeaninglessInterval = true;
      console.warn(
        LOG_PREFIX,
        "Interval timer enabled but both delays are 0 — nothing to schedule."
      );
    }
    return false;
  }
  warnedMeaninglessInterval = false;

  const nowMs = now.getTime();
  const stored = await browser.storage.local.get(TIMER_STATE_DEFAULTS);
  const { startup, lastTimerRun } = stored;

  // Guard against a missing startup stamp (storage cleared mid-session):
  // treat "now" as the session start instead of crashing comparisons.
  const sessionStart = startup > 0 ? startup : nowMs;

  let due = false;
  if (lastTimerRun === 0) {
    // First run of this session.
    if (startupDelayMs > 0) {
      due = nowMs - sessionStart >= startupDelayMs;
    } else if (loopMs > 0) {
      due = true;
    }
  } else if (loopMs > 0) {
    due = nowMs - lastTimerRun >= loopMs;
  }

  if (!due) {
    return false;
  }

  await browser.storage.local.set({ lastTimerRun: nowMs });
  console.info(
    LOG_PREFIX,
    `Interval timer due (last run ${lastTimerRun ? new Date(lastTimerRun).toISOString() : "never this session"}) — sweeping.`
  );
  await purgeTimer();
  return true;
}

/**
 * Parse "HH:MM" (24h) with strict validation.
 *
 * @param {string} value
 * @returns {{ hours: number, minutes: number } | null}
 */
function parseAbsoluteTime(value) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(value ?? "").trim());
  if (!match) {
    return null;
  }
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) {
    return null;
  }
  return { hours, minutes };
}

/**
 * "YYYY-MM-DD" in LOCAL time — the daily timer's "day" is the user's day,
 * never UTC's.
 *
 * @param {Date} date
 * @returns {string}
 */
function localDateKey(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}
