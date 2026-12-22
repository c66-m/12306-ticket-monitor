// Electron 主进程：无边框窗口 + Python 子进程（JSON-RPC over stdin/stdout）
const { app, BrowserWindow, ipcMain, nativeTheme, Menu, dialog, session } = require("electron");
const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");
const readline = require("readline");
const { StringDecoder } = require("string_decoder");
const { fileURLToPath } = require("url");
const storage = require("./storage");

// 本地界面不需要 Chromium 的后台联网、组件下载、翻译或投屏服务。关闭这些
// 常驻能力可少加载若干后台服务，同时页面自身仍可加载本地资源和用户壁纸。
app.commandLine.appendSwitch("disable-background-networking");
app.commandLine.appendSwitch("disable-component-update");
app.commandLine.appendSwitch("disable-features", "Translate,MediaRouter,OptimizationHints");

const PACKAGED = app.isPackaged;
const PY_DIR = PACKAGED ? path.join(process.resourcesPath, "backend") : path.join(__dirname, "..");
let quitting = false;                                 // 用户退出：不再自动重启 Python

// 单实例锁：桌面版后端（config.json / state.json / .browser_profile）不允许两个
// 应用进程并发读写，否则会互相覆盖任务状态（此前实机看到 2 个 api.exe 竞态）。
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (win && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    }
  });
}
const UI_DIR = PACKAGED ? path.join(process.resourcesPath, "ui") : path.join(PY_DIR, "ui");
let win = null;
let mini = null;
let mainPinMenuItem = null;
let py = null;
let restartTimer = null;   // 待执行的重启定时器（clearTimeout 用）
let restartDelay = 500;    // 重启退避：进程活着就回 500ms，连续失败翻倍到 30s
let restartSuppressed = false; // 更改储存位置期间由切换流程负责重启

// 广播给所有窗口：小窗打开时主窗是隐藏的，日志/状态两个窗口都要收到
function broadcast(channel, payload) {
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed()) w.webContents.send(channel, payload);
  }
}

