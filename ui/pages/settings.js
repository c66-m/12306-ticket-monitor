/* pages/settings.js —— 设置页（外观 / 窗口 / 邮件通知 / 维护，行级即改即存）。 */
import { S, call, renderPage, registerPage } from "../store.js";
import { esc } from "../components/dom.js";
import { toast } from "../components/toast.js";
import { confirmBox, openModal } from "../components/modal.js";
import { APPEAR_DEF, applyAppearance } from "../components/appearance.js";
import { markInvalid } from "../components/motion.js";
import { icon } from "../components/icons.js";

let _settingsRowSeq = 0;
const ROW = (label, control, note, attrs = "") => {
  const labelId = "settings-label-" + (++_settingsRowSeq);
  const controlHtml = typeof control === "function" ? control(labelId) : control;
  return '<div class="settings-row"' + attrs + '><div class="settings-label"><span id="' + labelId + '">' + label + "</span>" +
    (note ? "<small>" + note + "</small>" : "") + '</div><div class="settings-control">' + controlHtml + "</div></div>";
};

const RANGE_ROW = (id, label, min, max, step, value, unit, note, attrs = "") => ROW(label,
  (labelId) => '<div class="settings-range"><input type="range" id="' + id + '" aria-labelledby="' + labelId + '" aria-valuetext="' + value + unit + '" min="' + min + '" max="' + max + '" step="' + step + '" value="' + value + '"><span class="val" id="' + id + 'V">' + value + unit + "</span></div>", note, attrs);

const GROUP = (title, hint, body, extra) => '<section class="settings-group card">' +
  '<div class="settings-group-head"><div><h4>' + title + "</h4>" + (hint ? "<span>" + hint + "</span>" : "") + "</div>" + (extra || "") + "</div>" +
  '<div class="settings-list">' + body + "</div></section>";

function appearanceGroupHtml() {
  const a = S.appear || {};
  const wallRowsHidden = a.wall === "flat" ? " data-wall-row hidden" : " data-wall-row";
  return GROUP("外观", "",
    ROW("背景", (labelId) => '<select id="aWall" class="settings-input" aria-labelledby="' + labelId + '">' + [["image", "旅途壁纸"], ["flat", "透明白"], ["custom", "自定义"]].map(([v, t]) => '<option value="' + v + '"' + ((a.wall || "image") === v ? " selected" : "") + ">" + t + "</option>").join("") + "</select>", "壁纸或透明白底，玻璃会让背景自然透出") +
    '<div class="settings-row settings-row-sub" id="aWRow"' + (a.wall === "custom" ? "" : ' hidden') + '><div class="settings-label"><label for="aWallUrl">自定义壁纸</label><small>选择本地图片，或粘贴图片链接</small></div><div class="settings-control settings-control-wide"><input class="settings-input" id="aWallUrl" placeholder="https://... 或本地图片" value="' + esc(a.custom && !String(a.custom).startsWith("data:") ? a.custom : "") + '"><button class="btn btn-mini btn-ghost" id="aWallPick" type="button">' + icon("link") + '<span>选择图片</span></button><input type="file" id="aWallFile" accept="image/*" hidden></div></div>' +
    ROW("壁纸焦点", (labelId) => '<select id="aWallPos" class="settings-input" aria-labelledby="' + labelId + '">' + [["center", "居中"], ["top", "偏上"], ["bottom", "偏下"]].map(([v, t]) => '<option value="' + v + '"' + ((a.wallPos || "center") === v ? " selected" : "") + ">" + t + "</option>").join("") + "</select>", "只调整有壁纸时的取景位置", wallRowsHidden) +
    RANGE_ROW("aTransparency", "背景透明度", 0, 100, 1, a.transparency ?? APPEAR_DEF.transparency, "%", "0% 为实色，越接近 100% 越透明") +
    RANGE_ROW("aBlur", "磨砂强度", 0, 40, 1, a.blur ?? APPEAR_DEF.blur, "px", "玻璃背后的模糊半径，实时预览")
    ) +
    GROUP("工作区", "",
      RANGE_ROW("aLogh", "活动日志高度", 5, 22, 0.2, a.logh ?? 7.6, "rem", "调整主窗口底部日志的可用高度")
    );
}

