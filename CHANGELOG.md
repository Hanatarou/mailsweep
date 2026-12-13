# Changelog

## 1.0.2 (2026-12-13)

- The Diagnostics report wraps long lines instead of scrolling sideways
  (contributed by DenB10).
- Long unbroken text in the Diagnostics report, such as folder URLs, wraps
  too.

## 1.0.1 (2026-11-30)

### Scheduler and settings

- Settings imported from Xpunge no longer start a sweep in the first
  minute after installation.
- A daily or interval run that coincides with another sweep stays pending
  instead of being counted as done.
- The Xpunge preferences are no longer cleared. The import is retried at
  the next start when the preferences cannot be read, and a folder list
  that resolves to nothing keeps the default.
- Importing a settings backup rejects invalid booleans, numbers and times,
  including values of the wrong type;
  clearing the daily time field keeps the saved time.
- The scheduler reads folders only when a sweep is due.
- An impossible daily time in the Xpunge preferences is not imported, and
  stray spaces around saved folder URLs no longer drop a folder.
- Xpunge settings that cannot be read, or folders that cannot be looked up,
  are imported at a later start (up to five) instead of being given up.
- An account that fails to resolve while the settings page loads stays
  ticked, so the next save no longer drops it.
- A sweep that fails unexpectedly shows the error badge and notification.
- An Xpunge daily timer left at its default time is imported as 00:00, the
  time it ran at, instead of 09:00.
- A scheduled sweep is not repeated when its "already ran" mark cannot be
  saved.
- Importing a backup with no recognised setting is reported as a failure;
  unknown settings are counted as skipped.
- Two quick clicks on a timer entry in the Tools menu toggle it twice.

### Sweep engine

- Junk emptying never touches saved searches or folders that are also
  Inbox, Trash, Sent, Drafts, Templates, Archive or Outbox.
- Emptying an IMAP Trash while offline no longer waits two minutes and
  then reports an error.
- Native delete and compact calls are made once, with arguments that fit
  both nsIMsgFolder signatures; the second-signature retry is gone.
- A folder with an operation still running is not given another one.
- The wait for a deletion grows with the number of messages, so large or
  slow mailboxes are not reported as failed too early.
- The wait for pending IMAP operations no longer misses a flag that clears
  while it is being set up.
- Corrected the XPCOM contract ids used when `MailServices.sys.mjs` cannot
  be imported.
- Removed the handling of unified ("smart") folders: add-ons cannot select
  them, so it never ran.
- A Junk folder or subfolder kept to protect a special folder is counted as
  kept, not reported as an error.
- IMAP accounts set to only mark messages as deleted no longer fail with
  "made no progress", and Junk beyond the first 1000 messages is processed.
- Messages deleted before a Junk emptying fails are still counted.
- Messages in removed Junk subfolders are counted (not on IMAP, where only
  the local copy is removed), and an offline IMAP Trash is reported as
  queued instead of deleted.

### Interface

- A manual sweep requested while another is running now says so, and so
  does one with nothing set up.
- A cleared daily time field shows the time still in effect.
- A newer notification replaces the older one of the same kind.
- The settings page says when a change cannot be saved or the accounts
  cannot be loaded; a failed "Add" can be retried.
- The three sweep tabs state that emptying is permanent.
- The error notification shows how many more errors there are.
- The settings page stays usable if the account list fails to load.
- Saved compaction entries whose folder cannot be found stay listed, so
  the next save no longer drops them.
- Damaged statistics no longer show or accumulate `NaN`; resetting them
  cannot collide with a sweep that is finishing.
- Fixed the folder picker's placeholder and re-attachment, and the
  settings and report downloads being revoked too early.
- Menu creation errors reported by Thunderbird now reach the diagnostics
  log; Diagnostics shows whether the mail session service is available.
- A failed settings export says so instead of doing nothing.
- The result of a settings import stays on screen and names what was
  skipped; save errors show their reason.
- Opening a compose or message window no longer rebuilds the Tools menu.
- The folder picker retries and then says when the accounts cannot be
  loaded, and the page
  says when the settings cannot.
- Statistics show a dash, not a 1970 date, when the finish time is missing.
- Failed notification and badge calls are logged as warnings instead of
  surfacing as unhandled rejections.
- Damaged data costs one section of the diagnostics report instead of the
  whole report, which now also names the probed window.
- Removed the obsolete `browser_style` manifest key.

## 1.0.0 — initial release (2026-11-29)

The successor to the abandoned Xpunge add-on. Everything below
ships in this first release.

### Sweep engine

- Quick Sweep (per account, folder-pane right-click), MultiSweep (toolbar
  button, keyboard shortcut), and a scheduled run — all funneling through one
  executor with a shared run lock.
- Accounts are swept **in parallel**; within an account the order is
  strictly junk → trash → compaction.
- Junk is deleted permanently, **in batches of 1000 headers** (bounded
  memory even on six-figure Junk folders).
- Trash counting via `getTotalMessages` (O(1)) instead of enumerating
  headers; local/POP3/RSS/Owl servers take the known no-urlListener path.
