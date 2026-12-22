/* System-first appearance for colour scheme, contrast, motion and typography.
   The product keeps its own fixed blue accent and lets users tune the glass
   surface: wallpaper, transparency, blur strength and activity-log height. */
import { S } from "../store.js";
import { applySystemAccent } from "./system-accent.js";
import { applyMaterialTokens, normalizeMaterial } from "./material.js";

export const APPEAR_KEY = "x12306.appear";
const APPEAR_MIGRATED_KEY = "x12306.appear.electron-migrated";
export const APPEAR_DEF = {
  wall: "image",
  custom: "",
  wallPos: "center",
  logh: 7.6,
  logOpen: false,
  transparency: 32,
  blur: 30,
  radius: 22,
  sheen: 50,
  ver: 15,
};

let _system = {
  dark: null,
  reducedTransparency: false,
  highContrast: false,
  forcedColors: false,
};

function media(query) {
  try { return !!(window.matchMedia && window.matchMedia(query).matches); } catch (e) { return false; }
}

function safeWallpaper(raw) {
  const text = String(raw || "").trim();
  if (!text) return "";
  if (/^data:image\/(?:png|jpeg|webp|gif|bmp|avif);base64,[a-z0-9+/=\s]+$/i.test(text)) {
    return text.length <= 3.6 * 1024 * 1024 ? text : "";
  }
  if (text.length <= 4096) {
    try {
      const url = new URL(text);
      if (url.protocol === "http:" || url.protocol === "https:") return url.href;
    } catch (e) { /* 非法链接按未设置处理 */ }
  }
  return "";
}

function normalizeAppearance(raw = {}) {
  const material = normalizeMaterial(raw);
  const requestedWall = raw.wall || APPEAR_DEF.wall;
  const wall = ["image", "flat", "custom"].includes(requestedWall) ? requestedWall : "flat";
  const wallPos = ["center", "top", "bottom"].includes(raw.wallPos) ? raw.wallPos : APPEAR_DEF.wallPos;
  return {
    wall,
    custom: wall === "custom" ? safeWallpaper(raw.custom) : "",
    wallPos,
    logh: Number.isFinite(Number(raw.logh)) ? Number(raw.logh) : APPEAR_DEF.logh,
    logOpen: !!raw.logOpen,
    transparency: material.transparency,
    blur: material.blur,
    radius: material.radius,
    sheen: material.sheen,
    ver: APPEAR_DEF.ver,
  };
}

function storedAppearance(rawText) {
  try { return normalizeAppearance(JSON.parse(rawText || "{}") || {}); }
  catch (e) { return normalizeAppearance({}); }
}

function systemState() {
  return {
    dark: typeof _system.dark === "boolean" ? _system.dark : media("(prefers-color-scheme: dark)"),
    reducedTransparency: !!_system.reducedTransparency || media("(prefers-reduced-transparency: reduce)"),
    highContrast: !!_system.highContrast || media("(prefers-contrast: more)"),
    forcedColors: !!_system.forcedColors || media("(forced-colors: active)"),
  };
}

export function applyAppearance({ persist = true } = {}) {
  const a = S.appear = normalizeAppearance(S.appear || {});
  const rt = document.documentElement;
  const sys = systemState();

  rt.dataset.theme = sys.dark ? "dark" : "light";
  rt.dataset.reducedTransparency = String(sys.reducedTransparency);
  rt.dataset.highContrast = String(sys.highContrast);
  rt.dataset.forcedColors = String(sys.forcedColors);
  // Primary actions and selected navigation keep the product's fixed blue,
  // independent of the Windows accent colour.
  applySystemAccent(rt);
  applyMaterialTokens(rt, a);
  rt.style.setProperty("--wall-pos", {
    center: "center center",
    top: "center top",
    bottom: "center bottom",
  }[a.wallPos] || "center center");
  rt.style.setProperty("--log-h", Math.max(5, Math.min(22, Number(a.logh) || APPEAR_DEF.logh)) + "rem");
  document.body.dataset.wall = a.wall || "image";
  const logbar = document.querySelector(".logbar");
  if (logbar) logbar.classList.toggle("collapsed", !a.logOpen);
  if (a.wall === "custom" && a.custom) {
    document.body.style.setProperty("--wall-img", "url(" + JSON.stringify(a.custom) + ")");
  }
  else document.body.style.removeProperty("--wall-img");

  let persisted = true;
  if (persist) {
    try { localStorage.setItem(APPEAR_KEY, JSON.stringify(a)); } catch (e) { persisted = false; }
  }
  try { window.dispatchEvent(new CustomEvent("x12306:appearancechange", { detail: Object.assign({}, a) })); }
  catch (e) { /* custom events can be unavailable in tests */ }
  return persisted;
}