function sameLocalPath(left, right) {
  const a = path.resolve(left);
  const b = path.resolve(right);
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

// 页面切换全部在单页应用内完成；只允许加载随应用发布的两个本地页面。
function isAppPageUrl(raw) {
  try {
    const url = new URL(String(raw || ""));
    if (url.protocol !== "file:") return false;
    const target = path.normalize(fileURLToPath(url));
    return [path.join(UI_DIR, "index.html"), path.join(UI_DIR, "mini.html")]
      .some((candidate) => sameLocalPath(target, candidate));
  } catch {
    return false;
  }
}

function isTrustedSender(event) {
  const sender = event && event.sender;
  const frame = event && event.senderFrame;
  if (!sender || !frame || frame !== sender.mainFrame) return false;
  return !!(
    (win && !win.isDestroyed() && sender === win.webContents)
    || (mini && !mini.isDestroyed() && sender === mini.webContents)
  );
}

function requireTrustedSender(event) {
  if (!isTrustedSender(event)) throw new Error("已拒绝非应用窗口的请求");
}

function hardenWebContents(contents) {
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  const blockForeignNavigation = (event, url) => {
    if (!isAppPageUrl(url)) event.preventDefault();
  };
  contents.on("will-navigate", blockForeignNavigation);
  contents.on("will-redirect", blockForeignNavigation);
}

function hardenDefaultSession() {
  // 界面只使用本地 CSS、图片与 preload IPC，不需要摄像头、定位、通知等网页权限。
  session.defaultSession.setPermissionCheckHandler(() => false);
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
}

// ---------- JSON-RPC 桥 ----------
const pending = new Map();   // id -> {resolve, reject, timer}
let rpcId = 0;

// 调试日志脱敏：这几个方法的参数含证件号/手机号/授权码，只打键名
const _SENSITIVE_RPC = new Set(["savePassengers", "passengerDetail", "saveSettings"]);

// 超时放宽名单：后端慢方法（官方接口慢 / 启停引擎），60s 容易误杀，
// 放宽到 120s。preload 把前端旧名转成新命名空间名再发给 main，
// 故新旧名都列（main 自身直调与外部调试走旧名时也命中）；与后端
// api.py _SLOW_METHODS 对齐，改后端慢方法时这里要同步改
// （2026-10-25 审：旧名单只有 tickets.query，reconcileHistory /
// relogin / startEngine 等在壳里仍只有 60s，与后端慢方法脱节）。
const _LONG_TIMEOUT_METHODS = new Set([
  "tickets.query", "queryTickets",
  "session.check", "checkSession",
  "session.relogin", "relogin",
  "passengers.sync_12306", "sync12306Passengers",
  "history.reconcile", "reconcileHistory",
  "settings.test_email", "testEmail",
  "network.ip_loc", "ipLocate",
  "session.account", "getAccount",
  "engines.start", "startEngine",
  "engines.stop", "stopEngine",
  "system.shutdown", "shutdown",
]);

function pyCall(method, params) {
  return new Promise((resolve, reject) => {
    if (!py || !py.stdin.writable) return reject(new Error("Python 后端正在重启，请稍后重试"));
    if (process.env.DSH_DEBUG) {
      const brief = _SENSITIVE_RPC.has(method)
        ? "params[" + Object.keys(params || {}).join(",") + "]"
        : JSON.stringify(params || {}).slice(0, 120);
      console.log("[rpc]", method, "->", brief);
    }
    const id = ++rpcId;
    const entry = { resolve, reject, timer: null };
    pending.set(id, entry);
    try { py.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"); }
    catch (e) { pending.delete(id); return reject(new Error("Python 后端已退出（" + (e && e.message) + "）")); }
    // 超时兜底（默认 60s，纯查询类放宽到 120s）；响应到达时必须 clearTimeout。
    // 注意：超时只是前端不再等——后端不感知取消，仍会把这次调用执行完并
    // 回包，迟到响应在 rl 侧已无 pending 可投递、直接丢弃。文案必须说清
    // 「后端仍在执行」，否则用户以为没执行、立即重复发起同一操作。
    const timeoutMs = _LONG_TIMEOUT_METHODS.has(method) ? 120000 : 60000;
    entry.timer = setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id);
        reject(new Error(method + " 超时（后端仍在执行，本次结果将被丢弃；请稍后再试，勿立即重复操作）"));
      }
    }, timeoutMs);
  });
}

// 自动重启：启动失败或秒退时不能每 500ms 无脑重试（CPU 打满 + 日志刷爆），
// 走指数退避；进程成功吐出第一行后由 rl.on("line") 把退避重置回 500ms。
function scheduleRestart() {
  if (quitting || restartSuppressed) return;
  broadcast("py-push", { method: "backendRestart", params: {} });
  const delay = restartDelay;
  restartDelay = Math.min(restartDelay * 2, 30000);
  if (restartTimer) clearTimeout(restartTimer);
  restartTimer = setTimeout(() => {
    restartTimer = null;
    if (quitting) return;
    startPython();
    broadcast("py-push", { method: "backendRestarted", params: {} });
  }, delay);
}

function storageOptions() {
  return { packaged: PACKAGED, userData: app.getPath("userData"), appDir: PY_DIR };
}

