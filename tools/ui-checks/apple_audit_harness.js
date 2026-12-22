// Isolated Electron harness for renderer audits. It never starts Python or
// touches 12306; every RPC response is local fake data.
const { app, BrowserWindow, ipcMain } = require("electron");
const fs = require("fs");
const os = require("os");
const path = require("path");

// Off-screen audits can hang Chromium screenshots on virtual displays when
// hardware compositing is active. Software painting keeps this isolated test
// harness deterministic without changing the production application. Perf
// probes can set UI_AUDIT_HARDWARE=1 to exercise the production GPU path.
if (process.env.UI_AUDIT_HARDWARE !== "1") app.disableHardwareAcceleration();
const AUDIT_USER_DATA = path.join(os.tmpdir(), "t12306-ui-audit-" + process.pid);
app.setPath("userData", AUDIT_USER_DATA);
app.on("will-quit", () => {
  try { fs.rmSync(AUDIT_USER_DATA, { recursive: true, force: true }); } catch { /* cache may still be open */ }
});

const REPO = path.resolve(__dirname, "..", "..");
const portArg = process.argv.find((x) => x.startsWith("--remote-debugging-port="));
if (!portArg) app.commandLine.appendSwitch("remote-debugging-port", "9223");

let win = null;
let mini = null;
let storageCustom = false;
const storageInfo = () => storageCustom
  ? {
      root: "D:\\12306数据\\selected", data: "D:\\12306数据\\selected\\data",
      config: "D:\\12306数据\\selected", logs: "D:\\12306数据\\selected\\logs",
      custom: true, packaged: true, defaultRoot: "C:\\Users\\Test\\AppData\\Roaming\\12306\\backend", canChange: true,
    }
  : {
      root: "C:\\Users\\Test\\AppData\\Roaming\\12306\\backend",
      data: "C:\\Users\\Test\\AppData\\Roaming\\12306\\backend\\data",
      config: "C:\\Users\\Test\\AppData\\Roaming\\12306\\backend",
      logs: "C:\\Users\\Test\\AppData\\Roaming\\12306\\backend\\logs",
      custom: false, packaged: true, defaultRoot: "C:\\Users\\Test\\AppData\\Roaming\\12306\\backend", canChange: true,
    };

ipcMain.handle("rpc", async (_event, method) => {
  switch (method) {
    case "session.check": return { ok: true };
    case "session.account": return { name: "测试账号", masked_id: "110***********0000" };
    case "tasks.list": return { tasks: [], engineRunning: false };
    case "passengers.list": return { passengers: [], stamp: "pax-audit" };
    case "grab.ticker": return { tasks: [] };
    case "history.list": return { records: [] };
    case "problems.list": return { logs: [] };
    case "presets.list": return { presets: [] };
    case "stations.search": return {
      stations: [
        { name: "北京", code: "BJP", kind: "枢纽" },
        { name: "北京南", code: "VNP", kind: "高铁" },
        { name: "上海", code: "SHH", kind: "枢纽" },
        { name: "上海虹桥", code: "AOH", kind: "高铁" },
        { name: "济南西", code: "JGK", kind: "高铁" },
      ],
    };
    case "tickets.query": return {
      trains: [
        {
          trainCode: "G101", fromName: "北京南", toName: "上海虹桥",
          startTime: "08:00", arriveTime: "12:28", duration: "4小时28分",
          seats: [
            { name: "商务座", count: "2", state: "ok" },
            { name: "一等座", count: "8", state: "ok" },
            { name: "二等座", count: "21", state: "ok" },
          ],
        },
        {
          trainCode: "G107", fromName: "北京南", toName: "上海虹桥",
          startTime: "09:05", arriveTime: "13:42", duration: "4小时37分",
          seats: [
            { name: "一等座", count: "3", state: "ok" },
            { name: "二等座", count: "无", state: "sold" },
          ],
        },
      ],
    };
    case "tickets.transfer": return {
      plans: [
        {
          middleCode: "JGK", middleName: "济南西",
          fromName: "北京南", toName: "上海虹桥",
          startTime: "07:20", arriveTime: "12:46", totalTime: "5小时26分",
          waitTime: "42分钟", sameStation: true, sameTrain: false,
          legs: [
            {
              trainCode: "G181", fromName: "北京南", toName: "济南西",
              fromCode: "VNP", toCode: "JGK", startTime: "07:20", arriveTime: "08:52",
              duration: "1小时32分",
              seats: [
                { name: "一等座", count: "5", state: "ok" },
                { name: "二等座", count: "17", state: "ok" },
              ],
            },
            {
              trainCode: "G121", fromName: "济南西", toName: "上海虹桥",
              fromCode: "JGK", toCode: "AOH", startTime: "09:34", arriveTime: "12:46",
              duration: "3小时12分",
              seats: [
                { name: "一等座", count: "4", state: "ok" },
                { name: "二等座", count: "9", state: "ok" },
              ],
            },
          ],
        },
      ],
      middleStations: [
        { name: "济南西", code: "JGK" },
        { name: "南京南", code: "NKH" },
      ],
    };
    case "listStoredTasks": return {
      tasks: [
        {
          id: "stored-audit-1", fromName: "北京南", fromCode: "VNP",
          toName: "上海虹桥", toCode: "AOH",
          travelDate: "2027-01-15", saleAt: "2026-12-17 08:00",
        },
      ],
    };
    case "settings.get":
      return {
        stamp: "settings-audit", poll_interval_seconds: 7, order_mode: "browser",
        task_defaults: { auto_order: true, stop_after_order: true, notify: true, start_now: true },
        email: { enabled: false, smtp_host: "smtp.qq.com", smtp_port: 465, username: "", to: [] },
      };
    case "settings.save": return { ok: true, stamp: "settings-audit-saved" };
    case "grab.save": return { ok: true };
    default: return {};
  }
});