let _bound = false;
export function loadAppearance() {
  let rawText = "";
  let hasStored = false;
  let migrationPending = false;
  try {
    rawText = localStorage.getItem(APPEAR_KEY) || "";
    hasStored = !!rawText;
    migrationPending = !!window.api
      && !!window.api.migrateLegacyAppearance
      && !localStorage.getItem(APPEAR_MIGRATED_KEY);
  } catch (e) {
    rawText = "";
    migrationPending = false;
  }
  S.appear = storedAppearance(rawText);
  // 尚未保存过外观时先应用默认值，但不立即覆盖存储。Tauri 外壳会从旧
  // Electron Local Storage 迁移一次；迁移失败或 Electron 壳才落到默认值。
  applyAppearance({ persist: hasStored });
  if (!hasStored || migrationPending) {
    if (migrationPending) {
      window.api.migrateLegacyAppearance().then((legacyText) => {
        let current = "";
        try { current = localStorage.getItem(APPEAR_KEY) || ""; } catch (e) { current = ""; }
        const currentNormalized = storedAppearance(current);
        const isDefault = JSON.stringify(currentNormalized)
          === JSON.stringify(storedAppearance(""));
        if (legacyText && (!current || isDefault)) {
          const migrated = storedAppearance(legacyText);
          try {
            localStorage.setItem(APPEAR_KEY, JSON.stringify(migrated));
            localStorage.setItem(APPEAR_MIGRATED_KEY, "1");
          } catch (e) { /* ignore */ }
          S.appear = migrated;
          applyAppearance({ persist: false });
        } else if (current) {
          try { localStorage.setItem(APPEAR_MIGRATED_KEY, "1"); } catch (e) { /* ignore */ }
          S.appear = currentNormalized;
          applyAppearance({ persist: false });
        } else {
          try { localStorage.setItem(APPEAR_MIGRATED_KEY, "1"); } catch (e) { /* ignore */ }
          applyAppearance();
        }
      }).catch(() => {
        let current = "";
        try { current = localStorage.getItem(APPEAR_KEY) || ""; } catch (e) { current = ""; }
        if (!current) applyAppearance({ persist: false });
      });
    } else if (!hasStored) {
      applyAppearance();
    }
  }

  if (!_bound) {
    _bound = true;
    const refresh = () => applyAppearance({ persist: false });
    [
      "(prefers-color-scheme: dark)",
      "(prefers-reduced-transparency: reduce)",
      "(prefers-contrast: more)",
      "(forced-colors: active)",
    ].forEach((query) => {
      try {
        const mq = window.matchMedia(query);
        if (mq.addEventListener) mq.addEventListener("change", refresh);
        else if (mq.addListener) mq.addListener(refresh);
      } catch (e) { /* media query unavailable */ }
    });
    if (window.api && window.api.sysAppearance) {
      window.api.sysAppearance().then((info) => {
        if (!info) return;
        _system = Object.assign({}, _system, info);
        applyAppearance();
      }).catch(() => {});
    } else if (window.api && window.api.sysTheme) {
      window.api.sysTheme().then((dark) => {
        _system.dark = !!dark;
        applyAppearance();
      }).catch(() => {});
    }
    if (window.api && window.api.onSysAppearance) {
      window.api.onSysAppearance((info) => {
        if (!info) return;
        _system = Object.assign({}, _system, info);
        applyAppearance();
      });
    } else if (window.api && window.api.onSysTheme) {
      window.api.onSysTheme((dark) => {
        _system.dark = !!dark;
        applyAppearance();
      });
    }
    window.addEventListener("storage", (event) => {
      if (event.key !== APPEAR_KEY && event.key !== null) return;
      S.appear = storedAppearance(event.newValue || "{}");
      applyAppearance({ persist: false });
    });
    window.addEventListener("focus", () => {
      if (window.api && window.api.sysAppearance) {
        window.api.sysAppearance().then((info) => {
          if (!info) return;
          _system = Object.assign({}, _system, info);
          applyAppearance();
        }).catch(() => {});
      }
    });
  }
}
