# Changelog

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
