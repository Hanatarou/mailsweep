/**
 * Experiment scope + import test (no Thunderbird needed).
 * ---------------------------------------------------------------
 * Reproduces, under node's `vm`, the parent-process behaviours the
 * experiment depends on:
 *
 *   1. All experiment implementation scripts of an extension are evaluated
 *      into ONE SHARED scope. A top-level `const`/`let`/`class` in one file
 *      makes the next file's load throw "redeclaration of const …" —
 *      which silently kills every native operation of the second API.
 *
 *   2. On TB 128+ the experiment sandbox provides `Services`,
 *      `ExtensionCommon`, `Ci`, `Cc`, `Cr` and `Components` as globals.
 *      Importing gre modules (resource://gre/…) from the sandbox fails at
 *      runtime ("Failed to load resource://gre/modules/Services.sys.mjs").
 *      Only app modules (resource:///modules/…) may be imported — the same
 *      rule the upstream fork settled on (addon-developer-support
 *      LegacyPrefs v1.11: "adjusted to TB128 — no longer loading Services
 *      and ExtensionCommon").
 *
 *   3. collectDiagReport() lives OUTSIDE getAPI(context), so the context
 *      must be passed in: the test calls diagnose() and asserts that the
 *      appinfo facts come through.
 *
 *   4. Native Tools-menu injection: injectToolsMenu() builds XUL elements
 *      inside the Tools menu's <menupopup> (tasksMenu ▸ taskPopup) and
 *      dispatches
 *      clicks through the EventManager-backed onMenuCommand bridge.
 *      Exercised here against a miniature DOM stub.
 *
 * The harness therefore:
 *   - loads BOTH implementation files into the same context, in BOTH
 *     orders (manifest order is not guaranteed to be load order);
 *   - in two import modes: strict (gre import throws, as observed on TB
 *     128+) and lenient (gre import resolves, as on older versions);
 *   - asserts the API classes exist, expose their documented method set,
 *     and that the files leak NO other top-level bindings into the shared
 *     scope (redeclaration-proof by construction).
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const API_DIR = fileURLToPath(new URL("../api/", import.meta.url));

const FILES = {
  LegacyPrefs: readFileSync(API_DIR + "LegacyPrefs/implementation.js", "utf8"),
  MailSweep: readFileSync(API_DIR + "MailSweep/implementation.js", "utf8"),
};

/** Documented API surface per experiment namespace. */
const EXPECTED_METHODS = {
  LegacyPrefs: ["getUserPref", "getFolderForUrl"],
  MailSweep: ["confirm", "diagnose", "emptyJunk", "emptyTrash", "compact", "injectToolsMenu"],
};

/** Globals the TB 128+ experiment sandbox injects (never imported by us). */
const SANDBOX_GLOBALS = [
  "ChromeUtils",
  "ExtensionCommon",
  "Services",
  "Ci",
  "Cc",
  "Cr",
  "Components",
  "console",
];

/** Functional EventManager stub: register(fire) runs on addListener. */
class FakeEventManager {
  constructor(opts) {
    this.opts = opts;
    this.unregister = null;
    FakeEventManager.instances.push(this);
  }
  api() {
    const em = this;
    return {
      addListener(callback) {
        // The real EventManager hands register() a fire OBJECT with .async,
        // not a bare function — the stub must match that shape exactly.
        em.unregister = em.opts.register({
          async: (...args) => callback(...args),
        });
      },
      removeListener() {
        em.unregister?.();
        em.unregister = null;
      },
    };
  }
}
FakeEventManager.instances = [];

/** Miniature DOM stub covering exactly what injectToolsMenu touches.
 *
 * Default shape mirrors Thunderbird's real menubar markup (confirmed in
 * comm-central messenger-menubar.inc.xhtml): `<menu id="tasksMenu">` with
 * a `<menupopup id="taskPopup">` child. The injection must append the root
 * submenu INTO that popup — assertable through fakeWindow.taskPopup.
 *
 * Variants:
 *   withoutToolsMenu — no Tools menu at all (the failure trail must list
 *                      every candidate id tried plus the existing menubar);
 *   legacyId         — only a Firefox-style "menu_Tools" exists: the
 *                      candidate fallback must still succeed.
 */
