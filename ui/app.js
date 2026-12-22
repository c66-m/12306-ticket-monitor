/* 12306 车票监控 · 前端（Electron renderer） */
/* 入口（ES Module）：导入即完成各页注册；本文件只做组装——
   推送订阅、全局交互、refreshAll 聚合与启动引导。实现已拆至
   store.js / components/*.js / pages/*.js（A-1 拆分，零行为变更）。 */
import { bridge, S, call, goto, renderPage } from "./store.js";
import { $ } from "./components/dom.js";
import { toast } from "./components/toast.js";
import { pushLog, pushLogBatch } from "./components/log.js";
import { loadAppearance, applyAppearance } from "./components/appearance.js";
import { _SESSION_DEAD_RE, showSessionExpiredDialog, showAccountDialog, refreshSession } from "./components/session.js";
import { initTooltips, initMotionFeedback } from "./components/motion.js";
import { hydrateIcons } from "./components/icons.js";
import { bindSearch, toggleEngine, refreshMonitor } from "./pages/monitor.js";
import { refreshGrab } from "./pages/grab.js";
import { refreshPax } from "./pages/pax.js";
import { refreshSettings } from "./pages/settings.js";
import { refreshHistory } from "./pages/history.js";
import { refreshProblemLogs } from "./pages/errlog.js";


// ================= 推送订阅 =================
bridge.onPush((msg) => {
  const m = msg && msg.method, p = (msg && msg.params) || {};
  if (m === "log") {
    const items = Array.isArray(p.lines) ? p.lines : [{ line: p.line || "", tag: p.tag }];
    pushLogBatch(items);
    const line = items.map((x) => x.line || "").join("\n");
    // 引擎/下单自己发现会话失效（LOG.error 经 stderr→py-push 过来），比 60 秒一轮的
    // 会话看门狗更早。就地弹窗，否则只剩日志区一行小字，用户当成「点了没反应」。
    // 5 分钟冷却：看门狗和引擎会先后报同一件事，不能连着弹两次。
    if (_SESSION_DEAD_RE.test(line) && Date.now() - (S._expiredAt || 0) > 300000) {
      S._expiredAt = Date.now();
      showSessionExpiredDialog(line);
    }
  } else if (m === "backendDead") {
    // 主进程会自动拉起新后端（backendRestart 推送随后到）；这里只提示崩溃
    toast("后端已退出（code " + p.code + "），正在自动重启…", "err");
    pushLog("[系统] 后端已退出（code " + p.code + "），自动重启中", "err");
  } else if (m === "backendRestart") {
    const sc = $("#sessionChip");
    if (sc) { sc.querySelector("b").textContent = "后端重启中"; sc.querySelector("i").textContent = "请稍候"; sc.classList.remove("on"); }
  } else if (m === "backendRestarted") {
    const sc = $("#sessionChip");
    if (sc) { sc.querySelector("b").textContent = "后端已拉起"; sc.querySelector("i").textContent = "等待就绪…"; }
  } else if (m === "ready") {
    pushLog("[系统] 后端就绪（pid " + p.pid + "）", "info");
    refreshAll();
  } else if (m === "session") {
    // 后端在登录流程结束时推的「已登录/未完成」：立刻刷新账号显示，
    // 不用等 60 秒轮的 session 轮询（对话框关掉后界面还是「未登录」就出在这）
    refreshSession();
  } else if (m === "sessionExpired") {
    showSessionExpiredDialog(p.message || "");
  }
});

function openSettingsEntry() {
  goto("settings");
}
window.openSettingsPage = openSettingsEntry;

// Ctrl/⌘+F 聚焦搜索框：全局只挂一次（搜索框会被监控页重渲染替换）
document.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
    const cur = $("#globalSearch");
    if (!cur) return;
    e.preventDefault(); cur.focus(); cur.select();
  }
  if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key === ",") {
    e.preventDefault();
    openSettingsEntry();
  }
});

// 头像 = 登录入口（与会话卡同款）：已登录 → 乘车人，未登录 → 拉起登录
export async function doLogin() {
  toast("正在检查登录状态…");
  // relogin 未决期间抑制失效弹窗自动弹出：用户刚点了登录，看门狗推送 /
  // 引擎日志若抢先弹「登录已失效」，两个动作只会互相打架。RPC 一返回就
  // 清除——窗口开起来之后由后端 _LOGIN_GUARD 期间的推送抑制接棒。
  S._reloginPending = true;
  let r;
  try {
    r = await call("relogin").catch(() => null);
  } finally {
    S._reloginPending = false;
  }
  if (!r) return;
  if (r.running) { toast(r.message || "登录窗口已经打开了"); return; }
  if (r.already) {          // 会话其实还活着：说清楚，别拉窗口让用户看它一闪而过
    toast(r.message || "当前已登录");
    refreshSession();
    return;
  }
  toast(r.message || "已拉起浏览器");
  setTimeout(refreshSession, 5000);
}

