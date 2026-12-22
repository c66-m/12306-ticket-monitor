/* Tauri 外壳的兼容桥。Electron 已有 preload 注入 window.api 时此文件直接退出，
   因此两套壳体可以共用同一份界面，不把业务代码绑定到任何一个桌面框架。 */
(function installTauriBridge() {
  "use strict";
  const tauri = window.__TAURI__;
  if (!tauri || !tauri.core || !tauri.event || window.api) return;

  const invoke = tauri.core.invoke;
  const listen = tauri.event.listen;

  function subscribe(name, callback) {
    let stop = null;
    let disposed = false;
    listen(name, (event) => callback(event.payload)).then((fn) => {
      if (disposed) fn();
      else stop = fn;
    }).catch(() => {});
    return () => {
      disposed = true;
      if (stop) stop();
    };
  }

  let appearance = "";
  try {
    appearance = new URLSearchParams(window.location.search).get("appear")
      || localStorage.getItem("x12306.appear")
      || "";
  } catch (_) {
    appearance = "";
  }

  window.api = {
    // 后端同时接受旧方法名与域.动作命名空间名，桥层无需维护第二份映射表。
    call: (method, params) => invoke("rpc_call", { method, params: params || {} }),
    onPush: (callback) => subscribe("py-push", callback),

    win: (action) => invoke("window_action", { action }),
    top: () => invoke("toggle_pin"),
    onWinPin: (callback) => subscribe("win-pin", callback),

    mini: (appear) => invoke("open_mini", {
      appear: appear == null ? (localStorage.getItem("x12306.appear") || "") : appear,
    }),
    miniClose: () => invoke("close_mini"),
    miniWin: (action) => invoke("mini_action", { action }),
    onMiniPin: (callback) => subscribe("mini-pin", callback),

    sysAppearance: () => invoke("system_appearance"),
    onSysAppearance: (callback) => subscribe("sys-appearance", callback),
    sysTheme: () => invoke("system_appearance").then((info) => !!info.dark),
    onSysTheme: (callback) => subscribe("sys-theme", callback),

    storageInfo: () => invoke("storage_info"),
    storageChoose: () => invoke("storage_choose"),
    migrateLegacyAppearance: () => invoke("legacy_appearance"),
    appearArgs: appearance,
    settingsOpen: () => invoke("settings_open"),
  };

  // Electron 的 -webkit-app-region 在 WebView2 里会截走鼠标事件，却不会走
  // Tauri 的窗口拖动命令。只在 Tauri 壳撤掉这层命中区域，由同一份桥接代码
  // 调用原生 start_dragging；按钮、输入框等交互元素始终优先。
  const dragStyle = document.createElement("style");
  dragStyle.textContent = ".topbar,.mini-bar,.mini-brand{-webkit-app-region:no-drag!important}";
  document.head.appendChild(dragStyle);
  document.addEventListener("mousedown", (event) => {
    if (event.button !== 0 || (event.detail !== 1 && event.detail !== 2)) return;
    const region = event.target && event.target.closest
      ? event.target.closest('[data-tauri-drag-region="deep"]')
      : null;
    if (!region || !region.contains(event.target)) return;
    if (event.target.closest && event.target.closest(
      "button,a,input,select,textarea,label,summary,[contenteditable=true],"
      + "[role=button],[role=link],[role=menuitem],[role=tab]"
    )) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    const command = event.detail === 2
      ? "plugin:window|internal_toggle_maximize"
      : "plugin:window|start_dragging";
    invoke(command).catch(() => {});
  }, true);

  // Electron 主进程原来用 before-input-event 保留这些桌面快捷键。Tauri 壳
  // 在页面层统一处理，行为一致且不引入额外的全局热键权限。
  document.addEventListener("keydown", (event) => {
    if (event.key === "F11") {
      event.preventDefault();
      invoke("window_action", { action: "full" }).catch(() => {});
      return;
    }
    const command = event.ctrlKey || event.metaKey;
    if (command && event.key === ",") {
      event.preventDefault();
      invoke("settings_open").catch(() => {});
      return;
    }
    if (command && event.shiftKey && event.key.toLowerCase() === "m") {
      event.preventDefault();
      window.api.mini().catch(() => {});
    }
  });
})();
