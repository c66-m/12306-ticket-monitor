/* pages/grab.js —— 抢票任务页（卡片网格/任务表单/开售日期查询）。 */
import { S, call, renderPage, localDate, SEAT_CHOICES, registerPage } from "../store.js";
import { $, esc } from "../components/dom.js";
import { toast } from "../components/toast.js";
import { openModal, confirmBox } from "../components/modal.js";
import { stationInput, bindStation, resolveStation } from "../components/station.js";
import { openSaleQuery } from "../components/sale-query.js";
import { refreshPax } from "./pax.js";


// 储存任务选择器：独立浮层，不占用全局唯一 #modal 槽，避免冲掉正在填写的任务表单。
function openStoredTaskPicker(items, onPick) {
  const layer = document.createElement("div");
  layer.className = "stored-picker-overlay";
  const list = items.length
    ? '<div class="stored-list">' + items.map((x) =>
      '<button class="stored-item" data-stored-task="' + esc(x.id) + '"><span class="stored-route">' +
      esc(x.fromName) + " → " + esc(x.toName) + '</span><span class="muted">' +
      esc(x.travelDate) + " 乘车 · " + esc(x.saleAt) + " 开售</span></button>").join("") + "</div>"
    : '<div class="muted stored-empty">暂无储存任务。先到「查询开售日期」储存想抢的日期。</div>';
  layer.innerHTML = '<div class="stored-picker glass glass-surface" role="dialog" aria-modal="true" aria-label="储存任务">' +
    '<div class="sec-head"><h3>储存任务</h3><button class="btn btn-mini btn-ghost" id="storedPickClose">关闭</button></div>' +
    '<div class="muted stored-picker-hint">点一条回填出发站、到达站、日期和开抢时间</div>' + list + "</div>";
  document.body.appendChild(layer);
  const close = () => layer.remove();
  layer.addEventListener("click", (e) => { if (e.target === layer) close(); });
  layer.querySelector("#storedPickClose").onclick = close;
  layer.querySelectorAll("[data-stored-task]").forEach((btn) => {
    btn.onclick = () => {
      const item = items.find((x) => x.id === btn.dataset.storedTask);
      if (item) { onPick(item); close(); }
    };
  });
}


// ================= 抢票页 =================
export function renderGrab(root) {
  root.innerHTML =
    '<div class="sec-head"><h3>抢票任务</h3><span style="display:flex;gap:8px">' +
    '<button class="btn btn-mini btn-ghost" id="gSale">📅 查询开售日期</button>' +
    '<button class="btn btn-mini btn-call" id="gNew">＋ 创建抢票任务</button></span></div>' +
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
    '<div class="form-actions"><button class="btn btn-call" id="grOk">关闭</button></div>');
  document.querySelector("#grOk").onclick = close;
}