function grabGroupHtml() {
  const s0 = S.settings || {};
  const td = s0.task_defaults || {};
  const chk = (k, label, note) => ROW(label,
    (labelId) => '<label class="switch"><input type="checkbox" id="td-' + k + '" data-td="' + k + '" aria-labelledby="' + labelId + '"' + (td[k] !== false ? " checked" : "") + '><span></span></label>', note);
  const poll = Math.min(60, Math.max(1, Number(s0.poll_interval_seconds ?? 7) || 7));
  return GROUP("抢票默认值", "新建抢票任务时自动采用",
      chk("auto_order", "自动下单", "命中余票后自动提交订单") +
      chk("stop_after_order", "下单成功后停止任务", "避免重复提交") +
      chk("notify", "发送通知", "任务状态变化时发邮件提醒") +
      chk("start_now", "创建后立即开始", "保存即开始监控")
    ) + GROUP("轮询", "",
      RANGE_ROW("sPoll", "轮询间隔", 1, 60, 1, poll, "s", "查询余票的间隔秒数")
    );
}

function systemGroupHtml() {
  return GROUP("储存位置", "更改时先停止后台并迁移现有数据，完成后自动重启",
    ROW("应用数据文件夹",
      (labelId) => '<div class="storage-control">' +
        '<div class="storage-location" aria-labelledby="' + labelId + '">' +
        '<code id="storagePath">正在读取当前位置…</code><span id="storageMode"></span></div>' +
        '<button class="btn btn-mini btn-ghost" id="storageChoose" type="button">' +
        icon("link") + '<span id="storageChooseText">更改位置</span></button></div>',
      "配置、登录态、任务记录与日志统一保存在这里")
  );
}

function mailGroupHtml() {
  const s = S.settings || {};
  const email = s.email || {};
  return GROUP("邮件通知", "SMTP 发信，改动自动保存",
    ROW("启用", (labelId) => '<label class="switch"><input type="checkbox" id="sEnabled" data-mail aria-labelledby="' + labelId + '"' + (email.enabled ? " checked" : "") + '><span></span></label>', "抢票成功与订单变化时发信") +
    ROW("SMTP 服务器", (labelId) => '<input class="settings-input" id="sHost" data-mail aria-labelledby="' + labelId + '" value="' + esc(email.smtp_host || "") + '" placeholder="smtp.qq.com">') +
    ROW("端口", (labelId) => '<input class="settings-input" id="sPort" data-mail aria-labelledby="' + labelId + '" type="number" value="' + esc(email.smtp_port || 465) + '">') +
    ROW("发件邮箱", (labelId) => '<input class="settings-input" id="sUser" data-mail aria-labelledby="' + labelId + '" value="' + esc(email.username || "") + '">') +
    ROW("授权码", (labelId) => '<input class="settings-input" id="sPwd" data-mail aria-labelledby="' + labelId + '" type="password" value="' + esc(email.password || "") + '" placeholder="******">', "QQ 邮箱请填授权码，不是登录密码") +
    ROW("收件人", (labelId) => '<input class="settings-input" id="sTo" data-mail aria-labelledby="' + labelId + '" value="' + esc((email.to || []).join(",")) + '" placeholder="多个邮箱用逗号分隔">'),
    '<div class="settings-group-actions"><span class="status ' + (s.notify_enabled ? "succ" : "canc") + '" id="mailStatus">' + (s.notify_enabled ? "已启用" : "未启用") + '</span><button class="btn btn-mini btn-ghost" id="setPanelHelp">帮助</button></div>'
  ).replace("</section>", '<div class="settings-group-foot"><span id="mailSaveState">修改任意项即保存</span><button class="btn btn-mini btn-ghost" id="sTest">' + icon("link") + '<span>发送测试邮件</span></button></div></section>');
}

function maintGroupHtml() {
  return GROUP("维护", "本地偏好与缓存",
    ROW("恢复默认外观", '<button class="btn btn-mini btn-ghost" id="aReset">' + icon("refresh") + '<span>恢复</span></button>', "背景、壁纸、玻璃与日志布局") +
    ROW("清空本地数据", '<button class="btn btn-mini btn-ghost danger-ghost" id="aWipe">' + icon("trash") + '<span>清空</span></button>', "不影响服务器上的任务与配置")
  );
}

