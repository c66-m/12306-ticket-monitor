/* pages/pax.js —— 乘车人页（列表/同步/编辑表单）。 */
import { S, call, renderPage, hitSearch, registerPage } from "../store.js";
import { esc } from "../components/dom.js";
import { toast } from "../components/toast.js";
import { openModal, confirmBox } from "../components/modal.js";
import { showDD } from "../components/dd.js";
import { icon } from "../components/icons.js";
import { pageHeader, emptyState } from "../components/ui.js";


// 保存乘车人的统一收口（与 settings.saveSettings 同口径）：后端按
// expect_stamp 乐观并发拒写时返回 {ok:false,error} 而不抛异常，必须查
// 返回值——不查就会照常关弹窗+假报「已保存」，编辑静默丢失。
// 成功：同步后端回的新 stamp 并返回 true；失败：toast 报错返回 false，
// 调用方不得关弹窗/报成功。RPC 本身抛错（后端未就绪）时 call() 已 toast，
// 这里只兜底返回 false。
async function savePaxList(passengers) {
  let r;
  try {
    r = await call("savePassengers", { passengers, expect_stamp: S.paxStamp });
  } catch (e) { return false; }
  if (r && (r.ok === false || r.error)) { toast(r.error || "保存失败", "err"); return false; }
  if (r && r.stamp) S.paxStamp = r.stamp;
  return true;
}

// 从 12306 同步乘车人（quiet=true 用于登录后自动同步：失败不打扰，成功轻提示）
export async function syncFrom12306(opts) {
  // 未登录不主动请求 12306 乘车人接口（登录后 autoSyncPax 才会调用到这里）
  if (!(S.session && S.session.ok)) return false;
  const quiet = !!(opts && opts.quiet);
  let r;
  try {
    r = await call("sync12306Passengers", undefined, { quiet });
  } catch (e) { return false; }
  if (!r || r.error) {
    if (!quiet) toast((r && r.error) || "同步失败", "err");
    return false;
  }
  const rawRows = Array.isArray(r.passengers) ? r.passengers : [];
  // Native passenger sync uses 12306's `id_type` field. The local passenger
  // store and the edit form use `id_type_code`; preserve the official
  // passenger-type label as well so adult / child / student stays visible
  // after a sync instead of being reduced to the old boolean flag.
  const rows = rawRows.map((p) => {
    const row = Object.assign({}, p);
    if (!row.id_type_code && row.id_type) row.id_type_code = row.id_type;
    delete row.id_type;
    if (row.is_adult === 0 || row.is_adult === "0") row.is_adult = false;
    return row;
  });
  // 空列表不覆盖本地：登录后自动同步时，接口风控/账号切换都可能返回空，
  // 直接 savePaxList([]) 会把用户已有的乘车人清空。保留本地，等下次同步。
  if (!rows.length) {
    if (!quiet) toast("12306 未返回乘车人，已保留本地列表", "warn");
    return false;
  }
  const ok = await savePaxList(rows);
  if (ok && !quiet) toast("已同步 " + rows.length + " 位");
  if (ok) refreshPax();
  return ok;
}

let _autoSyncBusy = false;
// 登录成功后自动扫描乘车人：并发防重，只提示一次
export async function autoSyncPax() {
  if (_autoSyncBusy) return false;
  _autoSyncBusy = true;
  try {
    const ok = await syncFrom12306({ quiet: true });
    if (ok) toast("已自动同步乘车人");
    return ok;
  } finally { _autoSyncBusy = false; }
}

