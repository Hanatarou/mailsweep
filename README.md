# MailSweep

[![Release](https://img.shields.io/github/v/release/Hanatarou/mailsweep)](https://github.com/Hanatarou/mailsweep/releases/latest)
[![Build](https://img.shields.io/github/actions/workflow/status/Hanatarou/mailsweep/release.yml)](https://github.com/Hanatarou/mailsweep/actions)
[![Downloads (all releases)](https://img.shields.io/github/downloads/Hanatarou/mailsweep/total?label=downloads%20%28all%29)](https://github.com/Hanatarou/mailsweep/releases)
[![Downloads (latest release)](https://img.shields.io/github/downloads/Hanatarou/mailsweep/latest/total?label=downloads%20%28latest%29)](https://github.com/Hanatarou/mailsweep/releases/latest)
[![License: MIT](https://img.shields.io/github/license/Hanatarou/mailsweep)](LICENSE)
![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20Linux%20%7C%20macOS-blue)
![Language](https://img.shields.io/github/languages/top/Hanatarou/mailsweep)
![Thunderbird](https://img.shields.io/badge/Thunderbird-128%2B-0a84ff)

## 🤖 A Note on AI Usage

I built this project alone, as a personal project, with substantial help from AI tools — Z.ai (GLM) and Claude. I believe knowledge only survives past us if it's shared, and that's the spirit behind releasing this for free.

I did this on my own time and dime, covering all costs myself, without asking anyone for donations.

Just as I respect opinions against the use of AI, I expect the use of AI here — as a tool that helped me build this project — to be respected in return. Disrespect toward this work, toward me, or toward anyone else involved will not be tolerated.

All AI-generated content is reviewed and validated by me before being committed — I stand behind every decision to include code in this repository, regardless of how it was originally written. This project is still provided as-is, under the MIT license below, with no warranty of any kind.

If you're uncomfortable with AI-assisted code for any reason, you are under no obligation to use, contribute to, or engage with this project. No hard feelings — just move on.

For everyone else: bug reports and PRs are evaluated on their merits (does it work, is it correct), not on how the code was produced.

## 📖 What it does

MailSweep empties the **Trash** and **Junk** folders of multiple Thunderbird
accounts and **compacts** folders to reclaim disk space — manually, per
account, on a schedule, or all of the above at once. Everything runs
locally; the add-on has **no network access** and never phones home.

## Why a new add-on?

MailSweep is a successor to the abandoned
[Xpunge](https://addons.thunderbird.net/thunderbird/addon/xpunge/) add-on
(originally MPL/GPL/LGPL triple-licensed). I maintained a
[personal fork](https://github.com/Hanatarou/xpunge-tb) to keep it alive on
newer Thunderbirds, but forks inherit the license — and the old
architecture. MailSweep is MIT-licensed, has a new architecture, and is built
on what maintaining the fork taught me (a few pieces follow Xpunge, such as
the url listener and the legacy preference names):

- settings configured in Xpunge ≤ 4.x are **imported automatically** on
  first run;
- the blocked-compaction fix from my fork is built in (and hardened);
- every option screen mirrors the original's layout, so re-entering 5.x
  settings is a two-minute job.

## Features

- **Quick Sweep** — right-click an account root in the folder pane to empty
  its Trash/Junk and compact it, with the action mix you choose.
- **MultiSweep** — one click on the toolbar button, or `Ctrl+Shift+X`,
  sweeps every configured account. The click runs at once unless the
  MultiSweep confirmation is enabled in the settings. With nothing
  configured, it opens the settings.
- **Scheduler** — run automatically every N minutes after startup, and/or
  once a day at a fixed time. The daily timer has **catch-up**: if
  Thunderbird was closed at the target minute, the sweep runs at the first
  opportunity instead of being silently skipped (the original's behavior).
  Enabling the interval timer never sweeps on the spot: an overdue interval
  counts from that moment, and with no repeat, a first run whose delay has
  already passed waits for the next start. A daily run that falls while another sweep is
  running waits for it instead of being skipped.
- **Parallel execution** — accounts are swept in parallel (junk → trash →
  compaction stays sequential within an account), so many-account setups
  finish dramatically faster than a strictly sequential run.
- **Blocked-compaction retry** — folders with pending IMAP offline
  operations (`NS_MSG_ERROR_BLOCKED_COMPACTION`) are retried after the
  folder syncs, instead of failing. This is the bug that motivated my
  original fork ([tb bug 1977840](https://bugzilla.mozilla.org/show_bug.cgi?id=1977840)).
- **Run watchdog** — a stalled Thunderbird urlListener can never deadlock
  a sweep; every native wait is raced against a generous timeout.
- **Run lock** — a manual click while a sweep is mid-flight is dropped,
  with a notification, instead of interleaving two purges of the same
  folder databases (the original had no guard). A folder whose operation
  outlived the watchdog is left alone until Thunderbird reports it done.
- **Statistics** — last run (accounts, messages deleted, disk reclaimed,
  duration, errors) and all-time totals, live on the Statistics tab.
- **Summary notifications** — a "sweep finished: X junk + Y trash deleted,
  Z reclaimed · took 12 s" notification after every executed sweep (even
  when nothing was deleted and 0 KB were reclaimed — a silent run reads as
  a broken run), plus error notifications.
- **Menus** — a `MailSweep` submenu under both the menu bar's Tools menu
  (press **Alt** to show it) and the app menu (☰ ▸ Tools): Sweep now, Copy
  diagnostics report, Interval/Daily checkboxes and Settings. The
  checkboxes stay in sync with the settings page in both directions.
- **Settings backup** — one-click JSON export/import for moving between
  profiles.
- **Diagnostics (one-click error report)** — a tab in the settings page
  tests MailSweep's internals (environment info with layered sources —
  OS, Thunderbird version, extension version/id, UI locale —, module
  probes, per-account folder state, available native operations, and a
  menu-integration section showing which UI entry points really
  registered), shows the recent MailSweep log, and copies/downloads the
  whole report with e-mails redacted — the extension id is never redacted
  (it is the add-on's identity, not personal data). If a sweep ever
  fails: open MailSweep
  options → Diagnostics → Copy report → paste it into the bug report. No
  debugger needed. Also from both **MailSweep menus** and the `Ctrl+Alt+M` shortcut.
- **15 languages** — the same set as MinimizeToTray Restore: English,
  Portuguese (Brazil), Spanish, French, German, Russian, Japanese,
  Chinese (Simplified), Arabic, Hindi, Bengali, Urdu, Turkish, Indonesian,
  Swahili.
- **Thunderbird 128 → current** — original ESR through the latest monthly
  release, with deprecation-safe API usage (`localizedName` fallbacks).
  nsIMsgFolder signatures differ between releases (a window argument
  became a boolean, `compactAll` gained `expunge`); the arguments passed
  fit both shapes, so each native operation is started exactly once. The
  experiment has **zero top-level chrome module imports**: modules are
  resolved lazily, with XPCOM-contract fallbacks, and every probe is
  reported by Diagnostics.

### Why the menus use an experiment

The WebExtension `menus` API cannot add entries to the app menu, so
MailSweep builds its menu entries natively in each mail window and removes
them when the add-on is disabled.

The Diagnostics "import probe" section deliberately probes
`VirtualFolderHelper.sys.mjs` even though MailSweep no longer uses it:
the module was removed from Thunderbird in TB 159. The report marks it
`GONE — expected: removed …`, not `FAIL` — a documented absence, not an
error.

## What gets deleted

Emptying Junk and Trash is **permanent**. Emptying Junk also removes the
**subfolders inside Junk**, with their contents. A folder that is also an
Inbox, Trash, Sent, Drafts, Templates, Archive or Outbox folder is never emptied
as Junk, and a subfolder of Junk holding one of those is kept; the summary
notification counts both. On IMAP accounts set to only mark messages as
deleted, Junk messages are marked and leave the folder when it is
compacted. On IMAP, removing
Junk subfolders deletes only the local copy (as Thunderbird's own "Empty
Junk" does): the server keeps them and they can reappear. Emptying an IMAP
Trash while offline is queued for the next sync; the summary reports those
messages as queued and they are not added to the statistics. The daily
timer runs without confirmation. Enabling or retiming it after today's time waits for
tomorrow.

Unified ("Unified Folders") entries cannot be selected: Thunderbird does
not expose them to add-ons. Select the real accounts instead.

## What compaction does on IMAP

Compacting reclaims space in the local copy. Compacting a **single IMAP
folder** also expunges the messages marked as deleted on the server.
Compacting a **whole account** follows Thunderbird: current ESR releases
expunge as well, while on releases where `compactAll` has an `expunge`
switch MailSweep leaves it off and the server is not touched.

## Installation

1. Download the latest `.xpi` from the [Releases](../../releases) page.
2. In Thunderbird: **Tools/hamburger menu → Add-ons and Themes → gear icon
   → Install Add-on From File...** and select the downloaded `.xpi`.
3. Open the add-on's **Options** and configure your sweep targets.

## Coming from Xpunge?

- **Xpunge ≤ 4.x** — nothing to do. On first start MailSweep imports your
  `extensions.xpunge.*` preferences (including folder selections, with
  dead entries dropped). The old preferences are left untouched, and
  imported timers never run on the spot.
- **Xpunge 5.x** — 5.x settings live inside Xpunge's own sandboxed
  storage, which no other add-on can read. Re-enter them on MailSweep's
  options pages: every tab mirrors the original's layout on purpose. Then
  disable the Xpunge scheduler **before** enabling MailSweep's — two
  schedulers purging the same folders is harmless but wasteful.

## How it works (technical)

```
background.js                 startup orchestration
modules/
  config.mjs                  defaults + one-shot batched reads
  diagnostics.mjs             environment/capability report builder + clipboard copy
  logger.mjs                  console tap + 400-line log ring for the report
  shared.mjs                  log prefix, write queue, account listing
  menustate.mjs               shared slot: what really happened to every menu layer
  migration.mjs               one-shot legacy pref import (via LegacyPrefs API)
  runner.mjs                  job builder, parallel executor, run lock,
                              badge + notification feedback
  timer.mjs                   minute alarm; interval + daily (catch-up) logic
  menus.mjs                   menu entries (via experiment), folder-pane entry,
                              command bridge
  stats.mjs                   per-run summary + all-time totals
api/
  MailSweep/                  experiment: emptyJunk / emptyTrash / compact /
                              confirm / diagnose / injectToolsMenu
  LegacyPrefs/                experiment: read legacy prefs, resolve old URLs
options/                      tabbed options page (incl. Diagnostics tab),
                              lazy <mail-folder-picker>
```

- The **MailSweep experiment** exposes three primitives, each returning a
  structured `SweepResult` (`{ ok, deleted?, bytes?, error? }`) instead of
  throwing — one broken account can never abort a multi-account run.
  `emptyJunk` deletes permanently (`deleteStorage`), **in batches** of 1000
  headers, so a huge Junk folder never materialises one giant header array.
  `emptyTrash` counts via the folder DB index (`getTotalMessages`, O(1))
  and skips the dead urlListener path on local/POP3/RSS/Owl servers.
- **Compaction** is where the fork's hard-earned knowledge lives:
  `compactWithRetry()` listens for the folder's `OfflineEvents` flag to
  clear (via `nsIFolderListener`, raced against a real `nsITimer` — not
  `idleDispatch`, which can fire early on an idle main thread) and retries
  up to 5 times before giving up with the actual exit code. Disk savings
  are estimated by summing `expungedBytes` **before** compacting.
- The **scheduler** checks once a minute via `browser.alarms`, reading only
  the timer switches and times; folders are resolved when a sweep is due.
  Daily runs persist their last-run *day* (`YYYY-MM-DD`, local time), which
  is what makes catch-up possible without double-firing.
- **Statistics and settings** live in `storage.local` under plain keys;
  folder selections are stored as MailFolder ids; ids that cannot be
  resolved are skipped, never erased on read.

## Building from source

```sh
zip -X mailsweep.xpi manifest.json background.js \
  $(find _locales api modules options icons -type f | sort)
```

The CI workflow builds the exact same artifact (fixed mtimes, sorted file
list — byte-identical for the same commit) on every `v*` tag and attaches
it plus a SHA-256 checksum to the release.

## Keyboard shortcuts

| Action                    | Default |
| ------------------------- | ------- |
| MultiSweep now            | `Ctrl+Shift+X` (macOS: `Cmd+Shift+X`) |
| Copy diagnostics report   | `Ctrl+Alt+M` (macOS: `Cmd+Alt+M`) |

Change them in **Add-ons and Themes → gear icon → Manage Extension
Shortcuts** — if a default key collides with one of your other extensions,
Thunderbird simply leaves it unassigned there.

## Author

- **Author**: Bruno Eduardo, https://github.com/Hanatarou

## License

MIT — see [LICENSE](./LICENSE).