const SETTINGS_PANELS = {
  appearance: appearanceGroupHtml,
  notify: mailGroupHtml,
  grab: grabGroupHtml,
  system: systemGroupHtml,
  maintenance: maintGroupHtml,
};

const SETTINGS_BINDERS = {
  appearance: bindAppearPanel,
  notify: bindMailPanel,
  grab: bindGrabPanel,
  system: bindSystemPanel,
  maintenance: bindMaintPanel,
};

const SETTINGS_CATS = [
  ["appearance", "外观与工作区", "壁纸 · 透明度 · 磨砂 · 日志"],
  ["notify", "通知设置", "邮件 SMTP"],
  ["grab", "抢票设置", "默认值 · 轮询"],
  ["system", "系统设置", "自动保存 · 存储"],
  ["maintenance", "数据与维护", "恢复 · 清理"],
];
const SETTINGS_PANE_KEY = "x12306.settingsPane";
let _settingsCat = (() => {
  try {
    const saved = localStorage.getItem(SETTINGS_PANE_KEY);
    return SETTINGS_CATS.some(([id]) => id === saved) ? saved : "appearance";
  } catch (e) { return "appearance"; }
})();

function settingsNavHtml() {
  return '<nav class="settings-nav" role="tablist" aria-label="设置分类">' +
    SETTINGS_CATS.map(([id, label, hint]) => '<button type="button" role="tab" id="set-tab-' + id +
      '" aria-controls="set-panel-' + id + '" data-cat="' + id + '"><b>' + label + '</b><small>' + hint + '</small></button>').join("") +
    "</nav>";
}

function applySettingsCat(p, nav, resetScroll = false) {
  p.querySelectorAll(".settings-cat").forEach((c) => {
    const on = c.dataset.cat === _settingsCat;
    c.classList.toggle("on", on);
    c.setAttribute("aria-hidden", String(!on));
  });
  nav.querySelectorAll("button").forEach((b) => {
    const on = b.dataset.cat === _settingsCat;
    b.classList.toggle("on", on);
    b.setAttribute("aria-selected", String(on));
    b.tabIndex = on ? 0 : -1;
  });
  if (resetScroll) {
    const sc = p.querySelector(".settings-scroll");
    if (sc) sc.scrollTop = 0;
  }
}