// ================= 乘车人页 =================
export function renderPax(root) {
  const loggedIn = !!(S.session && S.session.ok);
  if (!loggedIn) {
    // 未登录不展示本地缓存：乘车人是账号数据，登录后才同步/展示。
    root.innerHTML =
      pageHeader("乘车人", "登录后同步并管理常用乘车人") +
      '<div class="card pax-gate">' +
      '<div class="pax-gate-ico">' + icon("lock") + '</div><h3>未登录</h3>' +
      '<p class="muted">登录 12306 后才会获取乘车人信息</p>' +
      '<button class="btn btn-call" id="pLogin">' + icon("user") + "<span>去登录</span></button></div>";
    const btn = root.querySelector("#pLogin");
    // 顶栏头像已改为「账号小窗」，不再间接触发登录，这里直接调登录
    if (btn) btn.onclick = async () => { const { doLogin } = await import("../app.js"); doLogin(); };
    return;
  }
  root.innerHTML =
    pageHeader("乘车人", "账号下的常用乘车人与默认选择",
      '<button class="btn btn-mini btn-call" id="pNew">' + icon("plus") + "<span>新增乘车人</span></button>") +
    '<div class="card pax-card"><div class="pax" id="pList" role="list">' +
    (S.pax.map(paxRow).join("") || emptyState("users", "还没有乘车人", "新增乘车人，或登录后从 12306 自动同步")) + "</div></div>";

  root.querySelector("#pNew").onclick = () => openPaxForm();
  root.querySelectorAll("#pList .p").forEach((el) => {
    const pax = () => S.pax.find((x) => x.name === el.dataset.name);
    const menu = (p, x, y, opener) => showDD(paxMenuItems(p), x, y, {
      opener,
      restoreFocus: opener,
      label: p.name + " 的操作",
    });
    el.ondblclick = (e) => { if (!e.target.closest("button")) { const p = pax(); if (p) openPaxForm(p); } };
    el.oncontextmenu = (e) => {
      e.preventDefault();
      const p = pax();
      if (!p) return;
      menu(p, e.clientX, e.clientY, el);
    };
    el.onkeydown = (e) => {
      if (e.target !== el) return;
      const p = pax();
      if (!p) return;
      if (e.key === "Enter") { e.preventDefault(); openPaxForm(p); }
      else if (e.key === " " && !p.is_default) {
        e.preventDefault();
        setDefaultPax(p);
      } else if (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) {
        e.preventDefault();
        const r = el.getBoundingClientRect();
        menu(p, r.left + Math.min(180, r.width / 2), r.top + 32, el);
      }
    };
  });
}

function setDefaultPax(p) {
  return savePaxList(S.pax.map((x) => Object.assign({}, x, { is_default: x.name === p.name }))).then((ok) => {
    if (ok) refreshPax();
    return ok;
  });
}

function paxMenuItems(p) {
  return [
    { label: "编辑", fn: () => openPaxForm(p) },
    { label: p.is_default ? "已是默认" : "设为默认", fn: () => setDefaultPax(p) },
    { label: "删除", danger: true, fn: async () => {
      if (await confirmBox("删除", "删除乘车人「" + p.name + "」？")) {
        if (await savePaxList(S.pax.filter((x) => x.name !== p.name))) refreshPax();
      }
    } },
  ];
}

export function passengerKind(p = {}) {
  const raw = String(
    p.type_name || p.passenger_type_name || p.passengerTypeName || p.kind || p.passenger_kind || ""
  ).trim();
  if (/学生|student|0x00/i.test(raw)) return { key: "student", label: "学生" };
  if (/儿童|child/i.test(raw)) return { key: "child", label: "儿童" };
  if (/成人|adult/i.test(raw)) return { key: "adult", label: "成人" };
  if (p.is_adult === false) {
    // Old locally-created records only stored a boolean and cannot distinguish
    // a child from a student. Do not relabel a student as a child: show the
    // honest combined fallback until the next official 12306 sync fills it.
    return { key: "unknown", label: "儿童/学生", note: "旧记录未区分儿童和学生，重新同步后会自动识别" };
  }
  return { key: "adult", label: "成人" };
}

export function paxRow(p) {
  if (!hitSearch(p.name, p.id_no || "", p.mobile || "")) return "";
  const idt = ID_TYPE_NAMES[p.id_type_code] || p.id_type_code || "";
  const kind = passengerKind(p);
  return '<div class="p" role="listitem" tabindex="0" aria-label="' + esc(p.name + "，" + kind.label + (p.is_default ? "，默认乘车人" : "")) +
    '。Enter 编辑，空格设为默认，右键或 Shift+F10 打开操作菜单" data-name="' + esc(p.name) + '"><span>' + icon("user") + "<b>" + esc(p.name) + "</b>" +
    '<span class="pax-kind pax-kind--' + kind.key + '"' + (kind.note ? ' title="' + esc(kind.note) + '"' : "") + ">" + esc(kind.label) + "</span></span>" +
    (p.is_default ? '<span class="def">默认</span>' : "") +
    '<span class="idno">' + esc(idt + " " + (p.id_no || "")) + "</span></div>";
}