function startPython() {
  const bundled = PACKAGED && !process.env.PYTHON;
  const exe = process.env.PYTHON || (bundled ? path.join(process.resourcesPath, "backend", "api.exe") : "python");
  // -X utf8：让 Python 进程从启动起就用 UTF-8（中文 Windows 默认 GBK，会把中文参数变乱码）
  const args = bundled ? [] : ["-X", "utf8", "api.py"];
  // 安装版默认放在 userData/backend；用户在系统设置里选择的目录通过
  // storage.json 持久化。开发版未自定义时仍沿用项目内路径，避免破坏现有
  // 开发/测试布局。
  let childEnv = process.env;
  const dirs = storage.resolveStorage(storageOptions());
  if (PACKAGED || dirs.custom) {
    for (const d of [dirs.data, dirs.config, dirs.logs]) fs.mkdirSync(d, { recursive: true });
    childEnv = {
      ...process.env,
      T12306_DATA_DIR: dirs.data,
      T12306_CONFIG_DIR: dirs.config,
      T12306_LOG_DIR: dirs.logs,
    };
  }
  py = spawn(exe, args, {
    cwd: PY_DIR,
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
    env: childEnv,
  });
  // EPIPE 兜底：py 已退出瞬间 stdin 写失败会触发 'error'，吞掉由 pyCall 的 try/catch 走 reject
  py.stdin.on("error", () => {});
  // 子进程失败一次性守卫（以子进程实例为键，本闭包一份）：spawn 失败时
  // 'error' 与 'exit' 可能先后都触发，两条失败处理路径（广播失败、reject
  // 在途 RPC、scheduleRestart）只许跑一遍——跑两遍会把同一次失败广播两次、
  // 重启退避被叠加翻倍。先到者处理，后到者直接返回。
  let failSettled = false;
  // spawn 失败（exe 不存在 / 不可执行）是异步 emit('error')，没有监听就是未捕获异常，
  // 直接把主进程带走 → 客户端白屏。接住它：在途 RPC 立即失败，再走同一套重启退避。
  py.on("error", (err) => {
    if (failSettled) return;
    failSettled = true;
    const msg = (err && err.message) || String(err);
    console.error("[py] spawn failed:", msg);
    broadcast("py-push", { method: "log", params: { line: "[系统] Python 后端启动失败：" + msg, tag: "err" } });
    for (const [, p] of pending) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(new Error("Python 后端启动失败：" + msg));
    }
    pending.clear();
    py = null;
    scheduleRestart();
  });

  const rl = readline.createInterface({ input: py.stdout, crlfDelay: Infinity });
  rl.on("line", (line) => {
    restartDelay = 500;   // 能吐出内容＝后端真起来了，退避归零
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
      // RPC 响应
      const p = pending.get(msg.id);
      if (p) {
        pending.delete(msg.id);
        if (p.timer) clearTimeout(p.timer);
        if (msg.error) {
          // A-3b 错误协议 {code, message, evidence}：message 语义与旧
          // {"message"} 形状一致，渲染层只消费 message（行为不变）；
          // code/evidence 挂到 Error 上备用（方法名/异常类名，无 PII）。
          const err = new Error(msg.error.message || JSON.stringify(msg.error));
          err.code = msg.error.code;
          err.evidence = msg.error.evidence;
          p.reject(err);
        }
        else p.resolve(msg.result);
      } else if (process.env.DSH_DEBUG) {
        // 前端已超时的迟到响应：无 pending 可投递，静默丢弃（此处仅调试留痕）
        console.log("[rpc] 迟到响应已丢弃 id=" + msg.id);
      }
    } else if (msg.method) {
      // 主动推送（日志 / 状态）
      broadcast("py-push", { method: msg.method, params: msg.params || {} });
    }
  });

  // Python 的 stderr 是引擎日志主通道，INFO 级别也走这里。以前一律标 err，
  // 于是「[会话] 登录状态正常：<姓名>」在界面上是红色的 ERR（2026-10-23 反馈）。
  // 按行首的级别标记映射：ERROR→err，WARNING→warn，其余→info。
  function stderrTag(line) {
    if (/\[ERROR\]|Traceback \(most recent call last\)/.test(line)) return "err";
    if (/\[WARNING\]|\[WARN\]/.test(line)) return "warn";
    return "info";
  }

  // Python stderr 只记不崩（traceback 在这里）；控制台启动时落 _elog.txt/_eerr.txt，
  // 日志页同时收一份（api.py 的 _warn 走这条路）。
  // 按行缓冲再广播：管道 chunk 不按行切分——一行可被拆成两块、一块也可含
  // 多行；整块当一行推会让日志行被截断/合并、级别 tag 按整块误判，且多字节
  // 汉字恰被 chunk 边界劈开时 d.toString() 直接出乱码。用 StringDecoder
  // 拼字节流、只在 \n 处切行（与 stdout 的 readline 同口径），每行单独广播。
  const stderrDecoder = new StringDecoder("utf8");
  let stderrBuf = "";
  const emitStderrLine = (line) => {
    if (!line) return;
    console.error("[py]", line);
    broadcast("py-push", { method: "log", params: { line, tag: stderrTag(line) } });
  };
  py.stderr.on("data", (d) => {
    stderrBuf += stderrDecoder.write(d);
    let idx;
    while ((idx = stderrBuf.indexOf("\n")) >= 0) {
      const line = stderrBuf.slice(0, idx).replace(/\r$/, "");
      stderrBuf = stderrBuf.slice(idx + 1);
      emitStderrLine(line);
    }
  });
  py.stderr.on("end", () => {
    // 流结束时把没等到换行符的残段也推出去，别吞掉最后一行
    const rest = (stderrBuf + stderrDecoder.end()).replace(/\r$/, "");
    stderrBuf = "";
    emitStderrLine(rest);
  });

  py.on("exit", (code) => {
    if (failSettled) return;   // spawn 失败已由 'error' 路径处理过，同一次失败不重复
    failSettled = true;
    // 正常退出（code 0/null）不刷屏；崩溃时留痕，配合上面的 stderr 转发定位
    if (code) console.error("[py] exited", code);
    py = null;
    // 崩溃前未回包的在途 RPC 全部立刻失败，前端不会干等 60 秒超时
    for (const [, p] of pending) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(new Error("Python 后端已退出（code " + code + "）"));
    }
    pending.clear();
    broadcast("py-push", { method: "backendDead", params: { code } });
    // 自动重启：应用退出（window-all-closed 收尾）时不再拉起
    scheduleRestart();
  });
}