export function renderSettings(root) {
  root.innerHTML = '<div class="settings-page">' +
    '<div class="settings-head"><div><h3>设置</h3><p>设置中心 · 改动即时保存</p></div><span class="settings-auto"><i></i>自动保存</span></div>' +
    '<div class="settings-body">' +
      '<div class="settings-scroll">' +
        '<div class="settings-cat" role="tabpanel" aria-labelledby="set-tab-appearance" id="set-panel-appearance" data-cat="appearance"><div class="settings-grid"></div></div>' +
        '<div class="settings-cat" role="tabpanel" aria-labelledby="set-tab-notify" id="set-panel-notify" data-cat="notify"><div class="settings-grid"></div></div>' +
        '<div class="settings-cat" role="tabpanel" aria-labelledby="set-tab-grab" id="set-panel-grab" data-cat="grab"><div class="settings-grid"></div></div>' +
        '<div class="settings-cat" role="tabpanel" aria-labelledby="set-tab-system" id="set-panel-system" data-cat="system"><div class="settings-grid"></div></div>' +
        '<div class="settings-cat" role="tabpanel" aria-labelledby="set-tab-maintenance" id="set-panel-maintenance" data-cat="maintenance"><div class="settings-grid"></div></div>' +
      '</div>' +
    '</div></div>';
  root.querySelector(".settings-body").insertAdjacentHTML("afterbegin", settingsNavHtml());
  const nav = root.querySelector(".settings-nav");
  const hydrate = (cat) => {
    const panel = root.querySelector('.settings-cat[data-cat="' + cat + '"] .settings-grid');
    const build = SETTINGS_PANELS[cat];
    if (!panel || panel.dataset.ready === "1" || !build) return;
    panel.innerHTML = build();
    panel.dataset.ready = "1";
    const bind = SETTINGS_BINDERS[cat];
    if (bind) bind(root);
  };
  const catButtons = [...nav.querySelectorAll("button")];
  const activate = (button) => {
    hydrate(button.dataset.cat);
    _settingsCat = button.dataset.cat;
    try { localStorage.setItem(SETTINGS_PANE_KEY, _settingsCat); } catch (e) { /* storage unavailable */ }
    applySettingsCat(root, nav, true);
  };
  catButtons.forEach((b, i) => {
    b.onclick = () => activate(b);
    b.addEventListener("keydown", (e) => {
      if (!["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
      e.preventDefault();
      let next = i;
      if (e.key === "ArrowDown" || e.key === "ArrowRight") next = (i + 1) % catButtons.length;
      else if (e.key === "ArrowUp" || e.key === "ArrowLeft") next = (i - 1 + catButtons.length) % catButtons.length;
      else if (e.key === "Home") next = 0;
      else if (e.key === "End") next = catButtons.length - 1;
      catButtons[next].focus(); activate(catButtons[next]);
    });
  });
  hydrate(_settingsCat);
  applySettingsCat(root, nav);
}

function renderStorageInfo(p, info) {
  const pathEl = p.querySelector("#storagePath");
  const modeEl = p.querySelector("#storageMode");
  const button = p.querySelector("#storageChoose");
  if (pathEl) {
    pathEl.textContent = info.root;
    pathEl.title = info.root;
  }
  if (modeEl) {
    modeEl.textContent = info.custom ? "自定义位置" : (info.packaged ? "默认位置" : "项目位置");
    modeEl.classList.toggle("custom", !!info.custom);
  }
  if (button) button.disabled = !info.canChange;
}

export function bindSystemPanel(p) {
  const button = p.querySelector("#storageChoose");
  const api = window.api || {};
  const load = async () => {
    if (typeof api.storageInfo !== "function") {
      const pathEl = p.querySelector("#storagePath");
      if (pathEl) pathEl.textContent = "桌面主进程连接后才能查看";
      if (button) button.disabled = true;
      return;
    }
    try {
      renderStorageInfo(p, await api.storageInfo());
    } catch (error) {
      const pathEl = p.querySelector("#storagePath");
      if (pathEl) pathEl.textContent = "暂时无法读取储存位置";
      if (button) button.disabled = true;
    }
  };
  if (button) button.onclick = async () => {
    if (typeof api.storageChoose !== "function") return;
    const label = p.querySelector("#storageChooseText");
    button.disabled = true;
    if (label) label.textContent = "正在迁移…";
    try {
      const result = await api.storageChoose();
      if (result && result.cancelled) return;
      if (!result || result.ok === false) {
        toast((result && result.error) || "无法更改储存位置", "err");
        return;
      }
      renderStorageInfo(p, result.info);
      toast("储存位置已更改，数据已迁移");
      if (window.refreshAll) window.refreshAll();
    } catch (error) {
      toast((error && error.message) || "无法更改储存位置", "err");
    } finally {
      if (label) label.textContent = "更改位置";
      button.disabled = false;
    }
  };
  load();
}

export function bindGrabPanel(p) {
  p.querySelectorAll("[data-td]").forEach((el) => el.onchange = async () => {
    const td = Object.assign({}, (S.settings && S.settings.task_defaults) || {});
    td[el.dataset.td] = el.checked;
    if (await saveSettings({ task_defaults: td })) {
      if (S.settings) S.settings.task_defaults = td;
      toast("抢票默认值已保存");
    }
  });
  const poll = p.querySelector("#sPoll");
  if (poll) poll.onchange = async () => {
    const v = Number(poll.value);
    if (!Number.isFinite(v) || v < 1 || v > 60) { markInvalid(poll); toast("轮询间隔需 1–60 秒", "err"); return; }
    if (await saveSettings({ poll_interval_seconds: Math.round(v) })) {
      if (S.settings) S.settings.poll_interval_seconds = Math.round(v);
      toast("轮询间隔已保存");
    }
  };
}

function readMailForm(p) {
  return {
    enabled: p.querySelector("#sEnabled").checked,
    smtp_host: p.querySelector("#sHost").value.trim(),
    smtp_port: Number(p.querySelector("#sPort").value) || 465,
    username: p.querySelector("#sUser").value.trim(),
    password: p.querySelector("#sPwd").value,
    from: p.querySelector("#sUser").value.trim(),
    to: p.querySelector("#sTo").value.split(/[,，\s]+/).filter(Boolean),
  };
}

function syncMailStatus(p, emailNew) {
  if (!S.settings) S.settings = {};
  const old = S.settings.email || {};
  S.settings.email = Object.assign({}, old, emailNew, {
    password: old.password || (emailNew.password ? "******" : ""),
  });
  S.settings.notify_enabled = !!emailNew.enabled;
  const text = emailNew.enabled ? "已启用" : "未启用";
  const badge = p.querySelector("#mailStatus");
  if (badge) {
    badge.textContent = text;
    badge.className = "status " + (emailNew.enabled ? "succ" : "canc");
  }
  const state = p.querySelector("#mailSaveState");
  if (state) {
    state.textContent = "已保存 " + new Date().toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
    state.classList.add("saved");
    clearTimeout(state._timer);
    state._timer = setTimeout(() => { state.classList.remove("saved"); state.textContent = "修改任意项即保存"; }, 2400);
  }
}

function mailHelpHtml() {
  return '<h3>邮件通知设置帮助</h3><div class="mail-help">' +
    '<p>启用邮件通知后，抢票成功与订单状态变化会发送到收件人邮箱。授权码不是邮箱登录密码，按下面步骤单独获取。</p>' +
    '<h4>一、获取 QQ 邮箱授权码</h4><ol>' +
    '<li>电脑浏览器打开 <b>mail.qq.com</b>，登录要作为发件人的 QQ 邮箱。</li>' +
    '<li>点右上角「设置」→「账号与安全」→「安全设置」。</li>' +
    '<li>找到「IMAP/SMTP 服务」或「POP3/IMAP/SMTP/Exchange/CardDAV/CalDAV 服务」，点「开启」。</li>' +
    '<li>按提示完成短信验证，页面会显示 16 位授权码；它只显示一次，先复制保存。</li>' +
    '<li>回到本页，把授权码填到「授权码」，不要填 QQ 登录密码。</li></ol>' +
    '<h4>二、详细邮件设置</h4>' +
    '<table><thead><tr><th>邮箱</th><th>SMTP 服务器</th><th>端口</th></tr></thead><tbody>' +
    '<tr><td>QQ 邮箱</td><td>smtp.qq.com</td><td>465（SSL）</td></tr>' +
    '<tr><td>163 邮箱</td><td>smtp.163.com</td><td>465（SSL）</td></tr>' +
    '<tr><td>126 邮箱</td><td>smtp.126.com</td><td>465（SSL）</td></tr>' +
    '<tr><td>Gmail</td><td>smtp.gmail.com</td><td>587（STARTTLS）</td></tr>' +
    '<tr><td>Outlook</td><td>smtp.office365.com</td><td>587（STARTTLS）</td></tr>' +
    '</tbody></table>' +
    '<p>发件邮箱和授权码必须属于同一个邮箱账号；收件人可以填多个，用逗号分隔。保存后点「发送测试邮件」，失败时先检查授权码是否过期、SMTP 服务是否开启、端口是否被防火墙拦截。</p>' +
    '</div><div class="form-actions"><button class="btn btn-call" id="mailHelpOk">知道了</button></div>';
}

export function bindMailPanel(p) {
  // 每个字段 change 立即保存；串行队列保证快速连续修改时不会带着旧 stamp
  // 并发提交（后一次冲突会把前一次刚填的字段吞掉）。
  let saveChain = Promise.resolve();
  const runSave = async (quiet) => {
    const emailNew = readMailForm(p);
    if (!await saveSettings({ email: emailNew })) return false;
    syncMailStatus(p, emailNew);
    if (!quiet) toast("邮件设置已保存");
    return true;
  };
  const save = (quiet) => {
    const task = saveChain.then(() => runSave(quiet), () => runSave(quiet));
    saveChain = task.catch(() => false);
    return task;
  };
  p.querySelectorAll("[data-mail]").forEach((el) => el.addEventListener("change", () => save(true)));
  const help = p.querySelector("#setPanelHelp");
  if (help) help.onclick = () => {
    const { modal, close } = openModal(mailHelpHtml(), "business");
    modal.querySelector("#mailHelpOk").onclick = close;
  };
  p.querySelector("#sTest").onclick = async () => {
    const emailNew = readMailForm(p);
    if (!emailNew.username || !emailNew.to.length) {
      toast("请先填写发件邮箱和收件人", "err");
      return;
    }
    // 测试前先保存当前表单，避免测到旧配置（旧逻辑只读磁盘）。
    if (!await save(true)) return;
    toast("正在发送测试邮件…");
    const r = await call("testEmail");
    const msg = (r && (r.message || r.error)) || (r && r.ok ? "测试邮件已发送" : "测试邮件发送失败");
    toast(msg, r && r.ok ? "" : "err");
  };
}

// 设置控件就地同步：保存后只刷新值，不重建整页（避免滑块/选中态闪一下）。
export function syncAppearControls(p) {
  const a = S.appear || {};
  const setRange = (id, key, unit, def) => {
    const el = p.querySelector("#" + id), lab = p.querySelector("#" + id + "V");
    if (!el) return;
    const v = a[key] ?? def;
    el.value = v;
    el.setAttribute("aria-valuetext", v + unit);
    if (lab) lab.textContent = v + unit;
  };
  setRange("aTransparency", "transparency", "%", APPEAR_DEF.transparency);
  setRange("aBlur", "blur", "px", APPEAR_DEF.blur);
  setRange("aLogh", "logh", "rem", 7.6);
  const wall = p.querySelector("#aWall");
  if (wall) wall.value = a.wall || "image";
  const wallPos = p.querySelector("#aWallPos");
  if (wallPos) wallPos.value = a.wallPos || "center";
  p.querySelectorAll("[data-wall-row]").forEach((row) => { row.hidden = a.wall === "flat"; });
  const row = p.querySelector("#aWRow");
  if (row) row.hidden = a.wall !== "custom";
  const url = p.querySelector("#aWallUrl");
  if (url) url.value = a.custom && !String(a.custom).startsWith("data:") ? a.custom : "";
}

let _appearControls = null;
let _appearSyncBound = false;
function bindAppearanceSync() {
  if (_appearSyncBound) return;
  _appearSyncBound = true;
  window.addEventListener("x12306:appearancechange", () => {
    if (_appearControls && _appearControls.isConnected) syncAppearControls(_appearControls);
  });
}

const WALL_MAX_EDGE = 2560;
const WALL_MAX_FILE_BYTES = 25 * 1024 * 1024;
const WALL_MAX_STORED_BYTES = 2.6 * 1024 * 1024;

async function prepareWallpaper(file) {
  if (!file || !String(file.type || "").startsWith("image/")) {
    throw new Error("请选择图片文件");
  }
  if (file.size > WALL_MAX_FILE_BYTES) {
    throw new Error("图片不能超过 25 MB");
  }
  let source;
  let revoke = "";
  try {
    if (window.createImageBitmap) {
      source = await createImageBitmap(file, { imageOrientation: "from-image" });
    } else {
      revoke = URL.createObjectURL(file);
      source = await new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error("无法读取这张图片"));
        img.src = revoke;
      });
    }
    const sw = source.width || source.naturalWidth;
    const sh = source.height || source.naturalHeight;
    if (!sw || !sh) throw new Error("图片尺寸无效");
    let scale = Math.min(1, WALL_MAX_EDGE / Math.max(sw, sh));
    let quality = 0.86;
    let blob;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(sw * scale));
      canvas.height = Math.max(1, Math.round(sh * scale));
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("无法处理这张图片");
      // JPEG keeps large photos within localStorage's quota. The image is a
      // background only, so alpha is flattened onto the same neutral white.
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
      blob = await new Promise((resolve, reject) => canvas.toBlob(
        (out) => out ? resolve(out) : reject(new Error("无法生成壁纸")),
        "image/jpeg",
        quality,
      ));
      if (blob.size <= WALL_MAX_STORED_BYTES) break;
      scale *= 0.82;
      quality = Math.max(0.68, quality - 0.06);
    }
    if (!blob || blob.size > WALL_MAX_STORED_BYTES) {
      throw new Error("图片压缩后仍然过大");
    }
    return await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(new Error("无法保存这张图片"));
      reader.readAsDataURL(blob);
    });
  } finally {
    if (source && source.close) source.close();
    if (revoke) URL.revokeObjectURL(revoke);
  }
}