function makeFakeWindow({ withoutToolsMenu = false, legacyId = false } = {}) {
  const injectedStale = [];

  const makeElement = (tag, id) => {
    const el = {
      tag,
      id,
      attrs: {},
      listeners: {},
      children: [],
      className: "",
      setAttribute(key, value) {
        el.attrs[key] = value;
      },
      getAttribute(key) {
        return el.attrs[key] ?? null;
      },
      addEventListener(event, handler) {
        el.listeners[event] = handler;
      },
      appendChild(child) {
        el.children.push(child);
        // Mirror the real DOM: the injection verifies attachment via
        // child.parentNode — the stub must behave the same way.
        child.parentNode = el;
      },
      remove() {
        const i = injectedStale.indexOf(el);
        if (i >= 0) {
          injectedStale.splice(i, 1);
        }
      },
      querySelector(selector) {
        // Only the selectors injectToolsMenu/probeMenuDom actually issue.
        if (selector === ":scope > menupopup") {
          return el.children.find(child => child.tag === "menupopup") ?? null;
        }
        if (selector === ":scope > .mailsweep-injected") {
          return (
            el.children.find(child => child.className === "mailsweep-injected") ??
            null
          );
        }
        return null;
      },
      removeEventListener(event) {
        delete el.listeners[event];
      },
    };
    return el;
  };

  const toolsMenuId = legacyId ? "menu_Tools" : "tasksMenu";
  const toolsMenu = makeElement("menu", toolsMenuId);
  const taskPopup = makeElement(
    "menupopup",
    legacyId ? "" : "taskPopup"
  );
  toolsMenu.appendChild(taskPopup);

  const appMenuBody = makeElement("vbox", "");
  const appMenuView = makeElement("panelview", "appMenu-toolsView");
  appMenuView.querySelector = selector =>
    selector === ".panel-subview-body" ? appMenuBody : null;
  const appMenuViews = makeElement("panelmultiview", "");
  appMenuViews.appendChild(appMenuView);

  const doc = {
    getElementById(id) {
      if (id === "appMenu-toolsView") {
        return appMenuView;
      }
      if (id === toolsMenuId) {
        return withoutToolsMenu ? null : toolsMenu;
      }
      if (id === "taskPopup") {
        return withoutToolsMenu || legacyId ? null : taskPopup;
      }
      return null;
    },
    querySelectorAll(selector) {
      if (selector === "menubar > menu") {
        // Supernova-style menubar inventory for the failure trail.
        return [
          { id: "menu_File", getAttribute: () => null },
          { id: "menu_Edit", getAttribute: () => null },
          { id: "menu_Go", getAttribute: () => null },
          { id: "tasksMenu", getAttribute: () => null },
        ];
      }
      return selector === ".mailsweep-injected" ? [...injectedStale] : [];
    },
    createXULElement(tag) {
      return makeElement(tag, "");
    },
  };
  return {
    window: { document: doc },
    doc,
    toolsMenu,
    taskPopup,
    appMenuBody,
    appMenuViews,
    // Elements marked .mailsweep-injected are tracked as removable staleness.
    track: el => injectedStale.push(el),
  };
}