// ---------- IPC ----------
ipcMain.handle("rpc", (e, method, params) => {
  requireTrustedSender(e);
  if (typeof method !== "string" || !method) throw new Error("无效的后端方法名");
  return pyCall(method, params);
});
function systemAppearance() {
  return {
    dark: nativeTheme.shouldUseDarkColors,
    reducedTransparency: nativeTheme.prefersReducedTransparency,
    highContrast: nativeTheme.shouldUseHighContrastColors,
    forcedColors: nativeTheme.inForcedColorsMode,
  };
}

// 系统外观是唯一真源：深浅色、降低透明度、增强对比度和强制色均由主进程
// 读取 nativeTheme 后推给每个渲染窗口。主色由产品固定，不跟随系统强调色。
ipcMain.handle("sys-appearance", (e) => {
  requireTrustedSender(e);
  return systemAppearance();
});
ipcMain.handle("sys-theme", (e) => {
  requireTrustedSender(e);
  return nativeTheme.shouldUseDarkColors;
});

function stopPythonForStorageChange() {
  restartSuppressed = true;
  if (restartTimer) {
    clearTimeout(restartTimer);
    restartTimer = null;
  }
  if (!py) return Promise.resolve();
  const child = py;
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const terminate = () => {
      if (!child.killed) {
        try { child.kill(); } catch { /* process already exited */ }
      }
    };
    const timer = setTimeout(terminate, 8000);
    child.once("exit", finish);
    pyCall("shutdown", {}).then(terminate, terminate);
  });
}

function restartPythonAfterStorageChange() {
  restartSuppressed = false;
  startPython();
  broadcast("py-push", { method: "backendRestarted", params: { storage: true } });
}

