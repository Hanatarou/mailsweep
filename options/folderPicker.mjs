/**
 * MailSweep — <mail-folder-picker> custom element (options page)
 * ---------------------------------------------
 * A folder tree dropdown for picking compact targets.
 *
 * Deliberately different from the original's picker:
 *   - LAZY loading. The original walked every account's full folder tree on
 *     page load (one API round-trip per folder); with a dozen deep IMAP
 *     trees that stalled the options page for seconds. Here level 0 (the
 *     accounts) loads once, and every level below expands on click — a page
 *     open costs one accounts.list() + N visible rows, nothing more.
 *   - Leaf detection is lazy too: an expander that loads zero children
 *     quietly removes itself, so genuinely empty folders don't offer a
 *     pointless arrow.
 *   - Click-outside closes the panel; Escape closes and returns focus.
 */

import { getMessage } from "../modules/i18n.mjs";
import { listAccounts, LOG_PREFIX } from "../modules/shared.mjs";

class MailFolderPicker extends HTMLElement {
  #selectedFolderId = "";
  #selectedRow = null;
  #open = false;
  #outsideCloser = null;

  /** Currently selected folder id ("" when nothing picked). */
  get selectedFolderId() {
    return this.#selectedFolderId;
  }

  set selectedFolderId(value) {
    this.#selectedFolderId = value ?? "";
    for (const row of this.panel.querySelectorAll("[aria-selected='true']")) {
      row.removeAttribute("aria-selected");
    }
    this.#selectedRow =
      this.panel.querySelector(`[data-folder-id='${CSS.escape(value)}']`) ?? null;
    this.#selectedRow?.setAttribute("aria-selected", "true");
    this.placeholder.textContent = this.#selectedRow
      ? this.#selectedRow.dataset.path || this.#selectedRow.dataset.name
      : (this.getAttribute("aria-placeholder") ?? "");
  }

  connectedCallback() {
    // Runs again if the element is moved: attachShadow only works once.
    if (!this.shadowRoot) {
      this.#selectedFolderId = this.getAttribute("selectedFolderId") ?? "";
      const shadow = this.attachShadow({ mode: "open" });
      shadow.append(style(), buildStructure(this));
    }

    this.#outsideCloser ??= event => {
      if (this.#open && !event.composedPath().includes(this)) {
        this.closePanel();
      }
    };
    document.addEventListener("click", this.#outsideCloser, true);
  }

