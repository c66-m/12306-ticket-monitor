/* pages/grab.js —— 抢票任务页（卡片网格/任务表单/开售日期查询）。 */
import { S, call, renderPage, localDate, SEAT_CHOICES, registerPage } from "../store.js";
import { $, esc } from "../components/dom.js";
import { toast } from "../components/toast.js";
import { openModal, confirmBox } from "../components/modal.js";
import { stationInput, bindStation, resolveStation } from "../components/station.js";
import { openSaleQuery } from "../components/sale-query.js";
import { icon } from "../components/icons.js";
import { pageHeader, emptyState } from "../components/ui.js";
import { refreshPax } from "./pax.js";

const GRAB_POLL_DEFAULT = 1;
const GRAB_POLL_MIN = 1;
const GRAB_POLL_MAX = 60;

function readPollSeconds(input) {
  const value = Number(input && input.value);
  if (!Number.isFinite(value) || value < GRAB_POLL_MIN || value > GRAB_POLL_MAX) return null;
  return value;
}


// 储存任务选择器：独立浮层，不占用全局唯一 #modal 槽，避免冲掉正在填写的任务表单。
function openStoredTaskPicker(items, onPick) {
  const layer = document.createElement("div");
  layer.className = "stored-picker-overlay";
  const list = items.length
    ? '<div class="stored-list">' + items.map((x) =>
      '<button class="stored-item" data-stored-task="' + esc(x.id) + '"><span class="stored-route">' +
      esc(x.fromName) + " → " + esc(x.toName) + '</span><span class="muted">' +
      esc(x.travelDate) + " 乘车 · " + esc(x.saleAt) + ' 开售</span><span class="stored-fill">直接填入</span></button>').join("") + "</div>"
    : '<div class="muted stored-empty">暂无储存任务。先到「查询开售日期」储存想抢的日期。</div>';
  layer.innerHTML = '<div class="stored-picker glass glass-surface" role="dialog" aria-modal="true" aria-labelledby="storedPickTitle" aria-describedby="storedPickHint">' +
    '<div class="sec-head"><h3 id="storedPickTitle">储存任务</h3><button class="btn btn-mini btn-ghost" id="storedPickClose" type="button">关闭</button></div>' +
    '<div class="muted stored-picker-hint" id="storedPickHint">点一条即可填入出发站、到达站、乘车日期和开抢时间</div>' + list + "</div>";
  document.body.appendChild(layer);
  const dialog = layer.querySelector(".stored-picker");
  const underlying = $("#modal");
  const prevFocus = document.activeElement;
  const prevAriaHidden = underlying && underlying.getAttribute("aria-hidden");
  // 这是叠在任务表单上的第二层模态框。底层表单必须停止接收焦点和辅助技术
  // 浏览；浮层自己接管 Tab 循环、Esc、关闭后的焦点恢复，避免全局 #modal
  // 的焦点陷阱抢走按键。
  if (underlying) {
    underlying.inert = true;
    underlying.setAttribute("aria-hidden", "true");
  }
  let closed = false;
  const focusables = () => [...dialog.querySelectorAll("button, [href], input:not([type=hidden]), select, textarea, [contenteditable='true'], [tabindex]:not([tabindex='-1'])")]
    .filter((el) => !el.disabled && el.getClientRects().length > 0);
  const onKey = (e) => {
    e.stopPropagation();
    if (e.key === "Escape") {
      e.preventDefault();
      close();
      return;
    }
    if (e.key !== "Tab") return;
    const list = focusables();
    if (!list.length) {
      e.preventDefault();
      dialog.focus();
      return;
    }
    const first = list[0], last = list[list.length - 1];
    if (e.shiftKey && (document.activeElement === first || document.activeElement === dialog)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  };
  layer.addEventListener("keydown", onKey);
  const close = () => {
    if (closed) return;
    closed = true;
    layer.removeEventListener("keydown", onKey);
    layer.remove();
    if (underlying) {
      underlying.inert = false;
      if (prevAriaHidden === null) underlying.removeAttribute("aria-hidden");
      else underlying.setAttribute("aria-hidden", prevAriaHidden);
    }
    try { prevFocus && prevFocus.focus && prevFocus.focus(); } catch (e) { /* 窗口销毁中可忽略 */ }
  };
  layer.addEventListener("click", (e) => { if (e.target === layer) close(); });
  layer.querySelector("#storedPickClose").onclick = close;
  layer.querySelectorAll("[data-stored-task]").forEach((btn) => {
    btn.onclick = () => {
      const item = items.find((x) => x.id === btn.dataset.storedTask);
      if (item) { onPick(item); close(); }
    };
  });
  setTimeout(() => {
    const list = focusables();
    const firstItem = list.find((el) => el.matches("[data-stored-task]"));
    (firstItem || list[0] || dialog).focus();
  }, 0);
}


// ================= 抢票页 =================
export function renderGrab(root) {
  root.innerHTML =
    pageHeader("抢票任务", "定时开抢、席位识别与官方页面自动下单",
      '<button class="btn btn-mini btn-ghost" id="gSale">' + icon("calendar") + '<span>查询开售日期</span></button>' +
      '<button class="btn btn-mini btn-call" id="gNew">' + icon("plus") + '<span>创建抢票任务</span></button>') +
    '<div class="grid-3" id="gGrid"></div>';
  root.querySelector("#gNew").onclick = () => openGrabForm();
  root.querySelector("#gSale").onclick = () => openSaleQuery();
  renderGrabGrid(root.querySelector("#gGrid"));
}

// 抢票结果详情（A2 续）：后端 grabResult 返回内存中的完整 result 对象
export async function openGrabResult(t) {
  if (!t) return;
  const r = await call("grabResult", { id: t.id });
  const obj = r && r.result ? r.result : null;
  const body = obj
    ? '<pre class="mono" style="white-space:pre-wrap;max-height:50vh;overflow:auto;margin:0">' + esc(JSON.stringify(obj, null, 2)) + "</pre>"
    : '<div class="muted">详情已过期（后端重启或任务已清理）。<br>卡片上仍保留最后结果：' + esc(t.result_msg || "—") + "</div>";
  const { close } = openModal("<h3>抢票结果 · " + esc(t.name || t.id) + "</h3>" + body +
    '<div class="form-actions modal-footer-actions"><button class="btn btn-call" id="grOk">关闭</button></div>');
  document.querySelector("#grOk").onclick = close;
}

export function renderGrabGrid(el) {
  if (!S.grab.length) {
    el.innerHTML = emptyState("ticket", "还没有抢票任务", "点右上角「创建抢票任务」创建，到点自动开抢");
    return;
  }
  el.innerHTML = S.grab.map((t) => {
    const running = t.running;
    const hasRes = t.result_msg !== undefined && t.result_msg !== null && t.result_msg !== "";
    const amb = t.result_reason === "ambiguous" || t.status === "ambiguous";
    const st = t.status === "ok" ? "succ" : running ? "run" : amb ? "warn" : "pause";
    const stLabel = t.status === "ok" ? "已抢到" : running ? "抢票中" : amb ? "待核对" : "待命";
    return '<div class="card grab-card">' +
      '<div class="sec-head"><h3>' + esc(t.name || t.id) + '</h3><span class="status ' + st + '">' + stLabel + "</span></div>" +
      '<div class="g-count' + (running ? " running" : "") + '">' + esc(t.countdown || "—") + "</div>" +
      '<div class="muted" style="margin:4px 0">' + esc([t.from, t.to].filter(Boolean).join(" → ") || "未设区间") +
      (t.trains && t.trains.length ? " · " + esc(t.trains.join(",")) : "") +
      (t.transfer ? " · 中转两段同页" : "") + "</div>" +
      '<div class="muted">' + esc((t.seat_types || []).join("/") || "未选席别") + (t.armed ? " · 提醒已启用" : "") + (t.auto_fired ? " · 已自动触发" : "") + "</div>" +
      (hasRes
        ? '<div class="g-result ' + (t.result_ok ? "ok" : amb ? "warn" : "err") + '">' + icon(t.result_ok ? "check" : amb ? "alert" : "close") + "<span>" + esc(t.result_msg) + "</span>" +
          (t.result_at ? '<i class="muted">' + esc(t.result_at) + "</i>" : "") + "</div>"
        : "") +
      '<div class="form-actions">' +
      (running
        ? '<button class="btn btn-mini btn-ghost" data-g="stop">' + icon("stop") + "<span>停止</span></button>"
        : '<button class="btn btn-mini btn-tint" data-g="start">' + icon("play") + "<span>开抢</span></button>") +
      '<button class="btn btn-mini btn-ghost" data-g="edit">' + icon("edit") + "<span>编辑</span></button>" +
      (hasRes ? '<button class="btn btn-mini btn-ghost" data-g="detail">' + icon("document") + "<span>结果详情</span></button>" : "") +
      "</div></div>";
  }).join("");

  el.querySelectorAll("[data-g]").forEach((b) => {
    b.onclick = async () => {
      const card = b.closest(".grab-card");
      const idx = Array.from(el.children).indexOf(card);
      const t = S.grab[idx]; if (!t) return;
      if (b.dataset.g === "start") { await call("startGrab", { id: t.id }); toast("已开抢"); }
      if (b.dataset.g === "stop") { await call("stopGrab", { id: t.id }); toast("已停止"); }
      if (b.dataset.g === "edit") openGrabForm(t);
      if (b.dataset.g === "detail") openGrabResult(t);
      if (b.dataset.g === "start" || b.dataset.g === "stop") setTimeout(refreshGrab, 400);
    };
  });
}

// 抢票任务表单
export async function openGrabForm(edit) {
  // 预拉乘车人只是给表单备数据：refreshPax 内部已吞错保底，这里再兜一层，
  // 保证后端抖动时表单照样能打开（大不了乘车人列表为空/旧缓存）。
  if (!S.pax.length) { try { await refreshPax(); } catch (e) { /* 不挡开窗 */ } }
  const t = Object.assign({}, _DEFAULT_LC, edit || {});
  // 新建任务时把已储存的查询结果列在表单顶部；编辑旧任务不显示，避免误改已填内容。
  let storedTasks = [];
  if (!edit) {
    try {
      const sr = await call("listStoredTasks", {});
      storedTasks = (sr && sr.tasks) || [];
    } catch (e) { /* 后端抖动不挡开窗 */ }
  }
  // 逐车席别（车次 → Set<席别名>）：删除整排席别勾选后，唯一的席别入口
  const perTrain = {};
  const prioRaw = Array.isArray(t.seat_priority) ? t.seat_priority.join(",") : (t.seat_priority || "");
  prioRaw.split(/[,，、;；]+/).forEach((e) => {
    const i = e.indexOf("=");
    if (i > 0) {
      const code = e.slice(0, i).trim().toUpperCase();
      const set = perTrain[code] || (perTrain[code] = new Set());
      e.slice(i + 1).split(/[/\s]+/).filter(Boolean).forEach((s) => set.add(s));
    }
  });
  // 老任务兼容：无逐车规则但存了全局席别 → 每车按全局席别标记
  if (!Object.keys(perTrain).length && (t.seat_types || []).length && (t.trains || []).length)
    (t.trains || []).forEach((code) => { perTrain[String(code).toUpperCase()] = new Set(t.seat_types); });
  const storedPane = storedTasks.length
    ? '<div class="stored-list grab-stored-list">' + storedTasks.map((x) =>
      '<button class="stored-item" data-stored-inline="' + esc(x.id) + '"><span class="stored-route">' +
      esc(x.fromName) + " → " + esc(x.toName) + '</span><span class="muted">' +
      esc(x.travelDate) + " 乘车 · " + esc(x.saleAt) + ' 开售</span><span class="stored-fill">直接填入</span></button>').join("") + "</div>"
    : '<div class="muted grab-pane-hint">暂无储存任务。先到「查询开售日期」储存想抢的日期。</div>';

  const { modal, close: closeRaw } = openModal(
    '<div class="modal-head"><h3>' + (edit ? "编辑抢票任务" : "创建抢票任务") + "</h3>" +
    '<div class="modal-head-actions">' +
    (!edit ? '<button class="btn btn-mini btn-ghost" id="gStored" title="查看储存任务并回填">' + icon("bookmark") + "<span>储存任务</span></button>" : "") +
    "</div></div>" +
    '<div class="form-row"><label for="gName">任务名</label><span class="grab-name-row">' +
    '<input id="gName" value="' + esc(t.name || "") + '">' +
    (edit ? '<button class="btn btn-mini btn-ghost" id="gRename">改名</button>' : "") +
    "</span></div>" +
    '<div class="grab-searchbar">' +
    '<div class="grab-field grow"><label for="station-input-gfrom">出发站</label>' + stationInput("gfrom", t.from) + "</div>" +
    '<div class="grab-field date"><label for="gDate">日期</label><input type="date" id="gDate" value="' + esc(t.date || "") + '"></div>' +
    '<button class="btn btn-ghost grab-swap" id="gSwap" type="button" title="交换出发 / 到达站" aria-label="交换出发与到达站">' + icon("swap") + "</button>" +
    '<div class="grab-field grow"><label for="station-input-gto">到达站</label>' + stationInput("gto", t.to) + "</div>" +
    '<div class="grab-field date"><label for="gDateTo">截止日期（可选）</label><input type="date" id="gDateTo" value="' + esc(t.date_to || "") + '"></div>' +
    '<button class="btn btn-call grab-query" id="gQuery" type="button" title="按出发/到达站与日期查询余票，识别各车次席别">' + icon("search") + "<span>查询</span></button>" +
    "</div>" +
    '<div class="grab-trains"><div class="form-row"><label for="gTrains">车次与席别（直达在上，中转换乘在下）</label>' +
    '<input id="gTrains" class="grab-train-input" readonly placeholder="查询后点车次加入，再点席别标签；直达与中转会同时显示" value="' + esc((t.trains || []).join(", ")) + '">' +
    "</div>" +
    '<div class="grab-tabs" role="tablist" aria-label="抢票任务内容">' +
    '<button class="grab-tab on" id="grab-tab-query" data-tab="query" type="button" role="tab" aria-selected="true" aria-controls="gQueryWorkspace" tabindex="0">查询</button>' +
    (!edit ? '<button class="grab-tab" id="grab-tab-stored" data-tab="stored" type="button" role="tab" aria-selected="false" aria-controls="gStoredPane" tabindex="-1">储存任务</button>' : "") +
    "</div>" +
    '<div class="grab-pane query-workspace" id="gQueryWorkspace" role="tabpanel" aria-labelledby="grab-tab-query" tabindex="0">' +
    '<section class="grab-result-section" aria-labelledby="grab-result-direct-title">' +
    '<div class="grab-result-head"><b id="grab-result-direct-title">直达车次</b><span id="gDirectCount"></span></div>' +
    '<div class="mt-qresult" id="gQResult"><div class="muted grab-pane-hint">填好出发站、到达站和日期后点「查询」，直达车次会显示在这里。</div></div>' +
    "</section>" +
    '<section class="grab-result-section" aria-labelledby="grab-result-transfer-title">' +
    '<div class="grab-result-head"><b id="grab-result-transfer-title">中转换乘</b><span id="gTransferCount"></span></div>' +
    '<div class="transfer-bar"><div class="grab-field grow"><label for="station-input-gmid">指定中转站（可选，留空由官方推荐）</label>' + stationInput("gmid", "") + "</div>" +
    '<button class="btn btn-ghost" id="gTransferQuery" type="button" title="按当前指定的中转站重新查询">' + icon("swap") + "<span>指定站查询</span></button></div>" +
    '<div class="mt-qresult" id="gTResult"><div class="muted grab-pane-hint">点「查询」后，中转方案会排在直达车次下方。</div></div>' +
    "</section>" +
    "</div>" +
    (!edit ? '<div class="grab-pane hidden" id="gStoredPane" role="tabpanel" aria-labelledby="grab-tab-stored" tabindex="0" hidden>' + storedPane + "</div>" : "") +
    "</div>" +
    '<div class="form-grid grab-timegrid">' +
    '<div class="form-row"><label for="gStart">开抢时间（可选，留空 = 保存后立即开抢）</label><input type="datetime-local" id="gStart" value="' + esc((t.start_time || "").replace(" ", "T")) + '"></div>' +
    '<div class="form-row"><label for="gRemind">提前提醒（分钟）</label><input type="number" id="gRemind" value="' + esc(t.remind_minutes ?? 10) + '"></div>' +
    "</div>" +
    '<details class="grab-advanced"><summary>高级设置</summary><div class="form-grid">' +
    '<div class="form-row"><label for="gWarm">预热窗口（分钟）</label><input type="number" id="gWarm" value="' + esc(t.warm_minutes ?? 10) + '"></div>' +
    '<div class="form-row"><label for="gPoll">轮询间隔（1–60 秒）</label><input type="number" id="gPoll" min="1" max="60" step="0.5" value="' + esc(t.poll_seconds ?? GRAB_POLL_DEFAULT) + '"></div>' +
    "</div></details>" +
    '<div class="form-row"><span class="form-group-label" id="gPaxLabel">乘车人</span><div id="gPax" class="pax-grid" role="group" aria-labelledby="gPaxLabel">' +
    S.pax.map((p) =>
      '<div class="pax-item"><label class="check' + ((t.passenger_names || []).includes(p.name) ? " on" : "") + '"><input type="checkbox" value="' + esc(p.name) + '"' + ((t.passenger_names || []).includes(p.name) ? " checked" : "") + ">" + esc(p.name) + '</label>' +
      '<select class="gpax-purpose" aria-label="' + esc(p.name) + '的票种"><option value="ADULT"' + (((t.pax_purpose || {})[p.name] || "ADULT") === "ADULT" ? " selected" : "") + '>成人票</option><option value="0X00"' + (((t.pax_purpose || {})[p.name] || "") === "0X00" ? " selected" : "") + '>学生票</option></select></div>').join("") +
    (S.pax.length ? "" : '<span class="muted">暂无乘车人</span>') + "</div></div>" +
    '<div class="form-actions grab-actions modal-footer-actions"><span class="grab-selected muted" id="gSelected">未选择车次</span>' +
    '<button class="btn btn-ghost" id="gCancel">取消</button>' +
    (edit ? '<button class="btn btn-ghost" id="gDelete">删除</button>' : "") +
    '<button class="btn btn-call" id="gSave">' + (edit ? "保存" : "创建") + "</button></div>");
  modal.classList.add("grab-form");
  const close = () => { modal.classList.remove("grab-form"); closeRaw(); };
  $("#overlay").onclick = (e) => { if (e.target.id === "overlay") close(); };

  modal.querySelector("#gCancel").onclick = close;
  bindStation(modal, "gfrom", t.from || "", t.fromCode || "");
  bindStation(modal, "gto", t.to || "", t.toCode || "");
  bindStation(modal, "gmid", "", "");

  // 顶栏交换：只换站名与站码，不动日期
  const swapBtn = modal.querySelector("#gSwap");
  if (swapBtn) swapBtn.onclick = () => {
    const a = modal.querySelector('[data-st="gfrom"] input');
    const b = modal.querySelector('[data-st="gto"] input');
    if (!a || !b) return;
    const tv = a.value; a.value = b.value; b.value = tv;
    const tc = S._stgfrom; S._stgfrom = S._stgto; S._stgto = tc;
    toast("已交换出发 / 到达");
  };

  // 查询 / 储存任务两个 tab：查询面板与储存任务列表互斥显示
  const activateTab = (name) => {
    modal.querySelectorAll(".grab-tab").forEach((b) => {
      const on = b.dataset.tab === name;
      b.classList.toggle("on", on);
      b.setAttribute("aria-selected", String(on));
      b.tabIndex = on ? 0 : -1;
    });
    const qp = modal.querySelector("#gQueryWorkspace");
    const sp = modal.querySelector("#gStoredPane");
    [[qp, "query"], [sp, "stored"]].forEach(([pane, key]) => {
      if (!pane) return;
      const show = name === key;
      pane.classList.toggle("hidden", !show);
      pane.hidden = !show;
      pane.setAttribute("aria-hidden", String(!show));
    });
  };
  const grabTabs = [...modal.querySelectorAll(".grab-tab")];
  grabTabs.forEach((b, i) => {
    b.onclick = () => activateTab(b.dataset.tab);
    b.addEventListener("keydown", (e) => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
      e.preventDefault();
      let next = i;
      if (e.key === "ArrowRight") next = (i + 1) % grabTabs.length;
      else if (e.key === "ArrowLeft") next = (i - 1 + grabTabs.length) % grabTabs.length;
      else if (e.key === "Home") next = 0;
      else if (e.key === "End") next = grabTabs.length - 1;
      grabTabs[next].focus();
      grabTabs[next].click();
    });
  });

  // 摘要条：显示当前已选车次数，避免用户忘了点席别
  const refreshSelected = () => {
    const inp = modal.querySelector("#gTrains");
    const n = (inp.value || "").split(/[,，\s]+/).filter(Boolean).length;
    const el = modal.querySelector("#gSelected");
    if (el) el.textContent = n ? "已选 " + n + " 趟车次" : "未选择车次";
  };
  refreshSelected();

  // 点储存任务按钮：弹独立列表，选中后回填站名/站码/乘车日期/开抢时间，表单不丢。
  const applyStoredTask = (item) => {
    const fromInput = modal.querySelector('[data-st="gfrom"] input');
    const toInput = modal.querySelector('[data-st="gto"] input');
    if (fromInput) fromInput.value = item.fromName || "";
    if (toInput) toInput.value = item.toName || "";
    S["_stgfrom"] = { name: item.fromName || "", code: item.fromCode || "" };
    S["_stgto"] = { name: item.toName || "", code: item.toCode || "" };
    modal.querySelector("#gDate").value = item.travelDate || "";
    modal.querySelector("#gStart").value = (item.saleAt || "").replace(" ", "T").slice(0, 16);
    activateTab("query");
    modal.scrollTop = 0;
    toast("已直接填入储存任务");
  };
  const storedBtn = modal.querySelector("#gStored");
  if (storedBtn) storedBtn.onclick = () => openStoredTaskPicker(storedTasks, applyStoredTask);
  modal.querySelectorAll("[data-stored-inline]").forEach((btn) => {
    btn.onclick = () => {
      const item = storedTasks.find((x) => x.id === btn.dataset.storedInline);
      if (!item) return;
      applyStoredTask(item);
    };
  });

  // 改名：编辑弹窗内独立按钮（复用 openRenameForm 逻辑）
  const renameBtn = modal.querySelector("#gRename");
  if (renameBtn && edit) {
    renameBtn.onclick = async () => {
      const name = modal.querySelector("#gName").value.trim();
      if (!name) return toast("请填写任务名", "err");
      const r = await call("renameGrabTask", { id: edit.id, name });
      if (r && r.error) return toast(r.error, "err");
      toast("已改名");
      close();
      refreshGrab();
    };
  }

  // 删除：编辑弹窗底部普通样式按钮（不套红色）
  const delBtn = modal.querySelector("#gDelete");
  if (delBtn && edit) {
    delBtn.onclick = async () => {
      if (!await confirmBox("删除", "删除抢票任务「" + (edit.name || edit.id) + "」？")) return;
      await call("deleteGrabTask", { id: edit.id });
      toast("已删除");
      close();
      refreshGrab();
    };
  }

  // 直达车次：与中转共用同一个「查询」工作区和结果切换。
  const renderDirectTrains = (qRes, trains, date) => {
    if (!trains.length) {
      qRes.innerHTML = '<div class="muted grab-empty-result">' + esc(date) + " 没有直达车次，请看下方中转换乘方案。</div>";
      return;
    }
    const pickedCodes = (modal.querySelector("#gTrains").value || "").split(/[,，\s]+/).filter(Boolean).map((x) => x.toUpperCase());
    qRes.innerHTML = trains.map((tr) => {
      const sel = perTrain[tr.trainCode] || new Set();
      const seatChips = (tr.seats || []).map((s) => {
        const on = sel.has(s.name);
        const body = esc(s.name) + (s.count ? " " + esc(s.count) : "");
        if (s.state === "sold") return '<span class="seat sold">' + body + "</span>";
        return '<button type="button" class="seat ' + esc(s.state) + ' pick' + (on ? " on" : "") + '" data-seat="' + esc(s.name) +
          '" aria-pressed="' + String(on) + '">' + body + "</button>";
      }).join("");
      const picked = pickedCodes.includes(tr.trainCode);
      return '<div class="train mt-train' + (picked ? " sel" : "") + '" data-code="' + esc(tr.trainCode) + '" data-kind="direct">' +
        '<button type="button" class="mt-train-pick" aria-pressed="' + String(picked) + '" title="选择或取消车次；席别可单独选择">' +
        '<span class="top"><span class="no">' + esc(tr.trainCode) + '</span><span class="route-kind direct">直达</span>' +
        '<span class="dur">' + esc(tr.startTime) + " → " + esc(tr.arriveTime) + "</span></span>" +
        '<span class="train-route">' + esc(tr.fromName || "出发站") + " → " + esc(tr.toName || "到达站") +
        (tr.duration ? " · 全程 " + esc(tr.duration) : "") + "</span></button>" +
        '<div class="seats">' + seatChips + "</div></div>";
    }).join("");
    qRes.querySelectorAll(".mt-train").forEach((el) => {
      const pick = el.querySelector(".mt-train-pick");
      pick.onclick = () => {
        const inp = modal.querySelector("#gTrains");
        const cur = inp.value.split(/[,，\s]+/).filter(Boolean);
        const i = cur.map((x) => x.toUpperCase()).indexOf(el.dataset.code);
        const selected = i < 0;
        if (selected) { cur.push(el.dataset.code); el.classList.add("sel"); toast("已加入车次 " + el.dataset.code + "，请选择席别"); }
        else { cur.splice(i, 1); el.classList.remove("sel"); delete perTrain[el.dataset.code]; toast("已移除车次 " + el.dataset.code); }
        pick.setAttribute("aria-pressed", String(selected));
        inp.value = cur.join(", ");
        refreshSelected();
      };
      el.querySelectorAll(".seat.pick").forEach((ch) => ch.onclick = () => {
        const set = perTrain[el.dataset.code] || (perTrain[el.dataset.code] = new Set());
        const name = ch.dataset.seat;
        if (set.has(name)) set.delete(name); else set.add(name);
        const on = set.has(name);
        ch.classList.toggle("on", on);
        ch.setAttribute("aria-pressed", String(on));
        if (!set.size) delete perTrain[el.dataset.code];
      });
    });
  };

  const queryDirect = async (from, to, date) => {
    const qRes = modal.querySelector("#gQResult");
    const count = modal.querySelector("#gDirectCount");
    const seq = ++directQuerySeq;
    count.textContent = "";
    qRes.innerHTML = '<div class="muted grab-empty-result">查询直达车次中…</div>';
    try {
      const r = await call("queryTickets", { fromCode: from.code, toCode: to.code, date, purpose: "ADULT" });
      if (seq !== directQuerySeq) return { count: 0, stale: true };
      if (r && r.error) {
        qRes.innerHTML = '<div class="muted grab-empty-result">' + esc(r.error) + "</div>";
        return { count: 0 };
      }
      const trains = r.trains || [];
      renderDirectTrains(qRes, trains, date);
      count.textContent = trains.length ? String(trains.length) : "";
      return { count: trains.length };
    } catch (e) {
      if (seq !== directQuerySeq) return { count: 0, stale: true };
      qRes.innerHTML = '<div class="muted grab-empty-result">直达查询失败：' + esc(e.message || e) + "</div>";
      return { count: 0 };
    }
  };

  // ---- 中转（同官网「中转换乘」）：可选指定中转站，展示两段方案，选中后两段同页一次支付 ----
  let transferPlans = [];
  const transferSeats = {};   // 方案序号 -> [Set(第一程席别), Set(第二程席别)]
  const preferredSeat = (seats) => {
    const order = ["二等座", "硬座", "硬卧", "软卧", "一等座", "商务座", "无座"];
    for (const n of order) if (seats.some((s) => s.name === n && s.state === "ok")) return n;
    const first = seats.find((s) => s.state === "ok");
    return first ? first.name : "";
  };
  const renderTransferPlans = (qRes, plans) => {
    transferPlans = plans;
    Object.keys(transferSeats).forEach((k) => delete transferSeats[k]);
    if (!plans.length) {
      qRes.innerHTML = '<div class="muted grab-empty-result">没有查到中转方案，换个日期或指定中转站试试。</div>';
      return;
    }
    qRes.innerHTML = plans.map((p, i) => {
      transferSeats[i] = p.legs.map((leg) => {
        const s = preferredSeat(leg.seats || []);
        return new Set(s ? [s] : []);
      });
      const legs = p.legs.map((leg, li) => {
        const legHtml = '<div class="transfer-leg" data-plan="' + i + '" data-leg="' + li + '">' +
          '<div class="transfer-leg-head"><span class="leg-order">第' + (li + 1) + '程</span><b class="no">' + esc(leg.trainCode) +
          '</b><span class="route-kind transfer">中转</span>' +
          '<span class="dur">' + esc(leg.startTime) + " → " + esc(leg.arriveTime) + "</span>" +
          (leg.duration ? '<span class="muted">全程 ' + esc(leg.duration) + "</span>" : "") + "</div>" +
          '<div class="transfer-leg-route"><b>' + esc(leg.fromName) + " → " + esc(leg.toName) + "</b></div>" +
          '<div class="seats">' + (leg.seats || []).map((s) => {
          const on = transferSeats[i][li].has(s.name);
          const body = esc(s.name) + (s.count ? " " + esc(s.count) : "");
          if (s.state === "sold") return '<span class="seat sold">' + body + "</span>";
          return '<button type="button" class="seat ' + esc(s.state) + ' pick' + (on ? " on" : "") + '" data-seat="' + esc(s.name) +
            '" aria-pressed="' + String(on) + '">' + body + "</button>";
        }).join("") + "</div></div>";
        const stop = li < p.legs.length - 1
          ? '<div class="transfer-wait"><span>中间停靠</span><b>' + esc(p.middleName || leg.toName || "中转站") + '</b>' +
            '<span>' + (p.waitTime ? "等待换乘 " + esc(p.waitTime) : "等待换乘时间待定") + "</span></div>"
          : "";
        return legHtml + stop;
      }).join("");
      return '<div class="transfer-item" data-plan="' + i + '">' +
        '<div class="transfer-head"><span class="route-kind transfer">中转</span><b>' +
        esc(p.fromName || p.legs[0].fromName) + " → " + esc(p.toName || p.legs[p.legs.length - 1].toName) + "</b>" +
        '<span class="muted">' + (p.sameTrain ? "同车换乘" : p.sameStation ? "同站换乘" : "换站换乘") +
        (p.totalTime ? " · 全程 " + esc(p.totalTime) : "") + "</span>" +
        '<span class="transfer-time">' + esc(p.startTime) + " → " + esc(p.arriveTime) + "</span></div>" +
        '<div class="transfer-legs">' + legs + "</div>" +
        '<div class="form-actions"><button class="btn btn-mini btn-call" data-adopt="' + i + '">抢这趟中转（两段同页）</button></div></div>';
    }).join("");
    qRes.querySelectorAll(".transfer-item").forEach((item) => {
      item.querySelectorAll(".transfer-leg .seat.pick").forEach((ch) => {
        ch.onclick = () => {
          const i = Number(item.dataset.plan);
          const li = Number(ch.closest(".transfer-leg").dataset.leg);
          const set = transferSeats[i][li];
          const name = ch.dataset.seat;
          // 官方中转确认页每段只能选一个席别：点新的即替换旧的
          if (set.has(name)) return;
          set.clear(); set.add(name);
          ch.closest(".seats").querySelectorAll(".seat").forEach((x) => {
            x.classList.toggle("on", x === ch);
            if (x.matches(".seat.pick")) x.setAttribute("aria-pressed", String(x === ch));
          });
        };
      });
    });
    qRes.querySelectorAll("[data-adopt]").forEach((btn) => {
      btn.onclick = () => adoptTransfer(Number(btn.dataset.adopt));
    });
    qRes.scrollTop = 0;
  };
  const adoptTransfer = async (i) => {
    const plan = transferPlans[i];
    if (!plan) return;
    const seats = (transferSeats[i] || []).map((set) => Array.from(set)[0] || "");
    for (let li = 0; li < plan.legs.length; li++) {
      if (!seats[li]) {
        toast("请为第 " + (li + 1) + " 程点选一个席别", "err");
        return;
      }
    }
    const pax = Array.from(modal.querySelectorAll("#gPax input:checked")).map((x) => x.value);
    if (!pax.length) return toast("请勾选乘车人", "err");
    const base = modal.querySelector("#gName").value.trim() || ("任务 " + (S.grab.length + 1));
    const date = modal.querySelector("#gDate").value || localDate();
    const dateTo = modal.querySelector("#gDateTo").value;
    const st = modal.querySelector("#gStart").value;
    // 注意：confirmBox 会复用并重建全局 modal 容器，确认后原表单节点已销毁，
    // 所以这些输入值必须在 confirm 之前取出。
    const remindMin = Number(modal.querySelector("#gRemind").value) || 10;
    const warmMin = Number(modal.querySelector("#gWarm").value) || 10;
    const pollSec = readPollSeconds(modal.querySelector("#gPoll"));
    if (pollSec == null) return toast("轮询间隔需在 1–60 秒之间", "err");
    const paxPurpose = {};
    modal.querySelectorAll("#gPax .pax-item").forEach((row) => {
      const cb = row.querySelector("input:checked");
      if (cb) paxPurpose[cb.value] = row.querySelector("select").value;
    });
    const transfer = {
      middleCode: plan.middleCode || "",
      middleName: plan.middleName || "",
      legs: plan.legs.map((l) => ({
        trainCode: l.trainCode, fromName: l.fromName, toName: l.toName,
        fromCode: l.fromCode, toCode: l.toCode,
      })),
      seats: seats.slice(),
    };
    if (!await confirmBox("中转抢票（两段同页）",
      "将按 12306 官方中转下单：\n" +
      plan.legs.map((l, n) => (n + 1) + "程 " + l.trainCode + " " + l.fromName + "→" + l.toName + "（" + seats[n] + "）").join("\n") +
      "\n两段同页勾选、一次支付；不再拆成两个单程任务。")) return;
    const makeId = () => (crypto && crypto.randomUUID ? crypto.randomUUID().replace(/-/g, "").slice(0, 8) : Date.now().toString(16) + Math.random().toString(16).slice(2, 5));
    const task = Object.assign({}, _DEFAULT_LC, {
      id: makeId(),
      name: base,
      from: plan.legs[0].fromName, to: plan.legs[plan.legs.length - 1].toName,
      fromCode: plan.legs[0].fromCode, toCode: plan.legs[plan.legs.length - 1].toCode,
      date, date_to: dateTo,
      trains: plan.legs.map((l) => l.trainCode),
      seat_types: seats.slice(),
      seat_priority: "",
      start_time: st ? st.replace("T", " ") + ":00" : "",
      remind_minutes: remindMin,
      warm_minutes: warmMin,
      poll_seconds: pollSec,
      passenger_names: pax, pax_purpose: paxPurpose,
      transfer,
      status: "idle",
    });
    const saved = await call("saveGrabTask", task);
    if (saved && saved.error) return toast("保存失败：" + saved.error, "err");
    if (!task.start_time) {
      const started = await call("startGrab", { id: task.id });
      if (started && started.error) toast("已保存，但自动开抢失败：" + started.error, "err");
    }
    toast("已创建中转抢票任务（两段同页）");
    close();
    refreshGrab();
  };

  let directQuerySeq = 0;
  let transferQuerySeq = 0;
  let combinedQuerySeq = 0;
  const queryTransfer = async (from, to, date, mid) => {
    const qRes = modal.querySelector("#gTResult");
    const count = modal.querySelector("#gTransferCount");
    const seq = ++transferQuerySeq;
    count.textContent = "";
    qRes.innerHTML = '<div class="muted grab-empty-result">查询中转方案中…</div>';
    try {
      const r = await call("queryTransfer", {
        fromCode: from.code, toCode: to.code, date,
        middleCode: mid ? mid.code : "", purpose: "ADULT",
      });
      if (seq !== transferQuerySeq) return { count: 0, stale: true };
      if (r && r.error) {
        qRes.innerHTML = '<div class="muted grab-empty-result">' + esc(r.error) + "</div>";
        return { count: 0 };
      }
      const plans = r.plans || [];
      renderTransferPlans(qRes, plans);
      count.textContent = plans.length ? String(plans.length) : "";
      const chips = (r.middleStations || []).slice(0, 12);
      if (chips.length && qRes.firstChild) {
        const bar = document.createElement("div");
        bar.className = "mid-chips";
        bar.innerHTML = '<span class="muted">推荐中转站：</span>' + chips.map((s) =>
          '<button class="btn btn-mini btn-ghost" data-mid="' + esc(s.code) + '" data-midname="' + esc(s.name) + '">' + esc(s.name) + "</button>").join("");
        qRes.insertBefore(bar, qRes.firstChild);
        bar.querySelectorAll("[data-mid]").forEach((b) => {
          b.onclick = () => {
            const midInput = modal.querySelector('[data-st="gmid"] input');
            if (midInput) midInput.value = b.dataset.midname;
            S["_stgmid"] = { name: b.dataset.midname, code: b.dataset.mid };
            queryTransfer(from, to, date, S["_stgmid"]);
          };
        });
      }
      return { count: plans.length };
    } catch (e) {
      if (seq !== transferQuerySeq) return { count: 0, stale: true };
      qRes.innerHTML = '<div class="muted grab-empty-result">中转查询失败：' + esc(e.message || e) + "</div>";
      return { count: 0 };
    }
  };

  const readTransferMiddle = async () => {
    const midInput = modal.querySelector('[data-st="gmid"] input');
    let mid = null;
    if (midInput && midInput.value.trim()) {
      mid = await resolveStation(modal, "gmid");
      if (!mid) { toast("中转站没匹配上，换个写法试试", "err"); midInput.focus(); return null; }
    }
    return mid || { code: "", name: "" };
  };

  const runCombinedQuery = async () => {
    const seq = ++combinedQuerySeq;
    const from = await resolveStation(modal, "gfrom"), to = await resolveStation(modal, "gto");
    if (!from || !to) {
      toast("请先填有效的出发站和到达站再查询", "err");
      modal.querySelector('[data-st="' + (!from ? "gfrom" : "gto") + '"] input').focus();
      return;
    }
    if (from.code === to.code) return toast("出发站和到达站不能相同", "err");
    const mid = await readTransferMiddle();
    if (mid == null) return;
    const dateInput = modal.querySelector("#gDate");
    const date = dateInput.value || localDate();
    if (!dateInput.value) dateInput.value = date;
    activateTab("query");
    modal.querySelector("#gQResult").innerHTML = '<div class="muted grab-empty-result">正在同时查询直达车次与中转方案…</div>';
    modal.querySelector("#gTResult").innerHTML = '<div class="muted grab-empty-result">正在同时查询直达车次与中转方案…</div>';
    await Promise.all([
      queryDirect(from, to, date),
      queryTransfer(from, to, date, mid),
    ]);
    if (seq !== combinedQuerySeq) return;
  };

  modal.querySelector("#gQuery").onclick = runCombinedQuery;
  modal.querySelector("#gTransferQuery").onclick = async () => {
    ++combinedQuerySeq;
    const from = await resolveStation(modal, "gfrom"), to = await resolveStation(modal, "gto");
    if (!from || !to) return toast("请先填有效的出发站和到达站", "err");
    if (from.code === to.code) return toast("出发站和到达站不能相同", "err");
    const mid = await readTransferMiddle();
    if (mid == null) return;
    const dateInput = modal.querySelector("#gDate");
    const date = dateInput.value || localDate();
    if (!dateInput.value) dateInput.value = date;
    activateTab("query");
    await queryTransfer(from, to, date, mid);
  };

  modal.querySelectorAll("#gPax label.check").forEach((l) => {
    l.addEventListener("change", () => l.classList.toggle("on", l.querySelector("input").checked));
  });

  modal.querySelector("#gSave").onclick = async () => {
    const from = await resolveStation(modal, "gfrom"), to = await resolveStation(modal, "gto");
    if (!from || !to) return toast("请选择出发站和到达站", "err");
    const date = modal.querySelector("#gDate").value;
    if (!date) return toast("请选择日期", "err");
    const pollSec = readPollSeconds(modal.querySelector("#gPoll"));
    if (pollSec == null) return toast("轮询间隔需在 1–60 秒之间", "err");
    const trains = modal.querySelector("#gTrains").value.split(/[,，\s]+/).filter(Boolean).map((x) => x.toUpperCase());
    if (!trains.length) { toast("请点「查询」并选择要抢的车次", "err"); modal.querySelector("#gQuery").scrollIntoView({ block: "center" }); return; }
    for (const code of trains) {
      if (!(perTrain[code] && perTrain[code].size)) {
        toast("请为车次 " + code + " 选择席别（点击查询结果中该车的席别标签）", "err");
        modal.querySelector("#gQResult").scrollIntoView({ block: "center" });
        return;
      }
    }
    // seat_types=并集；各车席别集合相同时只存并集，否则生成「车次=席别」专属规则
    const unionSet = new Set(); trains.forEach((code) => perTrain[code].forEach((s) => unionSet.add(s)));
    const seats = SEAT_CHOICES.filter((s) => unionSet.has(s));
    const perSets = trains.map((code) => [...perTrain[code]].join("/"));
    const seat_priority = perSets.every((x) => x === perSets[0]) ? "" : trains.map((code, i) => code + "=" + perSets[i]).join(",");
    const pax = Array.from(modal.querySelectorAll("#gPax input:checked")).map((x) => x.value);
    if (!pax.length) return toast("请勾选乘车人", "err");
    const paxPurpose = {};
    modal.querySelectorAll("#gPax .pax-item").forEach((row) => {
      const cb = row.querySelector("input:checked");
      if (cb) paxPurpose[cb.value] = row.querySelector("select").value;
    });
    const st = modal.querySelector("#gStart").value;
    const task = Object.assign({}, _DEFAULT_LC, {
      id: edit ? edit.id : (crypto && crypto.randomUUID ? crypto.randomUUID().replace(/-/g, "").slice(0, 8) : Date.now().toString(16)),
      name: modal.querySelector("#gName").value.trim() || ("任务 " + (S.grab.length + 1)),
      from: from.name, to: to.name, fromCode: from.code, toCode: to.code,
      date, date_to: modal.querySelector("#gDateTo").value,
      trains,
      seat_types: seats, seat_priority,
      start_time: st ? st.replace("T", " ") + ":00" : "",
      remind_minutes: Number(modal.querySelector("#gRemind").value) || 10,
      warm_minutes: Number(modal.querySelector("#gWarm").value) || 10,
      poll_seconds: pollSec,
      passenger_names: pax, pax_purpose: paxPurpose,
      transfer: edit && edit.transfer ? edit.transfer : undefined,
      status: edit ? edit.status : "idle",
    });
    const saved = await call("saveGrabTask", task);
    if (saved && saved.error) return toast("保存失败：" + saved.error, "err");
    close();
    if (!edit && !task.start_time) {
      const started = await call("startGrab", { id: task.id });
      if (started && started.error) { toast("已保存，但自动开抢失败：" + started.error, "err"); refreshGrab(); return; }
      toast("已保存并开始抢票");
    } else {
      toast("已保存");
    }
    refreshGrab();
  };
}