function makeSandbox(importMode) {
  const modules = new Map();
  const ChromeUtils = {
    importESModule(path) {
      if (importMode === "strict" && path.startsWith("resource://gre/")) {
        throw new Error(
          `Failed to load ${path} — gre modules must not be imported in ` +
            "TB128+ experiment sandboxes (Services/ExtensionCommon are globals)"
        );
      }
      if (!modules.has(path)) {
        modules.set(path, {});
      }
      return modules.get(path);
    },
    generateQI: () => ({}),
    idleDispatch: () => {},
  };

  const sandbox = {
    ChromeUtils,
    ExtensionCommon: {
      ExtensionAPI: class ExtensionAPI {},
      EventManager: FakeEventManager,
    },
    Services: {
      appinfo: {
        name: "Thunderbird",
        version: "159.0",
        platformVersion: "159.0.1",
        OS: "WINNT",
        XPCOMABI: "x86_64",
      },
      locale: {
        appLocaleAsBCP47: "pt-BR",
        requestedLocales: ["pt-BR", "pt"],
      },
      prefs: {
        prefHasUserValue: () => false,
        getPrefType: () => 0,
        PREF_BOOL: 32,
        PREF_INT: 64,
        PREF_STRING: 128,
        clearUserPref() {},
      },
      wm: { getMostRecentWindow: () => null, getEnumerator: () => [] },
      prompt: { confirm: () => true },
    },
    Ci: {},
    Cc: {
      "@mozilla.org/timer;1": {
        createInstance: () => ({ initWithCallback() {}, cancel() {} }),
      },
    },
    Cr: { NS_OK: 0 },
    Components: { isSuccessCode: () => true },
    console,
  };
  return sandbox;
}

let failures = 0;
const check = async (label, fn) => {
  try {
    await fn();
    console.log(`PASS ${label}`);
  } catch (ex) {
    failures++;
    console.error(`FAIL ${label}\n      ${ex.message}`);
  }
};

/**
 * Sanity check of the harness itself: two files that each declare a
 * top-level `const` with the same name must collide in a shared context.
 */
await check("harness: shared scope really redeclares consts", () => {
  const sandbox = vm.createContext(makeSandbox("lenient"));
  vm.runInContext("const SHARED_CONST = 1;", sandbox, { filename: "a.js" });
  let threw = false;
  try {
    vm.runInContext("const SHARED_CONST = 2;", sandbox, { filename: "b.js" });
  } catch {
    threw = true;
  }
  if (!threw) {
    throw new Error("harness broken: shared scope did not collide");
  }
});

function loadBoth(order) {
  const sandbox = vm.createContext(makeSandbox("lenient"));
  for (const name of order) {
    vm.runInContext(FILES[name], sandbox, {
      filename: `api/${name}/implementation.js`,
    });
  }
  return sandbox;
}

for (const importMode of ["strict", "lenient"]) {
  for (const order of [["LegacyPrefs", "MailSweep"], ["MailSweep", "LegacyPrefs"]]) {
    const label = `${importMode} imports, load order ${order.join(" -> ")}`;

    await check(`${label}: both experiment files load`, () => {
      const sandbox = vm.createContext(makeSandbox(importMode));
      for (const name of order) {
        vm.runInContext(FILES[name], sandbox, {
          filename: `api/${name}/implementation.js`,
        });
      }
    });

    await check(`${label}: API classes defined with documented methods`, () => {
      const sandbox = vm.createContext(makeSandbox(importMode));
      for (const name of order) {
        vm.runInContext(FILES[name], sandbox, {
          filename: `api/${name}/implementation.js`,
        });
      }
      for (const name of Object.keys(FILES)) {
        const API = sandbox[name];
        if (typeof API !== "function") {
          throw new Error(`sandbox.${name} is not a class (got ${typeof API})`);
        }
        const api = new API().getAPI({ extension: { folderManager: {} } });
        const methods = Object.keys(api[name]);
        for (const method of EXPECTED_METHODS[name]) {
          if (typeof api[name][method] !== "function") {
            throw new Error(
              `${name}.${method} missing (surface: ${methods.join(", ")})`
            );
          }
        }
      }
    });

    await check(`${label}: no top-level bindings leak into the shared scope`, () => {
      const sandbox = vm.createContext(makeSandbox(importMode));
      for (const name of order) {
        vm.runInContext(FILES[name], sandbox, {
          filename: `api/${name}/implementation.js`,
        });
      }
      const leaked = Object.keys(sandbox).filter(
        key => !SANDBOX_GLOBALS.includes(key) && !Object.keys(FILES).includes(key)
      );
      if (leaked.length) {
        throw new Error(
          `leaked top-level bindings (${leaked.join(", ")}) — ` +
            "these can collide with the other experiment file's globals"
        );
      }
    });
  }
}

/* ---------------------------------------------------------------------- */
/* diagnose()                                                              */
/* ---------------------------------------------------------------------- */