  disconnectedCallback() {
    document.removeEventListener("click", this.#outsideCloser, true);
  }

  togglePanel() {
    if (this.isOpen()) {
      this.closePanel();
    } else {
      this.openPanel();
    }
  }

  /** True while the dropdown panel is visible (also usable from outside). */
  isOpen() {
    return this.#open;
  }

  openPanel() {
    this.#open = true;
    this.panel.style.display = "block";
    this.wrapper.setAttribute("aria-expanded", "true");
    this.icon.textContent = "▲";
  }

  closePanel() {
    this.#open = false;
    this.panel.style.display = "none";
    this.wrapper.setAttribute("aria-expanded", "false");
    this.icon.textContent = "▼";
  }

  handleRowClick(row) {
    this.selectedFolderId = row.dataset.folderId;
    this.dispatchEvent(new CustomEvent("change", { bubbles: true }));
    this.closePanel();
  }

  get wrapper() {
    return this.shadowRoot.querySelector(".wrapper");
  }
  get placeholder() {
    return this.shadowRoot.querySelector(".placeholder");
  }
  get icon() {
    return this.shadowRoot.querySelector(".icon");
  }
  get panel() {
    return this.shadowRoot.querySelector(".panel");
  }
}

/* ---------------------------------------------------------------------- */

function style() {
  const element = document.createElement("style");
  element.textContent = `
    :host {
      display: block;
      width: 100%;
      font-size: 1rem;
    }
    .wrapper {
      border: 1px solid var(--ms-border, color-mix(in srgb, var(--background-color-box) 93%, currentColor));
      border-radius: 6px;
      padding: 6px 10px;
      display: flex;
      flex-direction: row;
      align-items: center;
      cursor: pointer;
      user-select: none;
      background: var(--background-color-box);
    }
    .wrapper:focus-visible {
      outline: 2px solid var(--color-accent, #2563eb);
      outline-offset: 1px;
    }
    .placeholder {
      flex: 1;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .icon {
      margin-left: 8px;
      color: inherit;
      opacity: 0.7;
    }
    .panel {
      display: none;
      position: absolute;
      top: 100%;
      left: 0;
      width: 100%;
      max-height: 320px;
      overflow: auto;
      z-index: 20;
      border: 1px solid var(--ms-border, color-mix(in srgb, var(--background-color-box) 93%, currentColor));
      border-radius: 6px;
      background: var(--background-color-box);
      box-shadow: 0 4px 14px rgba(0, 0, 0, 0.25);
      padding: 4px;
      box-sizing: border-box;
    }
    .tree, .tree ul {
      list-style: none;
      margin: 0;
      padding: 0;
    }
    .row {
      display: flex;
      align-items: center;
      padding: 4px 6px;
      border-radius: 4px;
      cursor: pointer;
      user-select: none;
    }
    .row:focus-visible {
      outline: 2px solid var(--color-accent, #2563eb);
      outline-offset: -2px;
    }
    .row:hover {
      background: color-mix(in srgb, var(--background-color-box, Canvas) 85%, currentColor);
    }
    .row[aria-selected="true"] {
      background: color-mix(in srgb, var(--color-accent, #2563eb) 25%, transparent);
    }
    .row .label {
      flex: 1;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .row.level-0 .label {
      font-weight: 600;
    }
    .expander {
      width: 18px;
      flex: none;
      text-align: center;
      opacity: 0.65;
      border: none;
      background: none;
      color: inherit;
      font: inherit;
      cursor: pointer;
      padding: 0;
    }
    .expander.leaf {
      visibility: hidden;
    }
    .children {
      display: none;
    }
    .children.open {
      display: block;
    }
    .loading {
      opacity: 0.6;
      padding: 4px 6px 4px 24px;
      font-style: italic;
    }
  `;
  return element;
}

function buildStructure(picker) {
  const wrapper = document.createElement("div");
  wrapper.className = "wrapper";
  wrapper.tabIndex = 0;
  wrapper.setAttribute("role", "combobox");
  wrapper.setAttribute("aria-expanded", "false");

  const placeholder = document.createElement("span");
  placeholder.className = "placeholder";
  placeholder.textContent = picker.getAttribute("aria-placeholder") ?? "";

  const icon = document.createElement("span");
  icon.className = "icon";
  icon.textContent = "▼";

  wrapper.append(placeholder, icon);
  wrapper.addEventListener("click", () => picker.togglePanel());
  wrapper.addEventListener("keydown", event => {
    if (["Enter", " ", "ArrowDown"].includes(event.key)) {
      event.preventDefault();
      picker.openPanel();
      picker.panel.querySelector(".row")?.focus();
    } else if (event.key === "Escape" && picker.isOpen()) {
      picker.closePanel();
    }
  });

  const panel = document.createElement("div");
  panel.className = "panel";
  const tree = document.createElement("ul");
  tree.className = "tree";
  panel.append(tree);
  panel.addEventListener("keydown", event => handleTreeKey(picker, event));

  const host = document.createElement("div");
  host.style.position = "relative";
  host.append(wrapper, panel);

  loadTopLevel(picker, tree);

  return host;
}

/** Arrows move and expand/collapse, Enter selects, Escape closes. */
function handleTreeKey(picker, event) {
  const row = event.target.closest(".row");
  const keys = ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Enter", " ", "Escape"];
  if (!row || !keys.includes(event.key)) {
    return;
  }
  event.preventDefault();

  if (event.key === "ArrowUp" || event.key === "ArrowDown") {
    // Rows inside collapsed branches have no layout box.
    const rows = [...picker.panel.querySelectorAll(".row")].filter(
      item => item.getClientRects().length
    );
    rows[rows.indexOf(row) + (event.key === "ArrowDown" ? 1 : -1)]?.focus();
  } else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
    const open = row.parentElement.querySelector(".children").classList.contains("open");
    if (open === (event.key === "ArrowLeft")) {
      row.querySelector(".expander").click();
    }
  } else {
    if (event.key === "Escape") {
      picker.closePanel();
    } else {
      picker.handleRowClick(row);
    }
    picker.wrapper.focus();
  }
}

