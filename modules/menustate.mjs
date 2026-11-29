/**
 * MailSweep — menu integration state (shared slot)
 * ---------------------------------------------
 * menus.mjs publishes what actually happened to every menu layer; the
 * diagnostics report reads it back. A tiny module of its own on purpose:
 * menus.mjs and diagnostics.mjs must not import each other (copy/report
 * helpers live below menus, report building needs menu state), and a cycle
 * between two working modules is a code smell even when ES module hoisting
 * makes it safe.
 *
 * Shape of the published state:
 *   {
 *     folderPane:  { created: boolean, refused: string[] },
 *     xulToolsMenu: { ok: true, value: { inserted, parent } }
 *                 | { ok: false, error: string }
 *                 | null,   // never attempted (before first registerMenus)
 *   }
 */

let state = null;

/**
 * @param {object} next - the state object as published by menus.mjs
 */
export function setMenuState(next) {
  state = next;
}

/**
 * @returns {object|null} the last published menu state (null = not yet)
 */
export function getMenuState() {
  return state;
}