await check("diagnose(): appinfo facts reach the report (context passed through)", async () => {
  const sandbox = loadBoth(["LegacyPrefs", "MailSweep"]);
  const API = sandbox.MailSweep;
  const context = {
    extension: { manifest: { version: "1.0.0" }, folderManager: {} },
  };
  const api = new API().getAPI(context);
  const report = await api.MailSweep.diagnose();
  if (report.fatal) {
    throw new Error(`diagnose() fatal: ${report.fatal}`);
  }
  const app = report.app;
  if (!app || typeof app !== "object" || app.error) {
    throw new Error(
      `app probe failed (${JSON.stringify(app)}) — collectDiagReport must ` +
        "receive the API context as an explicit parameter"
    );
  }
  for (const [field, expected] of [
    ["app", "Thunderbird"],
    ["version", "159.0"],
    ["platformVersion", "159.0.1"],
    ["os", "WINNT"],
    ["abi", "x86_64"],
    ["locale", "pt-BR"],
    ["requestedLocales", "pt-BR,pt"],
    ["extensionVersion", "1.0.0"],
  ]) {
    if (app[field] !== expected) {
      throw new Error(`app.${field} = ${JSON.stringify(app[field])}, expected ${JSON.stringify(expected)}`);
    }
  }
});

await check("diagnose(): missing context still cannot crash the report", async () => {
  // Defensive call-site check: even a getAPI-less direct invocation must
  // degrade to {error}, never a ReferenceError escaping the probe.
  const sandbox = loadBoth(["LegacyPrefs", "MailSweep"]);
  const API = sandbox.MailSweep;
  const api = new API().getAPI({ extension: {} });
  const report = await api.MailSweep.diagnose();
  if (!report || typeof report !== "object") {
    throw new Error("diagnose() returned nothing");
  }
  // No context → no extension version, but the probe must still SUCCEED
  // (context?.extension?.manifest is optional-chained) with null there.
  if (report.app?.error) {
    throw new Error(`app probe errored without needing to: ${report.app.error}`);
  }
  if (report.app?.extensionVersion !== null) {
    throw new Error("extensionVersion should be null without an extension manifest");
  }
});

/* ---------------------------------------------------------------------- */
/* injectToolsMenu(): XUL construction + command bridge                    */
/* ---------------------------------------------------------------------- */

