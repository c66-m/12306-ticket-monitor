/* 12306 抢票小窗 — account, focused tasks and filtered live events only. */
"use strict";

import { hydrateIcons, icon } from "./components/icons.js";
import { initMotionFeedback, bounceSymbol } from "./components/motion.js";
import { applySystemAccent } from "./components/system-accent.js";
import { applyMaterialTokens } from "./components/material.js";

const bridge = window.api;
const $ = (sel) => document.querySelector(sel);

const MINI_TAGS = ["[有票]", "[抢到]", "[错误]", "[冷却]", "[防重]", "[跳过]", "[会话]", "[状态]"];
const LOG_RE = /^\d{4}-\d{2}-\d{2} (\d{2}:\d{2}:\d{2}),\d+ \[\w+\] (.*)$/;
const MAX_LINES = 400, TRIM_LINES = 60;
const ACTIVE = ["monitoring", "retrying"];

let engineRunning = false, busy = false, lastSig = null;

function esc(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function statusMeta(status, label) {
  if (status === "success") return ["succ", label || "已抢到"];
  if (status === "ambiguous") return ["warn", label || "待核对"];
  if (status === "retrying") return ["warn", label || "重试中"];
  if (ACTIVE.includes(status)) return ["run", label || "监控中"];
  if (status === "failed") return ["fail", label || "失败"];
  if (status === "paused") return ["pause", label || "已暂停"];
  return ["canc", label || status || "未知"];
}

// ---------------- 外观：跟随系统，不再维护第二套主题状态 ----------------
let sysAppearance = { dark: null, reducedTransparency: false, highContrast: false, forcedColors: false };
let material = {};
try { material = JSON.parse(bridge.appearArgs || "{}") || {}; } catch (e) { material = {}; }
window.addEventListener("storage", (event) => {
  if (event.key !== "x12306.appear" && event.key !== null) return;
  try { material = JSON.parse(event.newValue || "{}") || {}; }
  catch (e) { material = {}; }
  applyAppearance();
});

function applyAppearance() {
  const rt = document.documentElement;
  rt.dataset.theme = sysAppearance.dark ? "dark" : "light";
  rt.dataset.reducedTransparency = String(!!sysAppearance.reducedTransparency);
  rt.dataset.highContrast = String(!!sysAppearance.highContrast);
  rt.dataset.forcedColors = String(!!sysAppearance.forcedColors);
  applyMaterialTokens(rt, material);
  // The companion window shares the main window's light neutral glass
  // material even when Windows is set to a dark colour scheme.
  applySystemAccent(rt);
}

function closeMini() {
  // Use the request-response bridge first so the close action cannot be lost
  // behind a native drag hit-test region. Keep miniWin for older preloads.
  if (bridge.miniClose) bridge.miniClose();
  else bridge.miniWin("close");
}

// ---------------- 日志 ----------------
function feedLog(line) {
  const raw = String(line || "").trim();
  if (!raw) return;
  const m = LOG_RE.exec(raw);
  const ts = m ? m[1] : new Date().toTimeString().slice(0, 8);
  const msg = m ? m[2] : raw;
  if (!MINI_TAGS.some((t) => msg.indexOf(t) >= 0)) return;
  const cls = msg.indexOf("[抢到]") >= 0 ? "t-bought"
    : msg.indexOf("[有票]") >= 0 ? "t-hit"
      : msg.indexOf("[错误]") >= 0 ? "t-err" : "";
  const tagMatch = /^(\[[^\]]+\])\s*(.*)$/.exec(msg);
  const tag = tagMatch ? tagMatch[1] : "事件";
  const body = tagMatch ? tagMatch[2] : msg;
  const box = $("#mLogs");
  const div = document.createElement("div");
  div.className = "mlog " + cls;
  div.innerHTML = '<time>' + esc(ts) + '</time><span class="mlog-tag">' + esc(tag) +
    '</span><span class="mlog-msg">' + esc(body) + "</span>";
  box.appendChild(div);
  while (box.children.length > MAX_LINES) {
    for (let i = 0; i < TRIM_LINES && box.firstChild; i++) box.firstChild.remove();
  }
  box.scrollTop = box.scrollHeight;
}

// ---------------- 任务与引擎 ----------------
function renderTasks(tasks) {
  const done = tasks.filter((t) => t.status === "success");
  const attn = tasks.filter((t) => t.status === "ambiguous");
  const live = tasks.filter((t) => ACTIVE.includes(t.status));
  const rows = done.concat(attn, live);
  const count = $("#mTaskCount");
  if (count) count.textContent = String(rows.length);
  const sig = (engineRunning ? "1|" : "0|") + JSON.stringify(rows.map((t) => [t.uid || t.name, t.name, t.status, t.message || "", t.status_label || ""]));
  if (sig === lastSig) return;
  lastSig = sig;
  const box = $("#mTasks");
  if (!rows.length) {
    box.innerHTML = '<div class="mini-empty mini-empty-rich">' +
      '<span class="mini-empty-icon" aria-hidden="true">' + icon(engineRunning ? "radar" : "ticket") + "</span>" +
      "<b>" + (engineRunning ? "正在等待结果" : "暂无重点任务") + "</b>" +
      "<span>" + (engineRunning ? "命中、待核对或运行中的任务会显示在这里。" : "在“直接抢票”创建任务后，结果会显示在这里。") + "</span>" +
      '<button class="btn btn-mini btn-tint mini-empty-action" type="button" data-mini-main>返回主窗口</button>' +
      "</div>";
    const back = box.querySelector("[data-mini-main]");
    if (back) back.onclick = closeMini;
    return;
  }
  box.innerHTML = rows.map((t) => {
    const meta = statusMeta(t.status, t.status_label);
    return '<div class="mini-task">' +
      '<span class="task-dot st-' + esc(t.status || "") + '" aria-hidden="true"></span>' +
      '<span class="mini-task-copy"><b>' + esc(t.name || "未命名任务") + "</b><span>" +
      esc(t.message || [t.from, t.to].filter(Boolean).join(" → ") || "等待结果") + "</span></span>" +
      '<span class="status ' + meta[0] + '">' + esc(meta[1]) + "</span></div>";
  }).join("");
}

