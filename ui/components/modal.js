/* components/modal.js —— 模态框（#overlay/#modal）与确认框。
   #modal 是全应用唯一的弹窗槽：openModal 无条件替换内容。弹窗分两类：
   business（任务/乘车人表单、确认框等业务弹窗，默认）与 expired（登录失效
   弹窗）。openModal 记录当前类别，close 时通知 onModalClosed 订阅者——
   session.js 据此实现「业务弹窗开着时失效提示先降级、弹窗关后再补弹」，
   避免失效弹窗直接冲掉用户未保存的表单输入。 */
import { $, esc } from "./dom.js";
import { bounceSymbol } from "./motion.js";
import { icon } from "./icons.js";


let _kind = null;   // 当前弹窗类别："business" | "expired" | null（无弹窗）
let _seq = 0;       // 每次 openModal 递增；close 只清自己那一层的类别标记
const _closedHooks = [];
let _scrollIndicatorCleanup = null;

export function modalKind() { return _kind; }
export function onModalClosed(fn) { _closedHooks.push(fn); }

function disposeScrollIndicator() {
  if (_scrollIndicatorCleanup) {
    const dispose = _scrollIndicatorCleanup;
    _scrollIndicatorCleanup = null;
    dispose();
  }
}

function attachScrollIndicator(modal) {
  disposeScrollIndicator();
  const overlay = $("#overlay");
  const track = document.createElement("div");
  track.className = "modal-scroll-track";
  track.setAttribute("aria-hidden", "true");
  const indicator = document.createElement("div");
  indicator.className = "modal-scroll-indicator";
  indicator.setAttribute("aria-hidden", "true");
  overlay.appendChild(track);
  overlay.appendChild(indicator);

  let frame = 0;
  let dragging = false;
  let dragStartY = 0;
  let dragStartScroll = 0;
  let dragTravel = 1;
  let dragMaxScroll = 1;
  const setVisible = (on) => {
    track.classList.toggle("visible", on);
    indicator.classList.toggle("visible", on);
  };
  const place = () => {
    frame = 0;
    const contentHeight = modal.scrollHeight;
    const viewportHeight = modal.clientHeight;
    if (overlay.classList.contains("hidden") || contentHeight <= viewportHeight + 1) {
      setVisible(false);
      return;
    }
    const rect = modal.getBoundingClientRect();
    const head = modal.querySelector(".modal-head");
    const footer = modal.querySelector(".modal-footer-actions");
    const headRect = head ? head.getBoundingClientRect() : null;
    const footerRect = footer ? footer.getBoundingClientRect() : null;
    const trackTop = Math.max(
      rect.top + 2,
      headRect ? Math.min(rect.bottom, headRect.bottom) + 2 : rect.top + 2
    );
    const footerVisible = footerRect
      && footerRect.top < rect.bottom - 1
      && footerRect.bottom > rect.top;
    const trackBottom = Math.max(
      trackTop + 1,
      footerVisible ? Math.min(rect.bottom - 2, footerRect.top - 2) : rect.bottom - 6
    );
    const trackHeight = Math.max(1, trackBottom - trackTop);
    const thumb = Math.max(24, Math.min(trackHeight, trackHeight * viewportHeight / contentHeight));
    const maxScroll = Math.max(1, contentHeight - viewportHeight);
    const progress = Math.max(0, Math.min(1, modal.scrollTop / maxScroll));
    const x = Math.round(rect.right - 12);
    track.style.height = trackHeight.toFixed(1) + "px";
    track.style.transform = "translate3d(" + x + "px," + Math.round(trackTop) + "px,0)";
    indicator.style.height = thumb.toFixed(1) + "px";
    indicator.style.transform =
      "translate3d(" + x + "px," +
      Math.round(trackTop + (trackHeight - thumb) * progress) + "px,0)";
    setVisible(true);
  };
  const refresh = () => {
    if (!frame) frame = requestAnimationFrame(() => place());
  };
  const onScroll = () => {
    if (frame) cancelAnimationFrame(frame);
    place();
  };
  const onPointerDown = (event) => {
    if (event.button !== 0 || modal.scrollHeight <= modal.clientHeight + 1) return;
    event.preventDefault();
    event.stopPropagation();
    dragging = true;
    dragStartY = event.clientY;
    dragStartScroll = modal.scrollTop;
    const trackHeight = parseFloat(track.style.height) || 1;
    const thumb = parseFloat(indicator.style.height) || 24;
    dragTravel = Math.max(1, trackHeight - thumb);
    dragMaxScroll = Math.max(1, modal.scrollHeight - modal.clientHeight);
    setVisible(true);
    try { indicator.setPointerCapture(event.pointerId); } catch (_) {}
  };
  const onPointerMove = (event) => {
    if (!dragging) return;
    const delta = (event.clientY - dragStartY) / dragTravel * dragMaxScroll;
    modal.scrollTop = Math.max(0, Math.min(dragMaxScroll, dragStartScroll + delta));
  };
  const endDrag = (event) => {
    if (!dragging) return;
    dragging = false;
    try {
      if (indicator.hasPointerCapture(event.pointerId)) indicator.releasePointerCapture(event.pointerId);
    } catch (_) {}
  };
  modal.addEventListener("scroll", onScroll, { passive: true });
  indicator.addEventListener("pointerdown", onPointerDown);
  indicator.addEventListener("pointermove", onPointerMove);
  indicator.addEventListener("pointerup", endDrag);
  indicator.addEventListener("pointercancel", endDrag);
  window.addEventListener("resize", refresh);
  const resizeObserver = typeof ResizeObserver === "function" ? new ResizeObserver(refresh) : null;
  if (resizeObserver) resizeObserver.observe(modal);
  const mutationObserver = new MutationObserver(refresh);
  mutationObserver.observe(modal, { childList: true, subtree: true, attributes: true });

  const dispose = () => {
    if (frame) cancelAnimationFrame(frame);
    modal.removeEventListener("scroll", onScroll);
    indicator.removeEventListener("pointerdown", onPointerDown);
    indicator.removeEventListener("pointermove", onPointerMove);
    indicator.removeEventListener("pointerup", endDrag);
    indicator.removeEventListener("pointercancel", endDrag);
    window.removeEventListener("resize", refresh);
    if (resizeObserver) resizeObserver.disconnect();
    mutationObserver.disconnect();
    track.remove();
    indicator.remove();
  };
  _scrollIndicatorCleanup = dispose;
  refresh();
  return dispose;
}