await check("injectToolsMenu(): builds the submenu and dispatches commands", async () => {
  const sandbox = loadBoth(["LegacyPrefs", "MailSweep"]);
  const API = sandbox.MailSweep;
  const fakeWindow = makeFakeWindow();
  const secondWindow = makeFakeWindow();
  sandbox.Services.wm.getEnumerator = () => [
    fakeWindow.window,
    secondWindow.window,
  ];
  sandbox.Services.wm.getMostRecentWindow = () => fakeWindow.window;

  const instance = new API();
  const api = instance.getAPI({ extension: {} });

  const dispatched = [];
  api.MailSweep.onMenuCommand.addListener(command => dispatched.push(command));

  const result = await api.MailSweep.injectToolsMenu({
    rootLabel: "MailSweep",
    entries: [
      { id: "multi", label: "Sweep accounts now", command: "purge-multi" },
      { type: "separator" },
      {
        id: "timer-interval",
        label: "Interval timer",
        command: "toggle-timer-interval",
        type: "checkbox",
        checked: true,
      },
      {
        id: "timer-daily",
        label: "Daily timer",
        command: "toggle-timer-daily",
        type: "checkbox",
        checked: false,
      },
    ],
  });
  if (!result.ok) {
    throw new Error(`injection failed: ${result.error}`);
  }
  if (
    result.value.inserted !== 4 ||
    result.value.parent !== "taskPopup" ||
    result.value.windows !== 2 ||
    result.value.failedWindows !== 0
  ) {
    throw new Error(`unexpected insertion tally: ${JSON.stringify(result.value)}`);
  }
  const rootMenu = fakeWindow.taskPopup.children[0];
  if (!rootMenu || rootMenu.tag !== "menu") {
    throw new Error("the submenu itself was not appended into taskPopup");
  }
  if (secondWindow.taskPopup.children[0]?.tag !== "menu") {
    throw new Error("the second 3-pane window got no submenu");
  }
  if (rootMenu.id !== "mailsweep-tools-menu") {
    throw new Error(`root menu id wrong: ${rootMenu.id}`);
  }
  if (rootMenu.attrs.label !== "MailSweep") {
    throw new Error(`root label wrong: ${rootMenu.attrs.label}`);
  }
  const popup = rootMenu.children[0];
  if (!popup || popup.tag !== "menupopup") {
    throw new Error(`menupopup missing (children: ${rootMenu.children.map(c => c.tag).join(", ")})`);
  }
  if (popup.children.length !== 4) {
    throw new Error(`expected 4 entries, got ${popup.children.length}`);
  }
  const sep = popup.children[1];
  if (sep.tag !== "menuseparator") {
    throw new Error(`separator expected, got ${sep.tag}`);
  }
  const interval = popup.children[2];
  if (interval.attrs.type !== "checkbox" || interval.attrs.checked !== "true") {
    throw new Error(
      `checkbox state wrong: type=${interval.attrs.type} checked=${interval.attrs.checked}`
    );
  }
  if (interval.id !== "mailsweep-xul-timer-interval") {
    throw new Error(`item id wrong: ${interval.id}`);
  }

  if ("checked" in popup.children[3].attrs) {
    throw new Error("unchecked menuitem must not carry the checked attribute");
  }
  const openers = fakeWindow.appMenuBody.children.filter(c => c.tag === "toolbarbutton");
  const view = fakeWindow.appMenuViews.children.find(c => c.id === "mailsweep-appmenu-view");
  if (openers.length !== 1 || !view) {
    throw new Error("app menu Tools must hold one button opening a subview");
  }
  let shown = null;
  openers[0].closest = () => ({ showSubView: id => (shown = id) });
  openers[0].listeners.command();
  if (shown !== view.id) {
    throw new Error("the button did not open the subview");
  }
  const buttons = view.children[0].children.filter(c => c.tag === "toolbarbutton");
  if (
    result.value.appMenuWindows !== 2 ||
    buttons.length !== 3 ||
    buttons[1].attrs.checked !== "true" ||
    "checked" in buttons[2].attrs
  ) {
    throw new Error("app-menu entries wrong");
  }

  // Click simulation: the command event must reach the extension listener.
  interval.listeners.command();
  if (dispatched.length !== 1 || dispatched[0] !== "toggle-timer-interval") {
    throw new Error(`command bridge broken: ${JSON.stringify(dispatched)}`);
  }

  // No popupshowing hook: it could bring the submenu back after the add-on
  // is disabled.
  if (fakeWindow.taskPopup.listeners.popupshowing) {
    throw new Error("no popupshowing listener may be installed on taskPopup");
  }

  // Unregistering the listener must null the dispatcher — a late click then
  // warns instead of throwing.
  FakeEventManager.instances.at(-1)?.unregister?.();
  interval.listeners.command();
  if (dispatched.length !== 1) {
    throw new Error("command fired after unregister — dispatcher not cleared");
  }

  // Disabling the extension removes the menus;
  // quitting the application leaves the windows alone.
  let removed = 0;
  fakeWindow.doc.querySelectorAll = () => [{ remove: () => removed++ }];
  instance.getAPI({ extension: {} }); // another page must not reset cleanup
  instance.onShutdown(true);
  if (removed !== 0) {
    throw new Error("cleanup ran at application shutdown");
  }
  instance.onShutdown(false);
  if (removed !== 1) {
    throw new Error("disable did not remove the menus");
  }
});