// 秒级刷新只在「除倒计时以外的内容」变化时重建整页；只变倒计时就原地改文本
export let _grabSig = "";

export function grabSig(tasks) {
  return JSON.stringify(tasks.map((t) => [t.id, t.name, t.from, t.to,
    t.trains, t.seat_types, t.running, t.status, t.result_msg, t.result_ok,
    t.result_at, t.armed, t.auto_fired]));
}

export function updateGrabCountdowns() {
  const grid = $("#gGrid");
  if (!grid) return;
  for (let i = 0; i < grid.children.length && i < S.grab.length; i++) {
    const el = grid.children[i].querySelector(".g-count");
    const txt = S.grab[i].countdown || "—";
    if (el && el.textContent !== txt) el.textContent = txt;
  }
}

export async function refreshGrab() {
  if (S.grabBusy) return;
  S.grabBusy = true;
  try {
    // grabTicker 是 1 秒定时轮询的心跳：固定走 quiet，失败只吞不提示，
    // 免得后端重启期间错误 toast/日志刷屏（用户操作的结果提示在各按钮处）。
    const r = await call("grabTicker", undefined, { quiet: true });
    S.grab = r.tasks || [];
    $("#badge-grab").textContent = S.grab.filter((t) => t.running).length;
    if (S.page === "grab") {
      const sig = grabSig(S.grab);
      if (sig !== _grabSig) { _grabSig = sig; renderPage(); }
      else updateGrabCountdowns();
    }
  } catch (e) { /* ignore */ }
  S.grabBusy = false;
}

export const _DEFAULT_LC = {
  version: 1, passenger_names: [], from: "", to: "", fromCode: "", toCode: "",
  trains: [], seat_types: [], seat_priority: "", date: "", date_to: "",
  start_time: "", remind_minutes: 10, warm_minutes: 10, poll_seconds: GRAB_POLL_DEFAULT,
  purpose_code: "ADULT", pax_purpose: {}, id: "", name: "", status: "idle",
};

registerPage("grab", renderGrab, () => refreshGrab());