async function chooseStorageLocation() {
  const current = storage.resolveStorage(storageOptions());
  const picked = await dialog.showOpenDialog(win && !win.isDestroyed() ? win : undefined, {
    title: "选择应用数据储存位置",
    defaultPath: current.root,
    buttonLabel: "迁移到这里",
    properties: ["openDirectory", "createDirectory"],
  });
  if (picked.canceled || !picked.filePaths || !picked.filePaths[0]) {
    return { ok: true, cancelled: true, info: storage.publicInfo(current) };
  }
  const target = storage.validateTarget(picked.filePaths[0], current);
  await stopPythonForStorageChange();
  try {
    storage.migrateStorage(current, target);
    try {
      storage.writePreference(app.getPath("userData"), target);
    } catch (error) {
      storage.discardMigration(target);
      throw error;
    }
  } catch (error) {
    restartPythonAfterStorageChange();
    return { ok: false, error: (error && error.message) || String(error), info: storage.publicInfo(current) };
  }
  restartPythonAfterStorageChange();
  return { ok: true, info: storage.publicInfo(storage.resolveStorage(storageOptions())) };
}

ipcMain.handle("storage-info", (e) => {
  requireTrustedSender(e);
  return storage.publicInfo(storage.resolveStorage(storageOptions()));
});
ipcMain.handle("storage-choose", async (e) => {
  requireTrustedSender(e);
  try {
    return await chooseStorageLocation();
  } catch (error) {
    return {
      ok: false,
      error: (error && error.message) || String(error),
      info: storage.publicInfo(storage.resolveStorage(storageOptions())),
    };
  }
});
function broadcastSystemAppearance() {
  const info = systemAppearance();
  broadcast("sys-appearance", info);
  broadcast("sys-theme", info.dark);
}
nativeTheme.on("updated", broadcastSystemAppearance);
// 置顶开关：返回切换后的状态（前端据此同步图标）
ipcMain.handle("win-top", (e) => {
  requireTrustedSender(e);
  const target = BrowserWindow.fromWebContents(e.sender);
  if (!target || target.isDestroyed()) return false;
  const on = !target.isAlwaysOnTop();
  target.setAlwaysOnTop(on);
  e.sender.send("win-pin", on);
  if (target === win && mainPinMenuItem) mainPinMenuItem.checked = on;
  return on;
});
ipcMain.on("win", (e, action) => {
  if (!isTrustedSender(e)) return;
  const target = BrowserWindow.fromWebContents(e.sender);
  if (!target || target.isDestroyed()) return;
  if (action === "min") target.minimize();
  else if (action === "max") { target.isMaximized() ? target.unmaximize() : target.maximize(); }
  else if (action === "full") target.setFullScreen(!target.isFullScreen());
  else if (action === "close") target.close();
});

// ---------- 迷你小窗（B7 第二步）----------
// 打开小窗时隐藏主窗，界面只留小窗；关掉小窗自动还原主窗（对齐 gui.py 的 open_mini 语义）。
// 小窗没有主窗的页面导航，返回按钮由主进程代发一个 goto 推送。
async function openMini() {
  if (mini && !mini.isDestroyed()) {
    if (mini.isMinimized()) mini.restore();
    mini.focus();
    return true;
  }
  // 外观是主窗 localStorage 里的数据，小窗是另一个渲染进程——开局注入，省得两套主题不同步
  let appear = "";
  try {
    if (win && !win.isDestroyed()) {
      appear = await win.webContents.executeJavaScript("localStorage.getItem('x12306.appear') || ''");
    }
  } catch { /* 拿不到就用默认 */ }
  mini = new BrowserWindow({
    width: 460,
    height: 420,
    minWidth: 340,
    minHeight: 260,
    frame: false,
    transparent: true,
    backgroundColor: "#00000000",
    icon: path.join(__dirname, "icon.ico"),
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
      additionalArguments: ["--appear=" + (appear || "")],
    },
  });
  hardenWebContents(mini.webContents);
  mini.loadFile(path.join(UI_DIR, "mini.html"));
  mini.on("closed", () => {
    mini = null;
    if (win && !win.isDestroyed()) {
      win.show();
      win.focus();
      // 主窗在隐藏期间轮询被浏览器降频，回来先对齐一次数据
      win.webContents.executeJavaScript("window.refreshAll && window.refreshAll()").catch(() => {});
    }
  });
  if (win && !win.isDestroyed()) win.hide();
  return true;
}