await check("injectToolsMenu(): failure modes are reported, never thrown", async () => {
  const sandbox = loadBoth(["LegacyPrefs", "MailSweep"]);
  const API = sandbox.MailSweep;
  const api = new API().getAPI({ extension: {} });

  // No window open → explicit error object.
  const noWin = await api.MailSweep.injectToolsMenu({
    rootLabel: "MailSweep",
    entries: [{ id: "a", label: "A", command: "a" }],
  });
  if (noWin.ok || !/no mail:3pane window/.test(noWin.error)) {
    throw new Error(`missing-window case misreported: ${JSON.stringify(noWin)}`);
  }

  // Window whose menubar has no Tools menu → error listing every id tried
  // and what actually exists.
  const menuLess = makeFakeWindow({ withoutToolsMenu: true });
  const menuLessWindow = { document: menuLess.doc };
  sandbox.Services.wm.getEnumerator = () => [menuLessWindow];
  sandbox.Services.wm.getMostRecentWindow = () => menuLessWindow;
  const noMenu = await api.MailSweep.injectToolsMenu({
    rootLabel: "MailSweep",
    entries: [],
  });
  if (noMenu.ok || !/Tools menu not found/.test(noMenu.error)) {
    throw new Error(`missing-menu case misreported: ${JSON.stringify(noMenu)}`);
  }
  if (!/tried: tasksMenu, menu_Tools/.test(noMenu.error)) {
    throw new Error(`failure trail must list the candidate ids: ${noMenu.error}`);
  }
  if (!/menu_File/.test(noMenu.error)) {
    throw new Error(`failure trail should list the existing menus: ${noMenu.error}`);
  }

  // Firefox-style fallback: a build that really does call its Tools menu
  // "menu_Tools" must still get the injection (candidate list in action).
  const legacy = makeFakeWindow({ legacyId: true });
  sandbox.Services.wm.getEnumerator = () => [legacy.window];
  sandbox.Services.wm.getMostRecentWindow = () => legacy.window;
  const legacyResult = await api.MailSweep.injectToolsMenu({
    rootLabel: "MailSweep",
    entries: [{ id: "a", label: "A", command: "a" }],
  });
  if (!legacyResult.ok || legacyResult.value.parent !== "menu_Tools") {
    throw new Error(
      `menu_Tools fallback broken: ${JSON.stringify(legacyResult)}`
    );
  }
  if (legacy.taskPopup.children[0]?.tag !== "menu") {
    throw new Error("fallback injection did not append the submenu");
  }

  // Invalid entry → named error, not a half-built menu.
  const badSpec = await api.MailSweep.injectToolsMenu({
    rootLabel: "MailSweep",
    entries: [{ id: "broken" }],
  });
  if (badSpec.ok || !/needs id, label, command/.test(badSpec.error)) {
    throw new Error(`invalid-entry case misreported: ${JSON.stringify(badSpec)}`);
  }
});

/* ---------------------------------------------------------------------- */
/* Sweep primitives against stub folders                                   */
/* ---------------------------------------------------------------------- */

const FLAGS = {
  Trash: 0x100, Sent: 0x200, SentMail: 0x200, Drafts: 0x400, Queue: 0x800,
  Inbox: 0x1000, Virtual: 0x20, Templates: 0x400000, Archive: 0x4000,
  Junk: 0x40000000, OfflineEvents: 0x8000,
};

const IMAP_DELETED = 0x200000;

/** A native folder stub that records every destructive call. */
function makeFolder(
  uri,
  { flags = 0, messages = 0, subFolders = [], type = "imap", markOnly = false, failAfter = Infinity, log }
) {
  let batches = 0;
  let remaining = Array.from({ length: messages }, (_, i) => ({
    messageKey: i + 1,
    flags: 0,
    QueryInterface() {
      return this;
    },
  }));
  const folder = {
    URI: uri,
    name: uri,
    flags,
    subFolders,
    expungedBytes: 10,
    server: { type, hostName: "host" },
    get messages() {
      let index = 0;
      const snapshot = remaining;
      return {
        hasMoreElements: () => index < snapshot.length,
        getNext: () => snapshot[index++],
      };
    },
    deleteMessages(headers, msgWindow, deleteStorage, isMove, listener, allowUndo) {
      log.push(["delete", uri, headers.length, msgWindow, deleteStorage, isMove, allowUndo]);
      if (++batches > failAfter) {
        listener.onStopCopy(1);
        return;
      }
      if (markOnly) {
        // IMAP "just mark it as deleted": the headers stay in the folder.
        headers.forEach(header => (header.flags |= IMAP_DELETED));
      } else {
        remaining = remaining.slice(headers.length);
      }
      listener.onStopCopy(0);
    },
    propagateDelete(sub) {
      log.push(["propagateDelete", sub.URI]);
    },
    emptyTrash(listener) {
      log.push(["emptyTrash", uri, !!listener]);
      listener?.OnStopRunningUrl(null, 0);
    },
    getTotalMessages: () => messages,
    compact(listener, msgWindow) {
      log.push(["compact", uri, msgWindow]);
      listener.OnStopRunningUrl(null, 0);
    },
    compactAll(listener, msgWindow, expunge) {
      log.push(["compactAll", uri, msgWindow, expunge]);
      listener.OnStopRunningUrl(null, 0);
    },
  };
  return folder;
}