export function bindAppearPanel(p) {
  _appearControls = p;
  bindAppearanceSync();
  const apply = () => { applyAppearance(); syncAppearControls(p); };
  const bindMaterialRange = (id, key, unit) => {
    const input = p.querySelector("#" + id);
    if (!input) return;
    const label = p.querySelector("#" + id + "V");
    input.oninput = () => {
      S.appear[key] = Number(input.value);
      input.setAttribute("aria-valuetext", input.value + unit);
      if (label) label.textContent = input.value + unit;
      applyAppearance();
    };
    input.onchange = apply;
  };
  bindMaterialRange("aTransparency", "transparency", "%");
  bindMaterialRange("aBlur", "blur", "px");
  const logh = p.querySelector("#aLogh");
  if (logh) {
    const label = p.querySelector("#aLoghV");
    logh.oninput = () => {
      S.appear.logh = Number(logh.value);
      logh.setAttribute("aria-valuetext", logh.value + "rem");
      if (label) label.textContent = logh.value + "rem";
      applyAppearance();
    };
    logh.onchange = apply;
  }
  const wall = p.querySelector("#aWall");
  if (wall) wall.onchange = () => { S.appear.wall = wall.value; apply(); };
  const wallPos = p.querySelector("#aWallPos");
  if (wallPos) wallPos.onchange = () => { S.appear.wallPos = wallPos.value; apply(); };
  const wurl = p.querySelector("#aWallUrl");
  if (wurl) wurl.onchange = () => { S.appear.custom = wurl.value.trim(); apply(); };
  const wfile = p.querySelector("#aWallFile");
  if (wfile) {
    p.querySelector("#aWallPick").onclick = () => wfile.click();
    wfile.onchange = async () => {
      const f = wfile.files && wfile.files[0];
      if (!f) return;
      wfile.value = "";
      try {
        const dataUrl = await prepareWallpaper(f);
        S.appear.wall = "custom";
        S.appear.custom = dataUrl;
        const persisted = applyAppearance();
        syncAppearControls(p);
        if (!persisted) {
          S.appear.custom = "";
          applyAppearance();
          throw new Error("存储空间不足，请换一张更小的图片");
        }
        toast("背景已更新");
      } catch (e) {
        toast(e && e.message ? e.message : "无法读取这张图片", "err");
      }
    };
  }
}