ipcMain.handle("mini-open", (e) => {
  requireTrustedSender(e);
  return openMini();
});
ipcMain.handle("mini-close", (e) => {
  requireTrustedSender(e);
  if (mini && !mini.isDestroyed()) mini.close();
  return true;
});
ipcMain.on("mini-win", (e, action) => {
  if (!isTrustedSender(e)) return;
  const w = BrowserWindow.fromWebContents(e.sender);
  if (!w || w.isDestroyed()) return;
  if (action === "min") w.minimize();
  else if (action === "top") {
    w.setAlwaysOnTop(!w.isAlwaysOnTop());
    const on = w.isAlwaysOnTop();
    if (process.env.DSH_DEBUG) console.error("[mini-win] top ->", on, "win=", w.id, "visible=", w.isVisible());
    e.sender.send("mini-pin", on);
  }
  else if (action === "close") w.close();   // closed 事件里会还原主窗
});

function focusMainWindow() {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

// 设置是主窗口内的页面：入口、菜单和快捷键都切到该页，不创建额外窗口。
function openSettingsPage() {
  if (!win || win.isDestroyed()) createWindow();
  focusMainWindow();
  const run = () => {
    if (!win || win.isDestroyed()) return;
    win.webContents
      .executeJavaScript("window.openSettingsPage && window.openSettingsPage()")
      .catch(() => {});
  };
  if (win.webContents.isLoadingMainFrame()) win.webContents.once("did-finish-load", run);
  else run();
  return true;
}

// 保留旧 preload 桥的兼容入口，但同样只切换主窗口页面。
ipcMain.handle("settings-open", (e) => {
  requireTrustedSender(e);
  return openSettingsPage();
});

// ---------- Native application menu and standard shortcuts ----------
function installApplicationMenu() {
  const isMac = process.platform === "darwin";
  const template = [
    ...(isMac ? [{ role: "appMenu" }] : []),
    {
      label: "应用",
      submenu: [
        { label: "设置…", accelerator: "CmdOrCtrl+,", click: () => openSettingsPage() },
        { type: "separator" },
        { label: "关于 12306 车票监控", click: () => {
          dialog.showMessageBox(BrowserWindow.getFocusedWindow() || win || undefined, {
            type: "info",
            title: "关于",
            message: "12306 车票监控",
            detail: "版本 " + app.getVersion() + "\n定时抢票、区间监控与官方页面自动下单。",
            buttons: ["好"],
          });
        } },
        { type: "separator" },
        { label: "退出", role: "quit" },
      ],
    },
    {
      label: "文件",
      submenu: [
        { label: "打开抢票小窗", accelerator: "CmdOrCtrl+Shift+M", click: () => openMini() },
        { type: "separator" },
        { label: "关闭窗口", role: "close" },
      ],
    },
    {
      label: "编辑",
      submenu: [
        { label: "撤销", role: "undo" },
        { label: "重做", role: "redo" },
        { type: "separator" },
        { label: "剪切", role: "cut" },
        { label: "复制", role: "copy" },
        { label: "粘贴", role: "paste" },
        { label: "全选", role: "selectAll" },
        { type: "separator" },
        { label: "查找", accelerator: "CmdOrCtrl+F", click: () => {
          focusMainWindow();
          if (win && !win.isDestroyed()) {
            win.webContents.executeJavaScript("(document.querySelector('#globalSearch') || {}).focus && document.querySelector('#globalSearch').focus()").catch(() => {});
          }
        } },
      ],
    },
    {
      label: "显示",
      submenu: [
        { label: "重新载入", role: "reload" },
        { label: "实际大小", role: "resetZoom" },
        { label: "放大", role: "zoomIn" },
        { label: "缩小", role: "zoomOut" },
        { type: "separator" },
        { label: "切换全屏", role: "togglefullscreen" },
      ],
    },
    {
      label: "窗口",
      submenu: [
        {
          id: "main-toggle-pin",
          label: "窗口置顶",
          type: "checkbox",
          click: (item) => {
            if (!win || win.isDestroyed()) return;
            win.setAlwaysOnTop(item.checked);
            win.webContents.send("win-pin", item.checked);
          },
          registerAccelerator: false,
        },
        { type: "separator" },
        { label: "最小化", role: "minimize" },
        { label: "最大化或还原", click: () => {
          if (!win || win.isDestroyed()) return;
          if (win.isMaximized()) win.unmaximize(); else win.maximize();
        } },
        { label: "关闭", role: "close" },
      ],
    },
  ];
  const menu = Menu.buildFromTemplate(template);
  mainPinMenuItem = menu.getMenuItemById ? menu.getMenuItemById("main-toggle-pin") : null;
  Menu.setApplicationMenu(menu);
}

function createWindow() {
  win = new BrowserWindow({
    width: 1180,
    height: 720,
    minWidth: 960,
    minHeight: 640,
    frame: false,             // 无边框（顶栏自绘）
    transparent: true,        // 透明窗口：html 的圆角才裁得到四个角（否则被窗口矩形底色盖住）
    backgroundColor: "#00000000",
    icon: path.join(__dirname, "icon.ico"),   // 多尺寸 ico（16…256）
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });
  hardenWebContents(win.webContents);
  win.loadFile(path.join(UI_DIR, "index.html"));
  // Frameless windows need explicit standard shortcuts because the native
  // menu bar is not always painted on Windows.
  win.webContents.on("before-input-event", (event, input) => {
    if (input.type !== "keyDown") return;
    if (input.key === "F11") win.setFullScreen(!win.isFullScreen());
    if ((input.control || input.meta) && input.key === ",") {
      event.preventDefault();
      openSettingsPage();
    }
    if ((input.control || input.meta) && input.shift && input.key.toLowerCase() === "m") {
      openMini();
    }
  });
  // 渲染进程 console 转发到主进程 stdout（诊断用，DSH_DEBUG=1 时开启）
  if (process.env.DSH_DEBUG) {
    win.webContents.on("console-message", (_e, level, message, line, sourceId) => {
      console.log("[renderer]", level, message, line, sourceId);
    });
  }
  // 主窗销毁后必须置 null：openMini / win-top 等 IPC 都按 `if (!win)` 判断，
  // 留着已销毁对象会抛 "Object has been disposed"（关窗后点托盘图标必现）
  win.on("closed", () => { win = null; });
  win.webContents.on("did-finish-load", () => {
    if (process.env.DSH_DEBUG) console.log("[main] page loaded, resending ready");
    // 页面可能错过早期 ready 推送——重发一次
    win.webContents.send("py-push", { method: "ready", params: { pid: py && py.pid, resend: true } });
  });
}

if (gotLock) {
  app.whenReady().then(() => {
    hardenDefaultSession();
    startPython();
    createWindow();
    installApplicationMenu();
    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });
}

// 退出前先让后端优雅收尾（停引擎落盘状态），再到点强杀。
// 直接 kill 会跳过 Python finally：state 节流缓冲丢失、Playwright 浏览器
// 变孤儿并占住 .browser_profile，下次启动起不来（2026-10-19 审查）。
let shuttingDown = false;
function shutdownBackend() {
  if (shuttingDown) return;
  shuttingDown = true;
  quitting = true;
  const done = () => {
    if (py) { try { py.kill(); } catch { /* 已退出 */ } }
    app.quit();
  };
  if (!py) return done();
  const timer = setTimeout(done, 5000);   // 引擎收尾上限 10s，这里给 5s 体感上限
  pyCall("shutdown", {}).then(
    () => { clearTimeout(timer); done(); },
    () => { clearTimeout(timer); done(); });
}

app.on("window-all-closed", shutdownBackend);
app.on("before-quit", (e) => {
  if (shuttingDown || !py) return;
  e.preventDefault();
  shutdownBackend();
});