function sweepApi(root, { offline = false } = {}) {
  const sandbox = loadBoth(["LegacyPrefs", "MailSweep"]);
  sandbox.Ci.nsMsgFolderFlags = FLAGS;
  sandbox.Ci.nsMsgMessageFlags = { IMAPDeleted: IMAP_DELETED };
  sandbox.Services.io = { offline };
  sandbox.Ci.nsITimer = { TYPE_ONE_SHOT: 0 };
  const folderManager = { get: () => root };
  return new sandbox.MailSweep().getAPI({ extension: { folderManager } }).MailSweep;
}

const assert = (condition, message) => {
  if (!condition) {
    throw new Error(message);
  }
};
const TARGET = { accountId: "a", path: "/" };

await check("emptyJunk(): deletes junk, keeps special and virtual folders", async () => {
  const log = [];
  const inbox = makeFolder("imap://h/Junk/old/Inbox", { flags: FLAGS.Inbox, log });
  const junk = makeFolder("imap://h/Junk", {
    flags: FLAGS.Junk,
    messages: 1500,
    subFolders: [
      makeFolder("imap://h/Junk/plain", { log }),
      makeFolder("imap://h/Junk/old", { subFolders: [inbox], log }),
    ],
    log,
  });
  const nested = makeFolder("imap://h/Junk/plain", { flags: FLAGS.Junk, messages: 5, log });
  const saved = makeFolder("imap://h/Saved", { flags: FLAGS.Junk | FLAGS.Virtual, messages: 5, log });
  const sent = makeFolder("imap://h/Sent", { flags: FLAGS.Junk | FLAGS.SentMail, messages: 5, log });
  const root = { server: junk.server, getFoldersWithFlags: () => [junk, nested, saved, sent] };
  root.rootFolder = root;

  const result = await sweepApi(root).emptyJunk(TARGET);
  assert(result.deleted === 1500, `deleted ${result.deleted}`);
  assert(result.ok && !result.error, "a kept folder is not an error");
  const deletes = log.filter(entry => entry[0] === "delete");
  assert(deletes.length === 2 && deletes.every(e => e[1] === junk.URI), "only Junk is emptied, in two batches");
  assert(deletes[0][3] === null && deletes[0][4] === true && deletes[0][6] === false, "native arguments");
  const removed = log.filter(e => e[0] === "propagateDelete").map(e => e[1]);
  assert(removed.length === 1 && removed[0] === "imap://h/Junk/plain", `removed ${removed}`);
  assert(result.skipped === 2, `skipped ${result.skipped}`);
});

await check("emptyJunk(): a Trash flagged as Junk is left alone", async () => {
  const log = [];
  const trash = makeFolder("imap://h/Trash", { flags: FLAGS.Junk | FLAGS.Trash, messages: 5, log });
  const root = { server: trash.server, getFoldersWithFlags: () => [trash] };
  root.rootFolder = root;

  const result = await sweepApi(root).emptyJunk(TARGET);
  assert(result.skipped === 1 && result.deleted === 0, `result ${JSON.stringify(result)}`);
  assert(!log.some(entry => entry[0] === "delete"), "nothing deleted");
});