/** Level 0: the accounts. Always loaded up front. */
async function loadTopLevel(picker, tree) {
  try {
    const accounts = await listAccounts();
    for (const account of accounts) {
      tree.append(
        buildRow(picker, {
          folderId: account.rootFolder.id,
          name: account.name,
          path: account.name,
          level: 0,
        })
      );
    }
  } catch (ex) {
    console.error(LOG_PREFIX, "Folder picker could not list accounts:", ex);
    const failed = document.createElement("li");
    failed.className = "loading";
    failed.textContent = getMessage("loadError");
    tree.append(failed);
  }
}

/**
 * Build one selectable row. Rows are expandable until a lazy load proves
 * otherwise (a folder with zero subfolders loses its expander).
 */
function buildRow(picker, { folderId, name, path, level }) {
  const li = document.createElement("li");

  const row = document.createElement("div");
  row.className = `row level-${level}`;
  row.dataset.folderId = folderId;
  row.dataset.name = name;
  row.dataset.path = path;
  row.dataset.level = String(level);
  row.setAttribute("role", "option");
  row.tabIndex = -1;

  const expander = document.createElement("button");
  expander.className = "expander";
  expander.type = "button";
  expander.tabIndex = -1; // keyboard users expand with the arrow keys
  expander.textContent = "▸";
  expander.addEventListener("click", event => {
    event.stopPropagation();
    toggleChildren(picker, li, row, expander);
  });

  const label = document.createElement("span");
  label.className = "label";
  label.textContent = name;

  row.append(expander, label);
  row.addEventListener("click", () => picker.handleRowClick(row));
  li.append(row);

  const children = document.createElement("ul");
  children.className = "children";
  li.append(children);

  return li;
}

/**
 * Expand/collapse one row's children, loading them on first expand. When
 * the folder turns out to be a leaf, the expander hides itself for good.
 */
async function toggleChildren(picker, li, row, expander) {
  const children = li.querySelector(".children");
  if (children.classList.contains("open")) {
    children.classList.remove("open");
    expander.textContent = "▸";
    return;
  }

  if (children.dataset.loading) {
    return;
  }

  if (!children.dataset.loaded) {
    children.dataset.loading = "true";
    const loading = document.createElement("li");
    loading.className = "loading";
    loading.textContent = "…";
    children.append(loading);

    let entries = [];
    try {
      const folders = await browser.folders.getSubFolders(row.dataset.folderId, false);
      entries = folders.map(folder => ({
        folderId: folder.id,
        name: folder.name,
        path: `${row.dataset.path} / ${folder.name}`,
        level: Number(row.dataset.level) + 1,
      }));
    } catch (ex) {
      console.error(
        LOG_PREFIX,
        `Folder picker could not list children of "${row.dataset.name}":`,
        ex
      );
      loading.remove();
      delete children.dataset.loading;
      return;
    }

    loading.remove();
    delete children.dataset.loading;

    if (!entries.length) {
      // Leaf: no arrow, nothing to expand, ever.
      expander.classList.add("leaf");
      children.dataset.loaded = "true";
      return;
    }
    for (const entry of entries) {
      children.append(buildRow(picker, entry));
    }
    children.dataset.loaded = "true";
  }

  children.classList.add("open");
  expander.textContent = "▾";
}

/** Register once per document (options page may import this twice). */
export function registerMailFolderPicker() {
  if (!customElements.get("mail-folder-picker")) {
    customElements.define("mail-folder-picker", MailFolderPicker);
  }
}