export async function openPaxForm(edit) {
  let t = edit ? Object.assign({}, edit) : {};
  // 列表接口返回的是掩码证件号/手机号，编辑时必须取回明文（否则保存会把掩码写进磁盘）
  let detailFailed = false;
  if (edit && edit.name) {
    try {
      const d = await call("passengerDetail", { name: edit.name });
      if (d && d.ok && d.passenger) t = Object.assign({}, edit, d.passenger);
      else detailFailed = true;
    } catch (e) { detailFailed = true; /* call 已提示 */ }
  }
  // 取不回明文时绝不能沿用列表里的掩码：那张掩码被原样保存一次，真证件号就永久没了。
  // 清空敏感字段逼用户重填，比静默写坏安全。
  if (detailFailed) {
    t = Object.assign({}, t, { id_no: "", mobile: "" });
    toast("未能读取原证件号，请重新填写", "err");
  }
  const currentKind = passengerKind(t);
  const kindValue = currentKind.key === "unknown" ? "" : currentKind.key;
  const { modal, close } = openModal(
    '<div class="modal-head"><h3>' + (edit ? "编辑乘车人" : "新增乘车人") + "</h3></div>" +
    '<div class="form-row"><label for="pName">姓名</label><input id="pName" value="' + esc(t.name || "") + '"></div>' +
    '<div class="form-row"><label for="pKind">乘车人类型</label><select id="pKind">' +
    '<option value=""' + (!kindValue ? " selected" : "") + ' disabled>请选择乘车人类型</option>' +
    [["adult", "成人"], ["student", "学生"], ["child", "儿童"]].map(([value, label]) =>
      '<option value="' + value + '"' + (kindValue === value ? " selected" : "") + ">" + label + "</option>"
    ).join("") +
    "</select></div>" +
    '<div class="form-grid">' +
    '<div class="form-row"><label for="pIdType">证件类型</label><select id="pIdType">' +
    Object.entries(ID_TYPE_NAMES).map(([k, v]) => '<option value="' + k + '"' + ((t.id_type_code || "1") === k ? " selected" : "") + ">" + esc(v) + "</option>").join("") +
    "</select></div>" +
    '<div class="form-row"><label for="pIdNo">证件号</label><div class="eye-wrap">' +
    '<input id="pIdNo" type="password" value="' + esc(t.id_no || "") + '">' +
    '<button class="eye" type="button" id="pIdEye" title="显示 / 隐藏证件号" aria-label="显示或隐藏证件号">' + icon("eye") + "</button></div></div>" +
    "</div>" +
    '<div class="form-row"><label for="pMobile">手机号</label><input id="pMobile" value="' + esc(t.mobile || "") + '"></div>' +
    '<div class="form-actions modal-footer-actions"><button class="btn btn-ghost" id="pCancel">取消</button>' +
    '<button class="btn btn-call" id="pSave">' + icon("check") + "<span>保存</span></button></div>");

  modal.querySelector("#pCancel").onclick = close;
  const eye = modal.querySelector("#pIdEye");
  if (eye) eye.onclick = () => {
    const i = modal.querySelector("#pIdNo");
    i.type = i.type === "password" ? "text" : "password";
    eye.classList.toggle("on", i.type === "text");
  };
  modal.querySelector("#pSave").onclick = async () => {
    const name = modal.querySelector("#pName").value.trim();
    if (!name) return toast("请填写姓名", "err");
    const id_no = modal.querySelector("#pIdNo").value.trim();
    if (!id_no) return toast("请填写证件号", "err");
    const kind = modal.querySelector("#pKind").value;
    if (!kind) return toast("请选择乘车人类型", "err");
    const kindLabels = { adult: "成人", student: "学生", child: "儿童" };
    const rec = {
      name, id_type_code: modal.querySelector("#pIdType").value,
      id_no, mobile: modal.querySelector("#pMobile").value.trim(),
      is_default: edit ? edit.is_default : S.pax.length === 0,
      is_adult: kind === "adult",
      type_name: kindLabels[kind],
    };
    const list = edit ? S.pax.map((x) => (x.name === edit.name ? rec : x)) : S.pax.concat([rec]);
    // 保存失败（指纹冲突等）不关弹窗、不报已保存：错误已由 savePaxList
    // toast，用户可改后重试或取消，表单输入不丢。
    if (!await savePaxList(list)) return;
    close(); toast("已保存"); refreshPax();
  };
}

export async function refreshPax() {
  // 未登录不读取本地缓存：乘车人属于账号数据，登录成功后才允许展示/同步。
  // S.session 还没探测完（null）时同样不加载，等 refreshSession 成功后由
  // session.js 主动调 refreshPax()。
  if (!(S.session && S.session.ok)) {
    S.pax = [];
    S.paxStamp = null;
    if (S.page === "pax") renderPage();
    return;
  }
  // 内部吞错保底（与 history/errlog 刷新函数同口径）：后端抖动/重启时保留
  // 旧缓存与 stamp、不抛。否则抢票/监控表单打开前的预拉取一失败，异常会
  // 把整个开窗流程打断（表单根本打不开）。失败原因 call() 已 toast。
  try {
    const r = await call("listPassengers");
    S.pax = r.passengers || [];
    S.paxStamp = r.stamp;
    if (S.page === "pax") renderPage();
  } catch (e) { /* 保留旧缓存，等下一轮刷新 */ }
}
export const ID_TYPE_NAMES = { "1": "二代身份证", "2": "一代身份证", "C": "港澳通行证", "G": "台湾通行证", "B": "护照", "H": "永久居留证", "L": "其他" };

registerPage("pax", renderPax);
