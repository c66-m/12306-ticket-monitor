/* One keyboard-complete action menu for context menus, row "More" buttons,
   and passenger actions. Items are real buttons and focus returns to the
   element that opened the menu. */
import { S } from "../store.js";
import { $, esc } from "./dom.js";

let _cleanup = null;

export function showDD(items, x, y, opts = {}) {
  if (_cleanup) _cleanup(false);
  const dd = $("#dd");
  const opener = opts.opener || (document.activeElement && document.activeElement.focus ? document.activeElement : null);
  const restoreTo = opts.restoreFocus || opener;

  dd.innerHTML = items.map((it, idx) => {
    const label = String(it.label || "").replace(/^[^\p{L}\p{N}]+/u, "");
    return '<button type="button" class="item' + (it.danger ? " danger" : "") +
      '" role="menuitem" tabindex="-1" data-i="' + idx + '">' + esc(label) + "</button>";
  }).join("");
  dd.setAttribute("role", "menu");
  dd.setAttribute("aria-label", opts.label || "操作菜单");
  dd.classList.remove("hidden");

  const width = Math.max(188, dd.offsetWidth);
  const height = Math.max(44, dd.offsetHeight);
  dd.style.left = Math.max(8, Math.min(x, window.innerWidth - width - 8)) + "px";
  dd.style.top = Math.max(8, Math.min(y, window.innerHeight - height - 8)) + "px";
  S.dd = items;

  const buttons = () => [...dd.querySelectorAll('[role="menuitem"]')];
  const focusAt = (idx) => {
    const list = buttons();
    if (!list.length) return;
    list[(idx + list.length) % list.length].focus();
  };

  const cleanup = (restore) => {
    if (_cleanup !== cleanup) return;
    _cleanup = null;
    dd.classList.add("hidden");
    dd.onkeydown = null;
    dd.onclick = null;
    document.removeEventListener("pointerdown", outside, true);
    window.removeEventListener("blur", onBlur);
    window.removeEventListener("resize", onBlur);
    if (restore && restoreTo && restoreTo.isConnected && restoreTo.focus) {
      try { restoreTo.focus(); } catch (e) { /* opener was removed */ }
    }
  };
  const outside = (event) => {
    if (!dd.contains(event.target)) cleanup(true);
  };
  const onBlur = () => cleanup(true);

  dd.onkeydown = (event) => {
    const list = buttons();
    if (!list.length) return;
    const current = Math.max(0, list.indexOf(document.activeElement));
    let next = null;
    if (event.key === "ArrowDown") next = current + 1;
    else if (event.key === "ArrowUp") next = current - 1;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = list.length - 1;
    else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      cleanup(true);
      return;
    } else if (event.key === "Tab") {
      cleanup(false);
      return;
    }
    if (next !== null) {
      event.preventDefault();
      focusAt(next);
    }
  };
  dd.onclick = (event) => {
    const button = event.target.closest("[data-i]");
    if (!button) return;
    event.stopPropagation();
    const item = S.dd[Number(button.dataset.i)];
    cleanup(true);
    if (item && item.fn) item.fn();
  };

  document.addEventListener("pointerdown", outside, true);
  window.addEventListener("blur", onBlur);
  window.addEventListener("resize", onBlur);
  _cleanup = cleanup;
  requestAnimationFrame(() => focusAt(0));
}