export function renderGrabGrid(el) {
  if (!S.grab.length) {
    el.innerHTML = '<div class="muted" style="grid-column:1/-1;padding:24px;text-align:center">暂无抢票任务，点「＋ 创建抢票任务」创建</div>';
    return;
  }
  el.innerHTML = S.grab.map((t) => {
    const running = t.running;
    const hasRes = t.result_msg !== undefined && t.result_msg !== null && t.result_msg !== "";
    const amb = t.result_reason === "ambiguous" || t.status === "ambiguous";
    const st = t.status === "ok" ? "succ" : running ? "run" : amb ? "warn" : "pause";
    const stLabel = t.status === "ok" ? "已抢到" : running ? "抢票中" : amb ? "待核对" : "待命";
    return '<div class="card glass glass-surface grab-card">' +
      '<div class="sec-head"><h3>' + esc(t.name || t.id) + '</h3><span class="status ' + st + '">' + stLabel + "</span></div>" +
      '<div class="g-count"' + (running ? ' style="color:var(--ok)"' : "") + ">" + esc(t.countdown || "—") + "</div>" +
      '<div class="muted" style="margin:4px 0">' + esc([t.from, t.to].filter(Boolean).join(" → ") || "未设区间") +
      (t.trains && t.trains.length ? " · " + esc(t.trains.join(",")) : "") +
      (t.transfer ? " · 中转两段同页" : "") + "</div>" +
      '<div class="muted">' + esc((t.seat_types || []).join("/") || "未选席别") + (t.armed ? " · 🔔已武装" : "") + (t.auto_fired ? " · ⚡已自动触发" : "") + "</div>" +
      (hasRes
        ? '<div class="g-result ' + (t.result_ok ? "ok" : amb ? "warn" : "err") + '">' + (t.result_ok ? "✔ " : amb ? "⚠ " : "✖ ") + esc(t.result_msg) +
          (t.result_at ? '<i class="muted">' + esc(t.result_at) + "</i>" : "") + "</div>"
        : "") +
      '<div class="form-actions" style="margin-top:10px">' +
      (running
        ? '<button class="btn btn-mini btn-ghost" data-g="stop">■ 停止</button>'
        : '<button class="btn btn-mini btn-call" data-g="start">▶ 开抢</button>') +
      '<button class="btn btn-mini btn-ghost" data-g="edit">✎ 编辑</button>' +
      (hasRes ? '<button class="btn btn-mini btn-ghost" data-g="detail">📄 结果详情</button>' : "") +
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
      esc(x.travelDate) + " 乘车 · " + esc(x.saleAt) + " 开售</span></button>").join("") + "</div>"
    : '<div class="muted grab-pane-hint">暂无储存任务。先到「查询开售日期」储存想抢的日期。</div>';

  const { modal, close: closeRaw } = openModal(
    '<div class="grab-form-head"><h3>' + (edit ? "编辑抢票任务" : "创建抢票任务") + "</h3>" +
    (!edit ? '<button class="btn btn-mini btn-ghost" id="gStored" title="查看储存任务并回填">📌 储存任务</button>' : "") + "</div>" +
    '<div class="form-row"><label>任务名</label><span class="grab-name-row">' +
    '<input id="gName" value="' + esc(t.name || "") + '">' +
    (edit ? '<button class="btn btn-mini btn-ghost" id="gRename">改名</button>' : "") +
    "</span></div>" +
    '<div class="grab-searchbar">' +
    '<div class="grab-field grow"><label>出发站</label>' + stationInput("gfrom", t.from) + "</div>" +
    '<div class="grab-field date"><label>日期</label><input type="date" id="gDate" value="' + esc(t.date || "") + '"></div>' +
    '<button class="btn btn-ghost grab-swap" id="gSwap" type="button" title="交换出发 / 到达站">⇄</button>' +
    '<div class="grab-field grow"><label>到达站</label>' + stationInput("gto", t.to) + "</div>" +
    '<div class="grab-field date"><label>截止日期（可选）</label><input type="date" id="gDateTo" value="' + esc(t.date_to || "") + '"></div>' +
    '<button class="btn btn-call grab-query" id="gQuery" type="button" title="按出发/到达站与日期查询余票，识别各车次席别">查询</button>' +
    "</div>" +
    '<div class="grab-trains"><div class="form-row"><label>车次与席别（点查询后逐车选择席别）</label>' +
    '<input id="gTrains" class="grab-train-input" readonly placeholder="点击下方车次加入，点击席别标签为该车选席别" value="' + esc((t.trains || []).join(", ")) + '">' +
    "</div>" +
    '<div class="grab-tabs" role="tablist">' +
    '<button class="grab-tab on" data-tab="query" type="button" role="tab">查询</button>' +
    '<button class="grab-tab" data-tab="transfer" type="button" role="tab">中转</button>' +
    (!edit ? '<button class="grab-tab" data-tab="stored" type="button" role="tab">储存任务</button>' : "") +
    "</div>" +
    '<div class="grab-pane mt-qresult" id="gQResult"><div class="muted grab-pane-hint">填好出发站、到达站和日期后点「查询」，再点车次与席别。</div></div>' +
    '<div class="grab-pane hidden" id="gTransferPane">' +
    '<div class="transfer-bar"><div class="grab-field grow"><label>中转站（留空 = 官方自动推荐）</label>' + stationInput("gmid", "") + "</div>" +
    '<button class="btn btn-call" id="gTransferQuery" type="button" title="按官方中转换乘查询两段方案">查中转</button></div>' +
    '<div class="mt-qresult" id="gTResult"><div class="muted grab-pane-hint">填好出发站、到达站和日期后点「查中转」；可选填指定中转站（如 南京南）。</div></div>' +
    "</div>" +
    (!edit ? '<div class="grab-pane hidden" id="gStoredPane">' + storedPane + "</div>" : "") +
    "</div>" +
    '<div class="form-grid grab-timegrid">' +
    '<div class="form-row"><label>开抢时间（可选，留空 = 保存后立即开抢）</label><input type="datetime-local" id="gStart" value="' + esc((t.start_time || "").replace(" ", "T")) + '"></div>' +
    '<div class="form-row"><label>提前提醒（分钟）</label><input type="number" id="gRemind" value="' + esc(t.remind_minutes ?? 10) + '"></div>' +
    "</div>" +
    '<details class="grab-advanced"><summary>高级设置</summary><div class="form-grid">' +
    '<div class="form-row"><label>预热窗口（分钟）</label><input type="number" id="gWarm" value="' + esc(t.warm_minutes ?? 10) + '"></div>' +
    '<div class="form-row"><label>轮询间隔（秒）</label><input type="number" id="gPoll" value="' + esc(t.poll_seconds ?? 3) + '"></div>' +
    "</div></details>" +
    '<div class="form-row"><label>乘车人</label><div id="gPax" class="pax-grid">' +
    S.pax.map((p) =>
      '<div class="pax-item"><label class="check' + ((t.passenger_names || []).includes(p.name) ? " on" : "") + '"><input type="checkbox" value="' + esc(p.name) + '"' + ((t.passenger_names || []).includes(p.name) ? " checked" : "") + ">" + esc(p.name) + '</label>' +
      '<select class="gpax-purpose"><option value="ADULT"' + (((t.pax_purpose || {})[p.name] || "ADULT") === "ADULT" ? " selected" : "") + '>成人票</option><option value="0X00"' + (((t.pax_purpose || {})[p.name] || "") === "0X00" ? " selected" : "") + '>学生票</option></select></div>').join("") +
    (S.pax.length ? "" : '<span class="muted">暂无乘车人</span>') + "</div></div>" +
    '<div class="form-actions grab-actions"><span class="grab-selected muted" id="gSelected">未选择车次</span>' +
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
    modal.querySelectorAll(".grab-tab").forEach((b) => b.classList.toggle("on", b.dataset.tab === name));
    const qp = modal.querySelector("#gQResult");
    const tp = modal.querySelector("#gTransferPane");
    const sp = modal.querySelector("#gStoredPane");
    if (qp) qp.classList.toggle("hidden", name !== "query");
    if (tp) tp.classList.toggle("hidden", name !== "transfer");
    if (sp) sp.classList.toggle("hidden", name !== "stored");
  };
  modal.querySelectorAll(".grab-tab").forEach((b) => b.onclick = () => activateTab(b.dataset.tab));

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
    toast("已回填储存任务");
  };
  const storedBtn = modal.querySelector("#gStored");
  if (storedBtn) storedBtn.onclick = () => openStoredTaskPicker(storedTasks, applyStoredTask);
  modal.querySelectorAll("[data-stored-inline]").forEach((btn) => {
    btn.onclick = () => {
      const item = storedTasks.find((x) => x.id === btn.dataset.storedInline);
      if (!item) return;
      applyStoredTask(item);
      activateTab("query");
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

  // 车次查询：识别每趟车的席别（哪些有硬/软卧、一/二等座、硬座/无座），逐车点选席别
  modal.querySelector("#gQuery").onclick = async () => {
    const qRes = modal.querySelector("#gQResult");
    const from = await resolveStation(modal, "gfrom"), to = await resolveStation(modal, "gto");
    if (!from || !to) {
      toast("请先填有效的出发站和到达站再查询", "err");
      modal.querySelector('[data-st="' + (!from ? "gfrom" : "gto") + '"] input').focus();
      return;
    }
    const dateInput = modal.querySelector("#gDate");
    const d1 = dateInput.value || localDate();
    if (!dateInput.value) dateInput.value = d1;
    activateTab("query");
    qRes.classList.remove("hidden");
    qRes.innerHTML = '<div class="muted" style="padding:6px 2px">查询中…</div>';
    try {
      const r = await call("queryTickets", { fromCode: from.code, toCode: to.code, date: d1, purpose: "ADULT" });
      if (r && r.error) { qRes.innerHTML = '<div class="muted" style="padding:6px 2px">' + esc(r.error) + "</div>"; return; }
      const trains = r.trains || [];
      if (!trains.length) { qRes.innerHTML = '<div class="muted" style="padding:6px 2px">' + esc(d1) + " 无车次，换日期试试</div>"; return; }
      const pickedCodes = (modal.querySelector("#gTrains").value || "").split(/[,，\s]+/).filter(Boolean).map((x) => x.toUpperCase());
      qRes.innerHTML = trains.map((tr) => {
        const sel = perTrain[tr.trainCode] || new Set();
        // 全部席别都渲染（不截断）：识别功能要看全；sold 灰显不可选
        const seatChips = tr.seats.map((s) =>
          '<span class="seat ' + s.state + (s.state !== "sold" ? " pick" : "") + (sel.has(s.name) ? " on" : "") + '" data-seat="' + esc(s.name) + '">' + esc(s.name) + (s.count ? " " + esc(s.count) : "") + "</span>").join("");
        return '<div class="train mt-train' + (pickedCodes.includes(tr.trainCode) ? " sel" : "") + '" data-code="' + esc(tr.trainCode) + '" title="点击行选择/取消车次；点击席别标签为该车单独选席别">' +
          '<div class="top"><span class="no">' + esc(tr.trainCode) + '</span><span class="dur">' + esc(tr.startTime) + " → " + esc(tr.arriveTime) + "</span></div>" +
          '<div class="seats">' + seatChips + "</div></div>";
      }).join("");
      qRes.querySelectorAll(".mt-train").forEach((el) => {
        el.onclick = () => {
          const inp = modal.querySelector("#gTrains");
          const cur = inp.value.split(/[,，\s]+/).filter(Boolean);
          const i = cur.map((x) => x.toUpperCase()).indexOf(el.dataset.code);
          if (i < 0) { cur.push(el.dataset.code); el.classList.add("sel"); toast("已加入车次 " + el.dataset.code + "，请点击席别标签"); }
          else { cur.splice(i, 1); el.classList.remove("sel"); delete perTrain[el.dataset.code]; toast("已移除车次 " + el.dataset.code); }
          inp.value = cur.join(", ");
          refreshSelected();
        };
        el.querySelectorAll(".seat.pick").forEach((ch) => ch.onclick = (e) => {
          e.stopPropagation();
          const set = perTrain[el.dataset.code] || (perTrain[el.dataset.code] = new Set());
          const name = ch.dataset.seat;
          if (set.has(name)) set.delete(name); else set.add(name);
          ch.classList.toggle("on", set.has(name));
          if (!set.size) delete perTrain[el.dataset.code];
        });
      });
    } catch (e) { qRes.innerHTML = '<div class="muted" style="padding:6px 2px">查询失败：' + esc(e.message) + "</div>"; }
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
      qRes.innerHTML = '<div class="muted" style="padding:6px 2px">没有查到中转方案，换个日期或指定中转站试试</div>';
      return;
    }
    qRes.innerHTML = plans.map((p, i) => {
      transferSeats[i] = p.legs.map((leg) => {
        const s = preferredSeat(leg.seats);
        return new Set(s ? [s] : []);
      });
      const legs = p.legs.map((leg, li) =>
        '<div class="transfer-leg" data-plan="' + i + '" data-leg="' + li + '">' +
        '<div class="top"><span class="no">' + esc(leg.trainCode) + '</span><span class="dur">' + esc(leg.startTime) + " → " + esc(leg.arriveTime) + "</span>" +
        '<span class="muted">' + esc(leg.fromName) + " → " + esc(leg.toName) + (leg.duration ? " · " + esc(leg.duration) : "") + "</span></div>" +
        '<div class="seats">' + leg.seats.map((s) =>
          '<span class="seat ' + s.state + (s.state !== "sold" ? " pick" : "") + (transferSeats[i][li].has(s.name) ? " on" : "") + '" data-seat="' + esc(s.name) + '">' + esc(s.name) + (s.count ? " " + esc(s.count) : "") + "</span>").join("") + "</div></div>").join("");
      return '<div class="transfer-item" data-plan="' + i + '">' +
        '<div class="transfer-head"><b>' + esc(p.middleName || "中转") + "</b>" +
        '<span class="muted">换乘' + (p.waitTime ? " · 等待 " + esc(p.waitTime) : "") + (p.sameTrain ? " · 同车换乘" : "") +
        (p.sameStation ? " · 同站换乘" : "") + (p.totalTime ? " · 全程 " + esc(p.totalTime) : "") + "</span>" +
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
          ch.closest(".seats").querySelectorAll(".seat").forEach((x) => x.classList.toggle("on", x === ch));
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
    const pollSec = Number(modal.querySelector("#gPoll").value) || 3;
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

  modal.querySelector("#gTransferQuery").onclick = async () => {
    const qRes = modal.querySelector("#gTResult");
    const from = await resolveStation(modal, "gfrom"), to = await resolveStation(modal, "gto");
    if (!from || !to) {
      toast("请先填有效的出发站和到达站再查中转", "err");
      modal.querySelector('[data-st="' + (!from ? "gfrom" : "gto") + '"] input').focus();
      return;
    }
    if (from.code === to.code) return toast("出发站和到达站不能相同", "err");
    const midInput = modal.querySelector('[data-st="gmid"] input');
    let mid = null;
    if (midInput && midInput.value.trim()) {
      mid = await resolveStation(modal, "gmid");
      if (!mid) { toast("中转站没匹配上，换个写法试试", "err"); midInput.focus(); return; }
    }
    const dateInput = modal.querySelector("#gDate");
    const d1 = dateInput.value || localDate();
    if (!dateInput.value) dateInput.value = d1;
    activateTab("transfer");
    qRes.innerHTML = '<div class="muted" style="padding:6px 2px">查询中转中…</div>';
    try {
      const r = await call("queryTransfer", { fromCode: from.code, toCode: to.code, date: d1, middleCode: mid ? mid.code : "", purpose: "ADULT" });
      if (r && r.error) { qRes.innerHTML = '<div class="muted" style="padding:6px 2px">' + esc(r.error) + "</div>"; return; }
      renderTransferPlans(qRes, r.plans || []);
      const chips = (r.middleStations || []).slice(0, 12);
      if (chips.length && qRes.firstChild) {
        const bar = document.createElement("div");
        bar.className = "mid-chips";
        bar.innerHTML = '<span class="muted">推荐中转站：</span>' + chips.map((s) =>
          '<button class="btn btn-mini btn-ghost" data-mid="' + esc(s.code) + '" data-midname="' + esc(s.name) + '">' + esc(s.name) + "</button>").join("");
        qRes.insertBefore(bar, qRes.firstChild);
        bar.querySelectorAll("[data-mid]").forEach((b) => {
          b.onclick = () => {
            if (midInput) midInput.value = b.dataset.midname;
            S["_stgmid"] = { name: b.dataset.midname, code: b.dataset.mid };
            modal.querySelector("#gTransferQuery").click();
          };
        });
      }
    } catch (e) {
      qRes.innerHTML = '<div class="muted" style="padding:6px 2px">查询失败：' + esc(e.message) + "</div>";
    }
  };

  modal.querySelectorAll("#gPax label.check").forEach((l) => {
    l.addEventListener("change", () => l.classList.toggle("on", l.querySelector("input").checked));
  });

  modal.querySelector("#gSave").onclick = async () => {
    const from = await resolveStation(modal, "gfrom"), to = await resolveStation(modal, "gto");
    if (!from || !to) return toast("请选择出发站和到达站", "err");
    const date = modal.querySelector("#gDate").value;
    if (!date) return toast("请选择日期", "err");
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
      poll_seconds: Number(modal.querySelector("#gPoll").value) || 3,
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
  start_time: "", remind_minutes: 10, warm_minutes: 10, poll_seconds: 3,
  purpose_code: "ADULT", pax_purpose: {}, id: "", name: "", status: "idle",
};

registerPage("grab", renderGrab);