export function bindMaintPanel(p) {
  p.querySelector("#aReset").onclick = () => {
    S.appear = Object.assign({}, APPEAR_DEF);
    applyAppearance();
    toast("外观已恢复默认");
  };
  p.querySelector("#aWipe").onclick = async () => {
    if (!await confirmBox("清空本地数据？", "仅清除本机保存的外观偏好与缓存，不影响服务器上的任务与配置。")) return;
    try { localStorage.clear(); } catch (e) { /* 忽略 */ }
    toast("已清空本地数据"); setTimeout(() => location.reload(), 600);
  };
}

export async function refreshSettings() {
  try {
    S.settings = await call("getSettings");
    S.settingsStamp = (S.settings && S.settings.stamp) || null;
    if (S.page === "settings") renderPage();
  } catch (e) { /* ignore */ }
}

// 设置页保存的统一收口：带上乐观并发基线，冲突（抢票进程/另一窗口已改）
// 时后端返回 {ok:false} 且不落盘 —— 提示并使本地状态回落到磁盘真实值。
export async function saveSettings(params) {
  const r = await call("saveSettings", Object.assign({ expect_stamp: S.settingsStamp }, params));
  if (r && r.ok === false) { toast(r.error || "保存失败", "err"); refreshSettings(); return false; }
  if (r && r.stamp) S.settingsStamp = r.stamp;
  return true;
}

registerPage("settings", renderSettings);