export function openModal(html, kind) {
  const modal = $("#modal");
  // 每次打开重置修饰类：sale-wide / grab-form 等一次性宽度类不能残留到下一个弹窗
  modal.className = "modal glass glass-surface";
  const mySeq = ++_seq;
  modal.innerHTML = '<button class="modal-close" type="button" data-modal-close aria-label="关闭弹窗">' +
    icon("close") + "</button>" + html;
  const head = modal.querySelector(".modal-head");
  if (head) {
    let headActions = head.querySelector(".modal-head-actions");
    if (!headActions) {
      headActions = document.createElement("div");
      headActions.className = "modal-head-actions";
      head.appendChild(headActions);
    }
    const closeButton = modal.querySelector("[data-modal-close]");
    if (closeButton) headActions.appendChild(closeButton);
    modal.classList.add("has-modal-head");
  }
  if (modal.querySelector(".modal-footer-actions")) modal.classList.add("has-modal-footer");
  // #modal is reused. Always start a new dialog at its top instead of
  // inheriting the previous form's scroll offset.
  modal.scrollTop = 0;
  modal.scrollLeft = 0;
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");
  modal.tabIndex = -1;
  const heading = modal.querySelector("h3");
  if (heading) {
    if (!heading.id) heading.id = "modal-title-" + mySeq;
    modal.setAttribute("aria-labelledby", heading.id);
  } else {
    modal.setAttribute("aria-label", "对话框");
  }
  const description = modal.querySelector("p") || modal.querySelector(".acct-row, .sale-hint");
  if (description) {
    if (!description.id) description.id = "modal-desc-" + mySeq;
    modal.setAttribute("aria-describedby", description.id);
  } else {
    modal.removeAttribute("aria-describedby");
  }
  const blocked = $("#appShell") || $(".settings-shell");
  if (blocked) blocked.inert = true;
  $("#overlay").classList.remove("hidden");
  const disposeIndicator = attachScrollIndicator(modal);
  bounceSymbol(modal.querySelector(".dialog-symbol .ui-icon"), { lift: 3, scale: 1.1, duration: 520 });
  _kind = kind || "business";
  let closed = false;
  const prevFocus = document.activeElement;
  // 焦点管理：打开把焦点送进弹窗，Tab 在弹窗内循环，Esc 关闭，关后还回原位
  const focusables = () => [...modal.querySelectorAll("button, [href], input:not([type=hidden]), select, textarea, [contenteditable='true'], [tabindex]:not([tabindex='-1'])")]
    .filter((el) => !el.disabled && el.offsetParent !== null);
  setTimeout(() => {
    try {
      const list = focusables();
      (list.find((el) => !el.matches("[data-modal-close]")) || list[0] || modal).focus();
    } catch (e) { /* focus can fail during window teardown */ }
  }, 0);
  const onKey = (e) => {
    if (e.key === "Escape") { e.preventDefault(); close(); return; }
    if (e.key === "Tab") {
      const f = focusables();
      if (!f.length) return;
      const first = f[0], last = f[f.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    }
  };
  document.addEventListener("keydown", onKey);
  const close = () => {
    if (closed) return;
    closed = true;
    document.removeEventListener("keydown", onKey);
    if (_scrollIndicatorCleanup === disposeIndicator) _scrollIndicatorCleanup = null;
    disposeIndicator();
    $("#overlay").classList.add("hidden");
    if (blocked) blocked.inert = false;
    if (_seq === mySeq) _kind = null;
    try { prevFocus && prevFocus.focus && prevFocus.focus(); } catch (e) {}
    _closedHooks.forEach((fn) => { try { fn(); } catch (e) { /* 订阅者异常不影响关窗 */ } });
  };
  modal.querySelector("[data-modal-close]").onclick = close;
  $("#overlay").onclick = (e) => { if (e.target.id === "overlay") close(); };
  return { modal, close };
}

export function confirmBox(title, text, okLabel) {
  return new Promise((res) => {
    const { modal, close } = openModal(
      '<h3>' + esc(title) + '</h3><p class="muted" style="margin:8px 0 14px;white-space:pre-line">' + esc(text) + '</p>' +
      '<div class="form-actions"><button class="btn btn-ghost" data-a="no">取消</button>' +
      '<button class="btn btn-call" data-a="yes">' + esc(okLabel || "确定") + '</button></div>');
    modal.querySelector('[data-a=no]').onclick = () => { close(); res(false); };
    modal.querySelector('[data-a=yes]').onclick = () => { close(); res(true); };
  });
}
