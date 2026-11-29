/**
 * MailSweep — release readiness test (no Thunderbird needed)
 * ---------------------------------------------
 * The packaging-level invariants the behaviour tests cannot see:
 *
 *   1. manifest version ↔ CHANGELOG latest section (one source of truth
 *      drifts and releases ship with the wrong stamp);
 *   2. every icon the manifest references exists and is a real PNG;
 *   3. every file the manifest references (options page, experiment
 *      schema/implementation) exists in the tree;
 *   4. locale parity: all 15 locales expose exactly the en-US key set;
 *   5. every i18n key referenced from source (getMessage("…") /
 *      __MSG_…__) is defined in en-US — a missing key would render as the
 *      raw key name in the UI.
 *
 * Run with:  node test/release.test.mjs
 */

import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const readJSON = rel => JSON.parse(readFileSync(path.join(ROOT, rel), "utf-8"));

/* 1. version stamp consistency ------------------------------------------ */

const manifest = readJSON("manifest.json");
assert.equal(manifest.version, "1.0.0", "manifest version is the release stamp");

const changelog = readFileSync(path.join(ROOT, "CHANGELOG.md"), "utf-8");
assert.match(
  changelog,
  /^## 1\.0\.0 — initial release/m,
  "CHANGELOG opens with the 1.0.0 initial-release section"
);
assert.ok(
  !/^## 1\.[1-9]/m.test(changelog),
  "no version sections above 1.0.0"
);
const readme = readFileSync(path.join(ROOT, "README.md"), "utf-8");
for (const shortcut of ["Ctrl+Shift+X", "Ctrl+Alt+M"]) {
  assert.ok(readme.includes(shortcut), `README documents the ${shortcut} shortcut`);
}
for (const command of Object.keys(manifest.commands)) {
  assert.ok(
    readme.includes(`\`${manifest.commands[command].suggested_key.default}\``),
    `README documents the default key of command "${command}"`
  );
}

/* 2. icons -------------------------------------------------------------- */

for (const [size, rel] of Object.entries(manifest.icons)) {
  const full = path.join(ROOT, rel);
  assert.ok(existsSync(full), `manifest icon ${size}px exists: ${rel}`);
  const head = readFileSync(full).subarray(0, 8);
  assert.ok(
    head[0] === 0x89 && head.toString("ascii", 1, 4) === "PNG",
    `manifest icon ${rel} is a real PNG`
  );
  assert.ok(statSync(full).size > 100, `manifest icon ${rel} is not empty`);
}
for (const [size, rel] of Object.entries(manifest.browser_action.default_icon)) {
  assert.ok(
    existsSync(path.join(ROOT, rel)),
    `browser_action icon ${size}px exists: ${rel}`
  );
}

/* 3. manifest-referenced files ------------------------------------------ */

for (const rel of [
  manifest.options_ui.page,
  ...Object.values(manifest.experiment_apis).flatMap(api => [api.schema, api.parent.script]),
  ...manifest.background.scripts,
]) {
  assert.ok(
    existsSync(path.join(ROOT, rel)),
    `manifest-referenced file exists: ${rel}`
  );
}

/* 4. locale parity ------------------------------------------------------ */

const localesDir = path.join(ROOT, "_locales");
const locales = readdirSync(localesDir).filter(name =>
  existsSync(path.join(localesDir, name, "messages.json"))
);
assert.equal(locales.length, 15, "exactly 15 locales ship");
const enUS = readJSON("_locales/en-US/messages.json");
for (const locale of locales) {
  const keys = Object.keys(readJSON(`_locales/${locale}/messages.json`));
  assert.deepEqual(
    [...keys].sort(),
    [...Object.keys(enUS)].sort(),
    `locale ${locale} exposes exactly the en-US key set`
  );
}

/* 5. referenced i18n keys are defined ----------------------------------- */

const sourceFiles = [];
for (const dir of ["modules", "options", "api"]) {
  const walk = abs => {
    for (const entry of readdirSync(abs, { withFileTypes: true })) {
      const full = path.join(abs, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (/\.(js|mjs|html)$/.test(entry.name)) {
        sourceFiles.push(full);
      }
    }
  };
  walk(path.join(ROOT, dir));
}
sourceFiles.push(
  path.join(ROOT, "background.js"),
  path.join(ROOT, "manifest.json"),
  path.join(ROOT, "options", "options.html")
);

const defined = new Set(Object.keys(enUS));
const referenced = new Set();
for (const file of sourceFiles) {
  const text = readFileSync(file, "utf-8");
  for (const match of text.matchAll(/__MSG_([A-Za-z0-9_]+)__/g)) {
    referenced.add(match[1]);
  }
  // First-argument literals only — conditional arguments (getMessage(value ?
  // "yes" : "no")) compare VALUES, not locale keys; the conservative
  // quoted-literal usage check lives in scripts/locale_audit.py instead.
  for (const match of text.matchAll(/getMessage\(\s*["']([A-Za-z0-9_]+)["']/g)) {
    referenced.add(match[1]);
  }
}
for (const key of referenced) {
  assert.ok(
    defined.has(key),
    `i18n key "${key}" referenced in source is defined in en-US`
  );
}

console.log("RELEASE TESTS PASSED "
  + `(version 1.0.0 consistent; ${locales.length} locales; `
  + `${referenced.size} i18n keys referenced; all manifest files present)`);