export function bindGlobal() {
  initMotionFeedback(document);
  initTooltips();   // v4: 全局 Tooltip（延迟出现 / 淡入）
  // 窗口控制
  document.querySelectorAll("[data-win]").forEach((el) => el.onclick = () => bridge.win(el.dataset.win));
  // 窗口置顶（B7）：状态以主进程为准
  const pin = $("#btnPin");
  if (pin) {
    const syncPin = (on) => {
      pin.classList.toggle("on", !!on);
      pin.setAttribute("aria-pressed", String(!!on));
    };
    pin.onclick = async () => {
      const on = await bridge.top();
      syncPin(on);
      toast(on ? "窗口已置顶" : "已取消置顶");
    };
    if (bridge.onWinPin) bridge.onWinPin(syncPin);
  }
  // 小窗模式（B7 第二步）：主窗隐藏，小窗只放抢票结果与日志
  const mb = $("#btnMini");
  if (mb) mb.onclick = () => bridge.mini();
  // 页签
  document.querySelectorAll(".side-nav .nav-item").forEach((n) => {
    n.onclick = () => goto(n.dataset.page);
    // 键盘可达：div 导航项加 tabindex/role，Enter/Space 触发
    n.tabIndex = 0; n.setAttribute("role", "button");
    n.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); goto(n.dataset.page); } });
  });
  const settingsBtn = $("#btnSettings");
  if (settingsBtn) settingsBtn.onclick = openSettingsEntry;
  const chip = $("#sessionChip");
  // 头像 = 账号入口：一律弹账号小窗（登录/退出），不再跳乘车人页。
  // 乘车人是业务页，从侧栏进；点头像的人要的是「我是谁、怎么退」。
  if (chip) chip.onclick = () => showAccountDialog();
  const cl = $("#btnClearLog");
  if (cl) cl.onclick = () => { $("#logs").innerHTML = ""; toast("活动日志已清空"); };
  const logbar = $(".logbar");
  const logToggle = $("#btnToggleLog");
  if (logbar && logToggle) {
    const syncLogbar = () => {
      const open = !logbar.classList.contains("collapsed");
      logToggle.setAttribute("aria-expanded", String(open));
      logToggle.querySelector("span").textContent = open ? "收起" : "展开";
    };
    syncLogbar();
    logToggle.onclick = () => {
      S.appear.logOpen = !S.appear.logOpen;
      applyAppearance();
      syncLogbar();
      if (S.appear.logOpen) {
        const logs = $("#logs");
        if (logs) logs.scrollTop = logs.scrollHeight;
      }
    };
  }
  const mt = $("#monitorToggle");
  if (mt) mt.onclick = toggleEngine;
}

export async function refreshAll() {
  await Promise.allSettled([refreshMonitor(), refreshGrab(), refreshPax(), refreshSettings(), refreshSession(), refreshHistory(), refreshProblemLogs()]);
}
// 主进程关掉小窗后会调它对齐数据（主窗隐藏期间轮询被降频）
window.refreshAll = refreshAll;

// ================= 启动 =================
hydrateIcons(document);
loadAppearance();
bindGlobal();
bindSearch();
renderPage();
refreshAll();
// 窗口隐藏（打开迷你小窗/最小化）时停掉后台轮询，回到前台立刻对齐一次：
// 隐藏期间主窗的定时器仍会跑，白白和后端争 RPC 队列（2026-10-19 审查）。
// 后台轮询一律走 quiet（失败只吞不提示）：后端重启退避期间每秒失败弹一次
// toast + 写一行日志会刷屏并冲掉真实日志记录。refreshGrab 的 grabTicker
// 在其内部已固定 quiet，其余三个在这里传 opts。
setInterval(() => { if (!document.hidden && S.page === "monitor") refreshMonitor({ quiet: true }); }, 2000);
// 抢票页需要每秒倒计时；其他页面只需低频维护徽标与后台状态。进入抢票页时
// 由 registerPage 的 onEnter 立即刷新，避免切换到空数据界面。
let _grabOffPageTicks = 0;
setInterval(() => {
  if (document.hidden) return;
  if (S.page === "grab") {
    _grabOffPageTicks = 0;
    refreshGrab();
    return;
  }
  _grabOffPageTicks += 1;
  if (_grabOffPageTicks >= 5) {
    _grabOffPageTicks = 0;
    refreshGrab();
  }
}, 1000);
setInterval(() => { if (!document.hidden && S.page === "history") refreshHistory({ quiet: true }); }, 30000);
setInterval(() => { if (!document.hidden) refreshSession({ quiet: true }); }, 60000);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) refreshAll();
});
// B2：启动静默检查更新（未配置 update_url 时后端直接返回，无网络开销）
call("checkUpdate").then((r) => {
  if (r && r.has_new) { toast("发现新版本 " + r.version); pushLog("[更新] 发现新版本 " + r.version, "info"); }
}).catch(() => {});