await check("emptyJunk(): mark-as-deleted folders finish, and are not redone", async () => {
  const log = [];
  const junk = makeFolder("imap://h/Junk", { flags: FLAGS.Junk, messages: 2500, markOnly: true, log });
  const root = { server: junk.server, getFoldersWithFlags: () => [junk] };
  root.rootFolder = root;
  const api = sweepApi(root);

  const first = await api.emptyJunk(TARGET);
  assert(first.ok && first.deleted === 2500, `first ${JSON.stringify(first)}`);
  const second = await api.emptyJunk(TARGET);
  assert(second.ok && second.deleted === 0, `second ${JSON.stringify(second)}`);
});

await check("emptyJunk(): batches deleted before a failure are counted", async () => {
  const log = [];
  const junk = makeFolder("imap://h/Junk", { flags: FLAGS.Junk, messages: 2500, failAfter: 2, log });
  const root = { server: junk.server, getFoldersWithFlags: () => [junk] };
  root.rootFolder = root;

  const result = await sweepApi(root).emptyJunk(TARGET);
  assert(!result.ok && result.deleted === 2000, `result ${JSON.stringify(result)}`);
});

for (const [type, counted] of [["none", 4], ["imap", 0]]) {
  await check(`emptyJunk(): ${type} subfolder messages counted as ${counted}`, async () => {
    const log = [];
    const inbox = makeFolder("x://h/Junk/keep/Inbox", { flags: FLAGS.Inbox, type, log });
    const junk = makeFolder("x://h/Junk", {
      flags: FLAGS.Junk,
      type,
      subFolders: [
        makeFolder("x://h/Junk/sub", { messages: 4, type, log }),
        makeFolder("x://h/Junk/keep", { subFolders: [inbox], type, log }),
      ],
      log,
    });
    const root = { server: junk.server, getFoldersWithFlags: () => [junk] };
    root.rootFolder = root;
    const result = await sweepApi(root).emptyJunk(TARGET);
    assert(result.ok && result.skipped === 1, JSON.stringify(result));
    assert(result.deleted === counted, `deleted ${result.deleted}`);
  });
}

for (const [type, offline, waits] of [["imap", false, true], ["imap", true, false], ["none", false, false]]) {
  await check(`emptyTrash(): ${type}, offline=${offline}`, async () => {
    const log = [];
    const trash = makeFolder("x://h/Trash", { type, messages: 3, log });
    const root = { getFolderWithFlags: () => trash };
    root.rootFolder = root;
    const result = await sweepApi(root, { offline }).emptyTrash(TARGET);
    const queued = offline ? 3 : 0;
    assert(
      result.ok && result.deleted === 3 - queued && result.queued === queued,
      JSON.stringify(result)
    );
    assert(log.length === 1 && log[0][2] === waits, `listener passed: ${JSON.stringify(log)}`);
  });
}

await check("compact(): each native call is made exactly once", async () => {
  const log = [];
  const folder = makeFolder("imap://h/F", { log });
  const api = sweepApi(folder);
  assert((await api.compact(TARGET)).ok, "single folder");
  folder.isServer = true;
  assert((await api.compact(TARGET)).ok, "account");
  assert(
    JSON.stringify(log) === JSON.stringify([["compact", folder.URI, null], ["compactAll", folder.URI, null, false]]),
    JSON.stringify(log)
  );
});

await check("compact(): a throwing native call is not retried with other arguments", async () => {
  const folder = makeFolder("imap://h/F", { log: [] });
  let calls = 0;
  folder.compact = () => {
    calls++;
    throw new Error("busy");
  };
  const result = await sweepApi(folder).compact(TARGET);
  assert(!result.ok && calls === 1, `ok=${result.ok} calls=${calls}`);
});

await check("a folder with an unfinished operation is left alone", async () => {
  const folder = makeFolder("imap://h/F", { log: [] });
  let calls = 0;
  folder.compact = () => void calls++; // never notifies the listener
  const api = sweepApi(folder);
  api.compact(TARGET); // stays pending, like an operation past its watchdog
  const second = await api.compact(TARGET);
  assert(!second.ok && /still running/.test(second.error) && calls === 1, JSON.stringify(second));
});

if (failures) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log("\nALL EXPERIMENT SCOPE TESTS PASSED");