function setEngine(on, count) {
  const wasRunning = engineRunning;
  engineRunning = !!on;
  const el = $("#mEngine");
  el.classList.toggle("on", engineRunning);
  $("#mEngineText").textContent = engineRunning ? ("监控中 · " + count + " 项") : "未启动";
  const toggle = $("#mToggle");
  toggle.textContent = engineRunning ? "停止监控" : "启动监控";
  toggle.className = "btn btn-mini " + (engineRunning ? "btn-ghost" : "btn-call");
  toggle.setAttribute("aria-pressed", String(engineRunning));
  if (wasRunning !== engineRunning) bounceSymbol(toggle, { lift: 1, scale: 1.05, duration: 360 });
}

async function refresh() {
  if (busy) return;
  busy = true;
  try {
    const r = await bridge.call("listMonitorTasks");
    const tasks = (r && r.tasks) || [];
    setEngine(r && r.engineRunning, tasks.filter((t) => ACTIVE.includes(t.status)).length);
    renderTasks(tasks);
  } catch (e) {
    $("#mEngineText").textContent = "后端未就绪";
    $("#mEngine").classList.remove("on");
  } finally {
    busy = false;
  }
  try {
    const a = await bridge.call("getAccount");
    const chip = $("#mAcc");
    const ok = !!(a && a.logged_in);
    $("#mAccName").textContent = ok ? ("已登录 " + (a.name || "")) : "未登录";
    $("#mAccSub").textContent = ok ? "会话有效 · 点击回主窗" : "点击回主窗登录";
    chip.classList.toggle("on", ok);
  } catch (e) { /* 忽略账号探测失败 */ }
}

// ---------------- 交互 ----------------
$("#mToggle").onclick = async () => {
  const wanted = !engineRunning;
  try {
    const r = await bridge.call(wanted ? "startEngine" : "stopEngine");
    const ok = !!(r && r.ok);
    if (!wanted && !ok) feedLog("[状态] 停止请求已发出，仍有任务在收尾");
    if (!wanted && ok) feedLog("[状态] 监控已停止");
    if (wanted && ok) feedLog("[状态] 监控已启动");
    refresh();
  } catch (e) {
    feedLog("[错误] " + String(e && e.message || e));
  }
};
$("#mEngine").onclick = closeMini;
$("#mAcc").onclick = closeMini;
$("#mTop").onclick = () => bridge.miniWin("top");
$("#mMin").onclick = () => bridge.miniWin("min");
$("#mBack").onclick = closeMini;
$("#mClose").onclick = closeMini;

bridge.onMiniPin((on) => {
  const btn = $("#mTop");
  btn.classList.toggle("on", !!on);
  btn.setAttribute("aria-pressed", String(!!on));
  btn.title = on ? "取消置顶" : "置顶";
});

bridge.onPush((msg) => {
  const m = msg && msg.method, p = (msg && msg.params) || {};
  if (m === "log") {
    const items = Array.isArray(p.lines) ? p.lines : [{ line: p.line || "", tag: p.tag }];
    items.forEach((item) => feedLog(item && item.line || ""));
  } else if (m === "backendDead") {
    $("#mEngineText").textContent = "后端已退出";
    $("#mEngine").classList.remove("on");
  } else if (m === "backendRestart") {
    $("#mEngineText").textContent = "后端重启中";
    $("#mEngine").classList.remove("on");
  } else if (m === "backendRestarted") {
    $("#mEngineText").textContent = "后端已拉起";
  } else if (m === "ready") {
    refresh();
  } else if (m === "sessionExpired") {
    feedLog("[会话] 登录已失效，请回主窗重新登录");
  }
});

if (bridge.sysAppearance) {
  bridge.sysAppearance().then((info) => {
    sysAppearance = Object.assign({}, sysAppearance, info || {});
    applyAppearance();
  }).catch(() => {});
  bridge.onSysAppearance((info) => {
    sysAppearance = Object.assign({}, sysAppearance, info || {});
    applyAppearance();
  });
} else if (bridge.sysTheme) {
  bridge.sysTheme().then((dark) => { sysAppearance.dark = !!dark; applyAppearance(); }).catch(() => {});
  bridge.onSysTheme((dark) => { sysAppearance.dark = !!dark; applyAppearance(); });
}

hydrateIcons(document);
initMotionFeedback(document);
applyAppearance();
refresh();
setInterval(refresh, 2000);