- Compaction estimates reclaimed bytes by summing `expungedBytes` before
  compacting.
- **Blocked-compaction retry**: `NS_MSG_ERROR_BLOCKED_COMPACTION` waits for
  the folder's pending IMAP offline operations to sync (`nsIFolderListener`
  + real `nsITimer` timeout — not `idleDispatch`, which can fire early) and
  retries up to 5 times.
- **Watchdog** on every native listener wait (2 min for deletions, 30 min
  for compaction) — a stalled Thunderbird urlListener can no longer hang a
  run forever.
- Structured `SweepResult` returns instead of throws; failures land in
  per-account error lists, the run continues.
- Unified/smart accounts: junk unwraps virtual folders to their real
  targets; trash empties every real server's Trash; compacting the unified
  root is skipped with an explanation instead of a meaningless no-op.
- **Version-tolerant native calls**: nsIMsgFolder signatures moved across
  releases (msgWindow removal, `compactAll` gaining `expunge`), so every
  call goes through an adapter that tries the current signature and falls
  back to the historical one — safe, because a signature mismatch throws
  before any native work runs.

### Scheduler

- Interval mode: first run N minutes after startup, then every M minutes
  (0 = off; combinable) — without the original's edge cases.
- Daily mode with **catch-up**: a missed HH:MM (Thunderbird closed, laptop
  asleep) runs at the first opportunity, tracked by local-time day keys.
- Enabling a timer never sweeps for something already overdue.
- Timer checkboxes in the menus are live and stay in sync with the
  settings page.

### UI entry points

- **Toolbar button**: one click runs MultiSweep.
- **Menus**: a `MailSweep` submenu under the menu bar's Tools menu and
  under the app menu (☰ ▸ Tools), with Sweep now, Copy diagnostics report,
  Interval/Daily checkboxes and Settings; removed when the add-on is
  disabled.
- **Folder-pane context menu** on a single selected account root: Quick
  Sweep.
- **Keyboard**: `Ctrl+Shift+X` MultiSweep, `Ctrl+Alt+M` copy diagnostics
  report (both re-assignable via Manage Extension Shortcuts).
- Options page with six tabs (Quick Sweep, MultiSweep, Scheduler, General,
  Statistics, Diagnostics), card layout on Thunderbird's own design tokens,
  full dark-mode support.
- `<mail-folder-picker>` with **lazy** per-level loading (the original
  walked every account's whole tree on page load).
- Statistics: last-run summary + per-account table + all-time totals, with
  a reset button and live refresh via `storage.onChanged`.
- Optional summary and error notifications; toolbar badge feedback (…/!)
  while running.
- Settings backup: JSON export/import with schema validation.

### Diagnostics (one-click error report)

- A *Diagnostics* tab runs a non-destructive capability probe: environment
  info with **layered sources** (extension version/id, Thunderbird
  name+version, OS with friendly name, UI locale — experiment appinfo
  primary, WebExtension runtime APIs as fallback, every gap reported
  instead of a bare "-"), sandbox globals, chrome-module import probes,
  per-account junk/trash state with message counts and reclaimable bytes,
  available native operations, and a **menu-integration section** stating
  exactly which UI entry points actually registered.
- The report ends with the recent MailSweep log ring (console tap +
  uncaught error/unhandled-rejection handlers), so failures arrive with
  their context attached.
- Copy (clipboard) / Download (.txt); e-mail addresses redacted by
  default with an opt-in — the extension id is **never** redacted (it
  matches the e-mail pattern, but it is the add-on's identity, not
  personal data); per-account sweep result lines in the log.
- Copy paths: both MailSweep menus, options tab, and the `Ctrl+Alt+M`
  shortcut — the background clipboard write falls back to opening the
  options page where Thunderbird's focus policy blocks it.

### Compatibility & hygiene

- Thunderbird 128 → 163 (`strict_max_version` ceiling; experiments require
  one).
- The experiment has **zero top-level chrome-module imports**:
  modules are resolved lazily with XPCOM-contract fallbacks, and every
  import is probed by Diagnostics instead of trusted.
- All experiment internals live inside an IIFE — the shared experiment
  scope sees exactly one binding per file (`var MailSweep`, `var
  LegacyPrefs`); regression-tested under `vm` in both load orders.
- `localizedName` with fallbacks (folder `prettyName` is deprecated since
  TB 141).
- One-shot automatic import of Xpunge ≤ 4.x settings from
  `extensions.xpunge.*`, with legacy prefs cleared afterwards; folder URLs
  resolved to current ids, dead entries dropped; unresolved folder
  ids are skipped on read without touching the saved selection.
- 15 locales (en-US, pt-BR, es, fr, de, ru, ja, zh-CN, ar, hi, bn, ur, tr,
  id, sw) with strict key parity and placeholder checks in the test suite.
- Deterministic XPI build (fixed mtimes, sorted file list) with a SHA-256
  checksum; behaviour smoke tests + experiment-scope tests run without
  Thunderbird.
- Icon: rounded badge with a white broom and sparkles on a green gradient,
  matching the MinimizeToTray Restore palette.
