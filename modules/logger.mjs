/**
 * MailSweep — in-memory log ring (background)
 * ---------------------------------------------
 * Background errors live in Thunderbird's console, which is painful to
 * reach for a normal user (debug toolbox → copy console text). This module
 * taps the background page's console and the global error handlers into a
 * bounded ring buffer, so the Diagnostics report can carry the most recent
 * MailSweep log lines to whoever helps troubleshoot — no debugger needed.
 *
 * Import this module FIRST in background.js: wrapping happens at import
 * time, before any other module logs anything. Everything is best-effort —
 * a failure inside the tap must never break logging itself.
 */

const RING_LIMIT = 400;

/** @type {{t: string, level: string, text: string}[]} */
const ring = [];

let installed = false;

/**
 * Best-effort stringification of one console argument: Errors become
 * "message (file:line)", plain objects/arrays JSON, everything else String().
 */
function stringify(arg) {
  try {
    if (arg === undefined) {
      return "undefined";
    }
    if (arg === null) {
      return "null";
    }
    if (arg instanceof Error) {
      const loc = arg.fileName ? ` (${arg.fileName}:${arg.lineNumber})` : "";
      return `${arg.message}${loc}`;
    }
    if (typeof arg === "object") {
      const json = JSON.stringify(arg);
      return json.length > 800 ? `${json.slice(0, 800)}…` : json;
    }
    return String(arg);
  } catch {
    return "[unstringifiable]";
  }
}

function push(level, args) {
  const text = args.map(stringify).join(" ");
  const stamp = new Date().toISOString().slice(11, 23);
  ring.push({ t: stamp, level, text });
  if (ring.length > RING_LIMIT) {
    ring.splice(0, ring.length - RING_LIMIT);
  }
}

/**
 * Install the console tap + window error handlers. Idempotent; safe in a
 * DOM-less environment (the smoke tests run background.js under plain Node).
 */
function installLogTap() {
  if (installed) {
    return;
  }
  installed = true;

  for (const level of ["log", "info", "warn", "error"]) {
    const original = console[level]?.bind(console);
    if (!original) {
      continue;
    }
    console[level] = (...args) => {
      try {
        push(level, args);
      } catch {
        // The ring must never break real logging.
      }
      original(...args);
    };
  }

  // Background pages do run in a window on real Thunderbird; guard for the
  // Node test harness where there is none.
  if (typeof window !== "undefined") {
    window.addEventListener("error", event => {
      push("uncaught", [
        `Uncaught error: ${event.message} at ${event.filename}:${event.lineno}:${event.colno}`,
      ]);
    });
    window.addEventListener("unhandledrejection", event => {
      push("rejection", [
        `Unhandled rejection: ${event.reason?.message ?? String(event.reason)}`,
      ]);
    });
  }
}

installLogTap();

/**
 * The most recent log lines, formatted "HH:MM:SS.mmm LEVEL text", oldest
 * first.
 *
 * @param {number} limit
 * @returns {string[]}
 */
export function recentLogLines(limit = 120) {
  return ring
    .slice(-limit)
    .map(entry => `${entry.t} [${entry.level.toUpperCase()}] ${entry.text}`);
}
