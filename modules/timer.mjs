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

import { getTimerConfig, parseAbsoluteTime } from "./config.mjs";
import { isRunning, purgeTimer } from "./runner.mjs";
import { LOG_PREFIX } from "./shared.mjs";

const ALARM_NAME = "mailsweep-tick";

const TIMER_STATE_DEFAULTS = {
  startup: 0,
  lastTimerRun: 0,
  lastAbsoluteDay: "",
  dailyArmedAt: 0,
};

/** Consumed triggers that storage refused to keep, honoured for this session. */
const unsaved = {};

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
  const now = Date.now();
  const state = { startup: now, lastTimerRun: 0 };

  // Timers imported by the migration were switched on before the listener
  // above existed: arm them here, so installing never sweeps on the spot.
  const { arm_timers_on_start } = await browser.storage.local.get({
    arm_timers_on_start: false,
  });
  if (arm_timers_on_start) {
    state.dailyArmedAt = now;
    const { timer_interval_startup } = await getTimerConfig();
    if (!timer_interval_startup) {
      state.lastTimerRun = now;
    }
    state.arm_timers_on_start = false;
  }
  await browser.storage.local.set(state);

  console.info(LOG_PREFIX, "Scheduler ready (checks every 60 s; runs only if a timer is enabled).");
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
  const switchedOn =
    changed("timer_interval_enabled") && changes.timer_interval_enabled.newValue;
  const retimed =
    changed("timer_interval_startup") || changed("timer_interval_loop");
  if (switchedOn || retimed) {
    const { startup, lastTimerRun } = await browser.storage.local.get({
      startup: 0,
      lastTimerRun: 0,
    });
    // An edit before the first run of the session must not make it overdue;
    // after that run the loop interval already counts from it.
    const delayMs = (await getTimerConfig()).timer_interval_startup * 60_000;
    if ((switchedOn || !lastTimerRun) && Date.now() - startup >= delayMs) {
      await browser.storage.local.set({ lastTimerRun: Date.now() });
    }
  }
}

/**
 * One alarm tick. Cheap early-outs first: only the timer switches and times
 * are read here; folders are resolved by purgeTimer() when something is due.
 */
async function onAlarm(alarm) {
  if (alarm.name !== ALARM_NAME) {
    return;
  }
  try {
    const cfg = await getTimerConfig();
    if (!cfg.timer_interval_enabled && !cfg.timer_absolute_enabled) {
      return;
    }
    if (isRunning()) {
      // A manual sweep is mid-flight — skip this tick; the next minute
      // re-evaluates from the same trigger conditions.
      console.info(LOG_PREFIX, "Tick skipped: a sweep is already running.");
      return;
    }

    const now = new Date();
    if (cfg.timer_absolute_enabled) {
      const ran = await maybeRunDailyTimer(cfg, now);
      if (ran) {
        // Same sweep: the interval counts from here instead of repeating it
        // on the next tick.
        await markConsumed({ lastTimerRun: now.getTime() });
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
 * Record that a trigger ran. If the write fails, the mark is kept in memory so
 * the next tick does not repeat the sweep. Never throws.
 *
 * @param {object} state
 */
async function markConsumed(state) {
  Object.assign(unsaved, state);
  try {
    await browser.storage.local.set(state);
    for (const key of Object.keys(state)) {
      delete unsaved[key];
    }
  } catch (ex) {
    console.error(LOG_PREFIX, "Could not save the scheduler state:", ex);
  }
}

/** Stored scheduler state, with any newer unsaved mark on top. */
async function readTimerState() {
  const state = await browser.storage.local.get(TIMER_STATE_DEFAULTS);
  for (const [key, value] of Object.entries(unsaved)) {
    if (value > state[key]) {
      state[key] = value;
    }
  }
  return state;
}

/**
 * Start the scheduled sweep and persist `state` as consumed — unless another
 * sweep holds the lock, in which case nothing is marked and the next tick
 * tries again. purgeTimer() takes the lock before its first await, so the
 * check and the start cannot be separated.
 *
 * @param {object} state - storage keys recording that this trigger ran
 * @returns {Promise<boolean>} true when the sweep was started
 */
async function startMarkedRun(state) {
  if (isRunning()) {
    return false;
  }
  const run = purgeTimer();
  // Marked while the run is under way: even a failing run counts as done,
  // otherwise a broken account would be retried every minute.
  await markConsumed(state);
  await run;
  return true;
}

/**
 * Daily trigger. Runs when the configured minute has passed today AND the
 * stored last-run day is not today.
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
  const { lastAbsoluteDay, dailyArmedAt } = await readTimerState();

  if (
    now.getTime() >= targetDate.getTime() &&
    targetDate.getTime() >= dailyArmedAt &&
    lastAbsoluteDay !== todayKey
  ) {
    console.info(
      LOG_PREFIX,
      `Daily timer due (${cfg.timer_absolute}, last run ${lastAbsoluteDay || "never"}) — sweeping.`
    );
    return startMarkedRun({ lastAbsoluteDay: todayKey });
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
  const { startup, lastTimerRun } = await readTimerState();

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

  console.info(
    LOG_PREFIX,
    `Interval timer due (last run ${lastTimerRun ? new Date(lastTimerRun).toISOString() : "never this session"}) — sweeping.`
  );
  return startMarkedRun({ lastTimerRun: nowMs });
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