ipcMain.handle("storage-info", () => storageInfo());
ipcMain.handle("storage-choose", () => {
  storageCustom = true;
  return { ok: true, info: storageInfo() };
});
ipcMain.handle("sys-appearance", () => ({
  dark: false, reducedTransparency: false, highContrast: false,
  forcedColors: false, accent: "#007aff",
}));
ipcMain.handle("sys-theme", () => false);
ipcMain.handle("win-top", () => false);
ipcMain.handle("settings-open", () => {
  if (win && !win.isDestroyed()) {
    win.webContents.executeJavaScript("window.openSettingsPage && window.openSettingsPage()").catch(() => {});
  }
  return true;
});
ipcMain.on("win", (event, action) => {
  const target = BrowserWindow.fromWebContents(event.sender);
  if (!target || target.isDestroyed()) return;
  if (action === "min") target.minimize();
  else if (action === "max") target.isMaximized() ? target.unmaximize() : target.maximize();
  else if (action === "close") target.close();
});

async function openMini() {
  if (mini && !mini.isDestroyed()) return true;
  let appear = "";
  try {
    appear = await win.webContents.executeJavaScript("localStorage.getItem('x12306.appear') || ''");
  } catch { /* use defaults */ }
  mini = new BrowserWindow({
    width: 460, height: 420, minWidth: 340, minHeight: 260,
    frame: false, transparent: true, backgroundColor: "#00000000",
    webPreferences: {
      preload: path.join(REPO, "electron", "preload.js"),
      contextIsolation: true, nodeIntegration: false,
      additionalArguments: ["--appear=" + appear],
    },
  });
  await mini.loadFile(path.join(REPO, "ui", "mini.html"));
  mini.once("ready-to-show", () => mini && mini.show());
  mini.on("closed", () => {
    mini = null;
    if (win && !win.isDestroyed()) {
      win.show();
      win.webContents.executeJavaScript("window.refreshAll && window.refreshAll()").catch(() => {});
    }
  });
  if (win && !win.isDestroyed()) win.hide();
  return true;
}

ipcMain.handle("mini-open", () => openMini());
ipcMain.handle("mini-close", () => {
  if (mini && !mini.isDestroyed()) mini.close();
  return true;
});
ipcMain.on("mini-win", (event, action) => {
  const target = BrowserWindow.fromWebContents(event.sender);
  if (!target || target.isDestroyed()) return;
  if (action === "min") target.minimize();
  else if (action === "top") target.setAlwaysOnTop(!target.isAlwaysOnTop());
  else if (action === "close") target.close();
});

app.whenReady().then(async () => {
  win = new BrowserWindow({
    width: 1180, height: 720, minWidth: 960, minHeight: 640,
    frame: false, transparent: true, backgroundColor: "#00000000", show: false,
    webPreferences: {
      preload: path.join(REPO, "electron", "preload.js"),
      contextIsolation: true, nodeIntegration: false,
    },
  });
  await win.loadFile(path.join(REPO, "ui", "index.html"));
  win.webContents.send("py-push", { method: "ready", params: { pid: 0, fake: true } });
  win.once("ready-to-show", () => win && win.show());
  win.on("closed", () => { win = null; });
});

app.on("window-all-closed", () => app.quit());
