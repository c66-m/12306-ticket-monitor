/* Static contracts that complement renderer-audit.py. These catch the
   regressions Apple review found: glass stacking, missing system fallbacks,
   keyboard-only rows, icon-font leftovers, and embedded-settings wiring. */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repo = path.resolve(root, "..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");

const css = read("style.css");
const miniCss = read("mini.css");
const index = read("index.html");
const mini = read("mini.html");
const miniJs = read("mini.js");
const monitor = read("pages/monitor.js");
const grab = read("pages/grab.js");
const pax = read("pages/pax.js");
const errlog = read("pages/errlog.js");
const history = read("pages/history.js");
const modal = read("components/modal.js");
const menu = read("components/dd.js");
const station = read("components/station.js");
const saleQuery = read("components/sale-query.js");
const appearance = read("components/appearance.js");
const material = read("components/material.js");
const settings = read("pages/settings.js");
const app = read("app.js");
const electronMain = fs.readFileSync(path.join(repo, "electron/main.js"), "utf8");
const preload = fs.readFileSync(path.join(repo, "electron/preload.js"), "utf8");

// Electron boundary: local-only navigation, no popups or unrequested browser
// permissions, and CSP in both renderer entry pages.
assert.ok(
  index.includes('http-equiv="Content-Security-Policy"')
    && mini.includes('http-equiv="Content-Security-Policy"')
    && index.includes("script-src 'self'")
    && mini.includes("script-src 'self'")
    && !index.includes("unsafe-eval")
    && !mini.includes("unsafe-eval"),
  "renderer pages need a restrictive CSP without script eval",
);
assert.ok(
  electronMain.includes('setWindowOpenHandler(() => ({ action: "deny" }))')
    && electronMain.includes('contents.on("will-navigate"')
    && electronMain.includes('contents.on("will-redirect"')
    && electronMain.includes("setPermissionRequestHandler")
    && electronMain.includes("setPermissionCheckHandler")
    && electronMain.includes("function isTrustedSender")
    && electronMain.includes("hardenWebContents(win.webContents)")
    && electronMain.includes("hardenWebContents(mini.webContents)"),
  "Electron must deny popups, foreign navigation, browser permissions, and untrusted IPC senders",
);
assert.ok(
  /webPreferences:\s*\{[\s\S]*?contextIsolation:\s*true[\s\S]*?nodeIntegration:\s*false/.test(electronMain),
  "Electron windows must keep context isolation on and Node integration off",
);
assert.ok(
  (electronMain.match(/spellcheck:\s*false/g) || []).length >= 2
    && electronMain.includes('appendSwitch("disable-background-networking")')
    && electronMain.includes('appendSwitch("disable-component-update")'),
  "Electron windows must disable unused spellchecker and background services",
);
assert.ok(
  app.includes("_grabOffPageTicks >= 5")
    && grab.includes('registerPage("grab", renderGrab, () => refreshGrab())'),
  "grab polling must stay at 1s only while visible and refresh immediately on entry",
);

// Material hierarchy.
assert.match(css, /\.main\s*\{[\s\S]*?background:\s*rgba\(var\(--glass-rgb\),\s*var\(--panel-alpha\)\)/);
assert.match(css, /\.main\s*\{[\s\S]*?backdrop-filter:\s*blur\(var\(--blur,\s*30px\)\)/);
assert.match(css, /\.card\s*\{[\s\S]*?background:\s*var\(--bg-cell\)/);
assert.match(css, /\.card\s*\{[\s\S]*?backdrop-filter:\s*blur\(var\(--blur,\s*30px\)\)/);
assert.match(css, /\.logbar\s*\{[\s\S]*?backdrop-filter:\s*blur\(var\(--blur,\s*30px\)\)/);
assert.match(css, /\.settings-nav\s*\{[\s\S]*?backdrop-filter:\s*blur\(var\(--blur,\s*30px\)\)/);
assert.match(miniCss, /\.mini-panel\s*\{[\s\S]*?backdrop-filter:\s*blur\(var\(--blur,\s*30px\)\)/);
assert.match(css, /\.glass\s*\{[\s\S]*?backdrop-filter:\s*blur/);
assert.ok(
  css.includes("--glass-rgb: 255, 255, 255")
    && css.includes("--bg-cell: rgba(var(--glass-rgb), var(--surface-alpha))")
    && !css.includes("saturate(")
    && !css.includes('data-wall="flat-sunset"')
    && !css.includes('data-wall="flat-green"'),
  "glass surfaces must be neutral white without chromatic presets or saturation filters",
);
assert.ok(css.includes('[data-reduced-transparency="true"]') && css.includes("prefers-reduced-transparency"));
assert.ok(
  css.includes(".glass, .topbar, .sidebar, .main, .card, .logbar, .statbar, .settings-nav")
  && css.includes(":where(.glass, .topbar, .sidebar, .main, .card, .logbar, .statbar, .settings-nav"),
  "reduced transparency must make every frosted surface and nested panel opaque",
);
assert.ok(css.includes('[data-high-contrast="true"]') && css.includes("prefers-contrast: more"));
assert.ok(css.includes("forced-colors: active"));

// System-first settings and native desktop conventions.
assert.ok(
  index.includes('id="btnSettings"')
    && index.includes('class="nav-item sidebar-settings"')
    && index.includes('data-icon="settings"')
    && index.includes('aria-keyshortcuts="Control+,"'),
  "settings must have a persistent sidebar entry",
);
assert.ok(
  /function openSettingsEntry\(\)\s*\{\s*goto\("settings"\);\s*\}/.test(app)
    && app.includes("window.openSettingsPage = openSettingsEntry")
    && !app.includes("bridge.settingsOpen"),
  "the sidebar entry and shortcut must switch to the embedded settings page",
);
assert.ok(!/id="aTheme"|id="aStyle"|id="aAccent"/.test(settings), "appearance must not reintroduce manual theme/style/accent toggles");
assert.ok(
  settings.includes('["image", "旅途壁纸"]')
    && settings.includes('["flat", "透明白"]')
    && settings.includes('["custom", "自定义"]')
    && !settings.includes("flat-sunset")
    && !settings.includes("flat-green"),
  "wallpaper choices must stay neutral and expose a transparent-white preset",
);
assert.ok(
  appearance.includes("function safeWallpaper")
    && appearance.includes('document.body.style.setProperty("--wall-img", "url(" + JSON.stringify(a.custom) + ")")')
    && settings.includes('!String(a.custom).startsWith("data:") ? a.custom : ""'),
  "custom wallpaper URLs must be sanitized, safely quoted in CSS, and never echoed as multimegabyte data URLs",
);
assert.ok(
  !fs.existsSync(path.join(root, "settings.html"))
    && !fs.existsSync(path.join(root, "settings-window.css"))
    && !fs.existsSync(path.join(root, "settings-window.js")),
  "the retired standalone settings window assets must be removed",
);
assert.ok(electronMain.includes("Menu.setApplicationMenu") && electronMain.includes('accelerator: "CmdOrCtrl+,"'));
assert.ok(
  electronMain.includes("function openSettingsPage()")
    && electronMain.includes('window.openSettingsPage && window.openSettingsPage()')
    && /ipcMain\.handle\("settings-open",\s*\(e\)\s*=>\s*\{\s*requireTrustedSender\(e\);\s*return openSettingsPage\(\);\s*\}\)/.test(electronMain)
    && electronMain.includes('click: () => openSettingsPage()')
    && !electronMain.includes("settingsWin")
    && !electronMain.includes("openSettingsWindow")
    && !electronMain.includes("settings.html"),
  "applications menus, shortcuts, and compatibility IPC must navigate the main window",
);
assert.ok(
  !electronMain.includes("getAccentColor")
    && !electronMain.includes("accent-color-changed")
    && !electronMain.includes("accent: systemAccent"),
  "native shells must not forward the Windows accent colour into the product UI",
);
assert.ok(electronMain.includes("窗口置顶") && electronMain.includes("最大化或还原") && electronMain.includes("打开抢票小窗"));
assert.ok(
  appearance.includes("applySystemAccent")
    && appearance.includes("applySystemAccent(rt)")
    && appearance.includes("logOpen: false")
    && appearance.includes("transparency: 32")
    && appearance.includes("blur: 30")
    && appearance.includes("wallPos: \"center\"")
    && appearance.includes("radius: 22")
    && appearance.includes("sheen: 50")
    && appearance.includes("x12306:appearancechange")
    && material.includes("FIXED_UI_RADIUS = 22")
    && material.includes("FIXED_GLASS_SHEEN = 50"),
  "appearance must persist glass and wallpaper controls while geometry and highlight stay fixed",
);
assert.ok(
  miniJs.includes("applyMaterialTokens(rt, material)")
    && miniJs.includes("applySystemAccent(rt)")
    && miniJs.includes("bridge.appearArgs"),
  "the compact window must inherit the neutral white material and fixed blue accent palette",
);
assert.ok(
  settings.includes('RANGE_ROW("aTransparency", "背景透明度", 0, 100')
    && settings.includes('RANGE_ROW("aBlur", "磨砂强度"')
    && settings.includes('id="aWallPos"')
    && !settings.includes("aWallVeil")
    && !settings.includes("背景柔化")
    && settings.includes('bindMaterialRange("aTransparency"')
    && settings.includes('bindMaterialRange("aBlur"')
    && !settings.includes('id="aRadius"')
    && !settings.includes('id="aSheen"')
    && settings.includes('aria-valuetext="'),
  "settings must expose live wallpaper and glass controls without fixed geometry/highlight controls",
);
assert.ok(preload.includes("settingsOpen") && preload.includes("sysAppearance"));
assert.ok(preload.includes("storageInfo") && preload.includes("storageChoose"), "desktop storage controls need a narrow IPC bridge");
assert.ok(
  settings.includes('id="storagePath"')
    && settings.includes('id="storageChoose"')
    && settings.includes("api.storageInfo")
    && settings.includes("api.storageChoose")
    && !settings.includes("%APPDATA%"),
  "system settings must show the live data path and expose a real location picker",
);
assert.ok(preload.includes("onWinPin"));

// Keyboard and modal contracts.
assert.ok(monitor.includes('tabindex="0"') && monitor.includes('class="icon-btn tk-more"'));
assert.ok(monitor.includes('e.key === "ContextMenu"') && monitor.includes('(e.key === "F10" && e.shiftKey)'));
assert.ok(monitor.includes('role="combobox"') && monitor.includes("aria-activedescendant") && monitor.includes('role="listbox"'));
assert.ok(monitor.includes("e.key === \"ArrowDown\"") && monitor.includes("e.key === \"End\""));
assert.ok(menu.includes('type="button" class="item') && menu.includes('event.key === "ArrowDown"') && menu.includes('event.key === "Escape"'));
assert.ok(modal.includes('aria-labelledby') && modal.includes('aria-describedby') && modal.includes("modal.tabIndex = -1"));
assert.ok(modal.includes("blocked.inert = true") && modal.includes("data-modal-close"));
assert.ok(modal.includes("modal.scrollTop = 0") && modal.includes("modal.scrollLeft = 0"), "reused modal must reset scroll on open");
assert.ok(station.includes('role="combobox"') && station.includes('role="listbox"') && station.includes('role="option"'));
assert.ok(station.includes("aria-activedescendant") && station.includes('e.key === "ArrowDown"') && station.includes('e.key === "Enter"') && station.includes('e.key === "Escape"'));
assert.ok(
  station.includes('qf: "出发站"')
  && station.includes('qt: "到达站"')
  && station.includes('sFrom: "出发站"')
  && station.includes('sTo: "到达站"')
  && station.includes('gmid: "中转站（留空 = 官方自动推荐）"')
  && station.includes("EXTERNALLY_LABELLED_STATIONS"),
  "station combobox names must distinguish origin/destination and preserve visible label copy",
);
assert.ok(grab.includes('role="tablist"') && grab.includes('role="tabpanel"') && grab.includes('aria-selected') && grab.includes('aria-controls'));
assert.ok(grab.includes('e.key === "ArrowLeft"') && grab.includes('e.key === "ArrowRight"'));
assert.ok(
  !grab.includes('class="result-tab')
    && !grab.includes('data-result="direct"')
    && !grab.includes('data-result="transfer"')
    && !grab.includes('id="grab-tab-transfer"')
    && (grab.match(/class="grab-result-section"/g) || []).length === 2
    && grab.includes('class="route-kind direct">直达')
    && grab.includes('class="route-kind transfer">中转')
    && grab.includes('class="stored-fill">直接填入'),
  "direct and transfer results must stay stacked in one workspace, labelled per train/leg, with stored-task filling",
);
assert.ok(grab.includes('class="mt-train-pick"') && grab.includes('aria-pressed="') && grab.includes('<button type="button" class="seat '));
assert.ok(grab.includes('id="gPax" class="pax-grid" role="group" aria-labelledby="gPaxLabel"'), "grab passenger checkboxes need group semantics");
assert.ok(
  monitor.includes('id="fSeats" role="group" aria-labelledby="fSeatsLabel"')
  && monitor.includes('id="fPax" role="group" aria-labelledby="fPaxLabel"')
  && monitor.includes('role="group" aria-labelledby="fAutoLabel"'),
  "monitor checkbox groups need accessible group labels",
);
assert.ok(
  grab.includes("underlying.inert = true")
  && grab.includes('underlying.setAttribute("aria-hidden", "true")')
  && grab.includes('aria-labelledby="storedPickTitle"')
  && grab.includes('e.key === "Escape"')
  && grab.includes('e.key !== "Tab"')
  && grab.includes("prevFocus && prevFocus.focus"),
  "stored-task picker must own focus, Tab, Escape, inert state, and focus restoration",
);
assert.ok(errlog.includes('<button class="s pl-item"') && errlog.includes('aria-expanded="false"') && errlog.includes('.setAttribute("aria-expanded"'));
assert.ok(!history.includes("font-size:11px") && !history.includes("opacity:.72") && !errlog.includes("font-size:11px"));

// Every visible form control has a programmatic name. Native labels cover the
// text/select/date controls; wrapped labels cover checkboxes and aria-labelledby
// covers dynamically generated setting rows.
for (const id of ["gName", "gDate", "gDateTo", "gTrains", "gStart", "gRemind", "gWarm", "gPoll"]) {
  assert.ok(grab.includes('<label for="' + id + '">'), "grab label missing for " + id);
}
assert.ok(grab.includes('class="gpax-purpose" aria-label='), "passenger purpose select needs a per-row accessible name");
for (const id of ["fTrains", "fD1", "fD2", "fPri", "fPrio", "fPurpose"]) {
  assert.ok(monitor.includes('<label for="' + id + '">'), "monitor label missing for " + id);
}
assert.ok(monitor.includes('id="mQDate" aria-label='), "monitor date query needs an accessible name");
for (const id of ["pName", "pKind", "pIdType", "pIdNo", "pMobile"]) {
  assert.ok(pax.includes('<label for="' + id + '">'), "passenger label missing for " + id);
}
assert.ok(
  pax.includes('["adult", "成人"], ["student", "学生"], ["child", "儿童"]')
    && pax.includes("type_name: kindLabels[kind]")
    && pax.includes("id_type_code = row.id_type"),
  "passenger type must round-trip through edit, save, and official sync",
);
assert.ok(saleQuery.includes('<label for="sDays">'), "sale query range needs a label");
assert.ok(station.includes("id=\"station-input-' + id"), "station combobox needs a stable label target");
assert.ok(settings.includes("aria-labelledby=\"' + labelId + '\"") && settings.includes('<label for="aWallUrl">'), "settings controls need programmatic labels");
assert.ok(
  settings.includes('RANGE_ROW("sPoll", "轮询间隔", 1, 60, 1')
    && settings.includes("轮询间隔需 1–60 秒")
    && !settings.includes("sOrderMode")
    && !settings.includes("HTTP 旧模式"),
  "the global poll range must stay 1–60 seconds and the retired HTTP choice must be absent",
);

// Readability and responsive rules.
assert.match(css, /font-size:\s*max\(12px,\s*0\.78rem\)/);
assert.ok(css.includes("grid-template-columns: minmax(0, 1fr)") && css.includes("max-width: 1080px"));
assert.ok(css.includes(".trip-route") && css.includes(".trip-date"), "narrow train query bar must split into readable rows");
assert.ok(css.includes(".logbar.collapsed .logs") && css.includes(".logbar-toggle"));
assert.ok(
  /\.modal-footer-actions\s*\{[^}]*position:\s*relative/s.test(css)
    && /\.modal-footer-actions\s*\{[\s\S]*?border-radius:\s*inherit[\s\S]*?border-top-right-radius:\s*0/s.test(css)
    && !css.includes(".modal-sticky-actions"),
  "dialog actions must sit at the end of the form and inherit its rounded lower corners",
);
assert.ok(
  /\.modal-head\s*\{[\s\S]*?position:\s*sticky[\s\S]*?background:\s*#ffffff/.test(css)
    && css.includes(".modal-head-actions .modal-close") && css.includes("position: static")
    && /\.modal\.has-modal-head\s*\{\s*padding-top:\s*0;\s*\}/.test(css)
    && /\.modal-head\s*\{[\s\S]*?border-radius:\s*inherit[\s\S]*?border-bottom-left-radius:\s*0/.test(css)
    && css.includes(".modal.has-modal-footer { padding-bottom: 0; }"),
  "all marked dialog headers must stay opaque, pinned, and follow the rounded top corners",
);
assert.ok(
  /\.app\s*\{[\s\S]*?border-radius:\s*var\(--win-radius/s.test(css)
    && css.includes("--win-radius: 22px")
    && /\.modal\s*\{[\s\S]*?border-radius:\s*var\(--ui-radius,\s*22px\)/s.test(css),
  "the main window and task dialogs must keep separate, fixed 22px outer rounding",
);
assert.ok(
  /\.modal\s*\{[^}]*scrollbar-width:\s*none/s.test(css)
    && css.includes(".modal-scroll-indicator")
    && css.includes(".modal-scroll-track")
    && modal.includes("attachScrollIndicator")
    && modal.includes("footerVisible")
    && modal.includes("MutationObserver")
    && modal.includes("requestAnimationFrame"),
  "dialog scrolling must use an edge-aligned track and indicator without a content gutter",
);
assert.ok(
  grab.includes('class="modal-head"')
    && grab.includes('modal-footer-actions')
    && monitor.includes('class="modal-head"')
    && monitor.includes('modal-footer-actions')
    && pax.includes('class="modal-head"')
    && pax.includes('modal-footer-actions'),
  "task-creation and editing forms must share the same pinned header and end-of-form actions",
);
assert.ok(index.includes('id="btnToggleLog"') && index.includes('aria-expanded="false"'));
assert.ok(css.includes(".settings-nav button.on small { color: inherit; opacity: 1; }"));
assert.ok(css.includes("--label-2-glass") && css.includes("--placeholder-glass"));
assert.ok(!miniCss.includes("#mBack { display: none") && mini.includes("mini-empty-rich"));
assert.match(miniCss, /grid-template-rows:\s*minmax\(172px,/);

// Retired appearance switches and unused legacy selectors stay out of the
// production UI; system preferences are the appearance source of truth.
for (const source of [index, mini, appearance]) {
  assert.ok(!/data-style|data-density|dataset\.style|dataset\.density/.test(source), "retired appearance field remains");
}
assert.ok(!css.includes(".btn-setting") && !css.includes(".side-bottom") && !css.includes(".swatch"));
assert.ok(!css.includes("status-breathe"), "resting status dots must not animate forever");

// No character icons remain in active renderer modules.
const activeJs = fs.readdirSync(path.join(root, "pages"))
  .filter((x) => x.endsWith(".js"))
  .map((x) => read("pages/" + x))
  .concat(["app.js", "mini.js", "store.js"].map(read))
  .concat(fs.readdirSync(path.join(root, "components"))
    .filter((x) => x.endsWith(".js"))
    .map((x) => read("components/" + x)));
for (const source of activeJs) {
  assert.ok(!/[●○↵]/.test(source), "character status icon remains in active renderer code");
}

console.log("accessibility-check OK: material, keyboard, form names, nested modal, system preference, and settings contracts");
