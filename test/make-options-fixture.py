#!/usr/bin/env python3
"""Build options/test-page.html — the real options page plus a stub
`browser` object injected BEFORE the module script, so the page can be
opened in any plain browser (Chrome/Firefox) to work on the UI without
loading Thunderbird.

Dev-only tool, gitignored output:

    python3 test/make-options-fixture.py
    # then open options/test-page.html (serve over HTTP — module scripts
    # do not run from file:// URLs):
    python3 -m http.server 8901
    # -> http://127.0.0.1:8901/options/test-page.html
"""
import json, pathlib

ROOT = pathlib.Path(__file__).resolve().parent.parent
messages = json.loads((ROOT / "_locales/en-US/messages.json").read_text())
flat = {k: v["message"] for k, v in messages.items()}

STUB = """<script>
/* Test stub for window.browser — options page runs unmodified. */
(function () {
  const MESSAGES = %s;
  const folders = {
    "acc1:/":         { id: "acc1:/", accountId: "acc1", path: "/", isRoot: true, name: "Personal" },
    "acc2:/":         { id: "acc2:/", accountId: "acc2", path: "/", isRoot: true, name: "Work" },
    "acc1:/Inbox":    { id: "acc1:/Inbox", accountId: "acc1", path: "/Inbox", isRoot: false, name: "Inbox" },
    "acc1:/Archives": { id: "acc1:/Archives", accountId: "acc1", path: "/Archives", isRoot: false, name: "Archives" },
    "acc2:/OldMail":  { id: "acc2:/OldMail", accountId: "acc2", path: "/OldMail", isRoot: false, name: "OldMail" },
  };
  const accounts = [
    { id: "acc1", name: "Personal", type: "imap", rootFolder: folders["acc1:/"] },
    { id: "acc2", name: "Work", type: "pop3", rootFolder: folders["acc2:/"] },
  ];
  const store = %s;

  window.browser = {
    storage: {
      local: {
        async get(defaults) {
          const out = {};
          for (const [k, dflt] of Object.entries(defaults ?? {})) {
            out[k] = k in store ? store[k] : dflt;
          }
          return out;
        },
        async set(obj) { Object.assign(store, obj); },
      },
      onChanged: { addListener() {} },
    },
    accounts: { list: async () => accounts, get: async id => accounts.find(a => a.id === id) ?? null },
    folders: {
      get: async id => folders[id] ?? null,
      getSubFolders: async () => [],
      getParentFolders: async id => {
        const f = folders[id];
        return f && !f.isRoot ? [folders[f.accountId + ":/"]] : [];
      },
    },
    i18n: { getMessage: (k, subs) => MESSAGES[k] ?? k },
    runtime: {
      getManifest: () => ({ version: %s }),
      sendMessage: async () => ({ running: false }),
      onMessage: { addListener() {} },
    },
    notifications: { create() {} },
  };
})();
</script>
""" % (
    json.dumps(flat, ensure_ascii=False),
    json.dumps({
        "empty_trash": True, "empty_junk": False, "compact_folders": True,
        "multi_trash_accounts": ["acc1:/"], "multi_junk_accounts": [],
        "multi_compact_folders": ["acc1:/Archives", "acc2:/OldMail"],
        "timer_trash_accounts": ["acc2:/"], "timer_junk_accounts": [],
        "timer_compact_folders": ["acc1:/Archives"],
        "timer_interval_enabled": True, "timer_interval_startup": 30,
        "timer_interval_loop": 120,
        "timer_absolute_enabled": False, "timer_absolute": "09:00",
        "confirm_single_action": False, "confirm_multi_action": True,
        "notify_summary": True, "notify_errors": True,
        "stats_last": {
            "startedAt": 0, "finishedAt": 1764381600000,
            "durationMs": 4500, "source": "timer",
            "accounts": [
                {"name": "Personal", "junkDeleted": 12, "trashDeleted": 40,
                 "bytesReclaimed": 13107200, "compacted": 2, "errors": []},
                {"name": "Work", "junkDeleted": 0, "trashDeleted": 5,
                 "bytesReclaimed": 2202009, "compacted": 1,
                 "errors": ["Trash: boom"]},
            ],
            "totals": {"junkDeleted": 12, "trashDeleted": 45,
                       "bytesReclaimed": 15309209, "compacted": 3, "errors": 1},
        },
        "stats_totals": {"runs": 14, "junkDeleted": 340, "trashDeleted": 1210,
                         "messagesDeleted": 1550, "bytesReclaimed": 42991616,
                         "errors": 2},
    }),
    json.dumps(json.loads((ROOT / "manifest.json").read_text())["version"]),
)

html = (ROOT / "options/options.html").read_text()
html = html.replace(
    '<script src="options.js" type="module"></script>',
    STUB + '<script src="options.js" type="module"></script>'
)
out = ROOT / "options/test-page.html"
out.write_text(html)
print(f"written {out} ({len(html)} bytes)")
