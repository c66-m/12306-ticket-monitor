/* components/motion.js —— 本界面实际使用的动效层。
   Spring 负责状态符号的回弹曲线，WAAPI 在合成层播放；FLIP 与 Roll
   分别处理列表重排和数字变化。所有入口统一尊重减少动态效果。 */

const TAU = Math.PI * 2;
const clamp = (x, a = 0, b = 1) => Math.max(a, Math.min(b, x));

export class Spring {
  constructor(v = 0, response = .35, damping = .82) { this.v = this.t = v; this.vel = 0; this.tune(response, damping); }
  tune(response, damping) { this.k = (TAU / response) ** 2; this.c = 2 * damping * TAU / response; return this; }
  to(t, vel) { this.t = t; if (vel !== undefined) this.vel = vel; return this; }
  jump(v) { this.v = this.t = v; this.vel = 0; return this; }
  step(dt) {
    if (reducedMotion()) return this.jump(this.t).v;
    if (this.v === this.t && this.vel === 0) return this.v;
    const n = Math.max(1, Math.ceil(dt * 240)), h = dt / n;
    for (let i = 0; i < n; i++) { this.vel += (-this.k * (this.v - this.t) - this.c * this.vel) * h; this.v += this.vel * h; }
    const e = Math.max(1, Math.abs(this.t)) * 2e-4;
    if (Math.abs(this.v - this.t) < e && Math.abs(this.vel) < e * 10) { this.v = this.t; this.vel = 0; }
    return this.v;
  }
  get rest() { return this.v === this.t && this.vel === 0; }
}

export function reducedMotion() {
  try {
    return matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch (e) { return false; }
}

/* ── 4. FLIP：列表重排只动 transform ── */
export function flipList(container, mutate, { selector = '.task', keyAttr = 'data-name', dur = 320, easing = 'cubic-bezier(.2,.8,.2,1)' } = {}) {
  const els = () => [...container.querySelectorAll(selector)];
  const first = new Map(els().map(e => [e.getAttribute(keyAttr), e.getBoundingClientRect()]));
  mutate();
  if (reducedMotion()) return;
  els().forEach((e, i) => {
    const f = first.get(e.getAttribute(keyAttr));
    e.getAnimations().forEach(a => a.id === 'flip' && a.cancel());
    if (!f) {
      const a = e.animate([{ opacity: 0, transform: 'scale(.975)' }, { opacity: 1, transform: 'none' }], { duration: dur, easing, delay: Math.min(i, 8) * 20, fill: 'backwards' });
      a.id = 'flip'; return;
    }
    const r = e.getBoundingClientRect();
    const dx = f.left - r.left, dy = f.top - r.top;
    const sx = r.width > 0 ? f.width / r.width : 1;
    const sy = r.height > 0 ? f.height / r.height : 1;
    if (Math.abs(dx) < .3 && Math.abs(dy) < .3 && Math.abs(sx - 1) < .01 && Math.abs(sy - 1) < .01) return;
    const a = e.animate([
      { transformOrigin: '0 0', transform: 'translate(' + dx + 'px,' + dy + 'px) scale(' + sx + ',' + sy + ')' },
      { transformOrigin: '0 0', transform: 'none' },
    ], { duration: dur, easing, fill: 'backwards' });
    a.id = 'flip';
  });
}

/* ── 5. Roll：数字滚动槽（机械计数器，两行错时 60ms） ── */
export function roll(slot, html, dir = 1) {
  if (slot._v === html) return;
  slot._v = html;
  slot.classList.add('roll-slot');
  const old = slot.lastElementChild;
  const nu = document.createElement('span');
  nu.className = 'roll-r'; nu.innerHTML = html;
  slot.append(nu);
  if (reducedMotion()) { old?.remove(); return; }
  nu.animate([{ transform: 'translateY(' + dir * 70 + '%)', opacity: 0 }, { transform: 'none', opacity: 1 }], { duration: 240, easing: 'cubic-bezier(.2,.8,.2,1)' });
  if (old) old.animate([{ transform: 'none', opacity: 1 }, { transform: 'translateY(' + -dir * 70 + '%)', opacity: 0 }], { duration: 180, easing: 'ease-in', fill: 'forwards' }).onfinish = () => old.remove();
}

/* ==========================================================================
   v4 · 全局 Motion Design System 控制层
   - 统一 token（JS 镜像，与 style.css :root 的 --m-* 对齐）
   - 统一 API：anim() / staggerIn() / setLoading() / markInvalid() / initTooltips()
   ========================================================================== */
export const MOTION = Object.freeze({
  dur: { instant: 220, fast: 300, base: 420, slow: 620, max: 700 },
  ease: {
    springTight: 'cubic-bezier(.34,1.56,.64,1)',
    springSoft: 'cubic-bezier(.3,1.2,.5,1)',
    springSettle: 'cubic-bezier(.2,.8,.2,1)',
    enter: 'cubic-bezier(.6,0,.3,1)',
    out: 'cubic-bezier(.2,.7,.3,1)',
  },
  dist: { nudge: 2, lift: 4, slide: 6 },
  stagger: 30,
});

/* 统一单次动画入口：自动套 reduced-motion（归零）、统一 easing/duration 默认值 */
export function anim(el, frames, opts = {}) {
  if (!el || !el.animate) return null;
  const o = Object.assign({ duration: MOTION.dur.fast, easing: MOTION.ease.springSettle, fill: 'backwards' }, opts);
  if (reducedMotion()) { o.duration = 0; o.delay = 0; }
  try { return el.animate(frames, o); } catch (e) { return null; }
}

/* SF Symbols-style bounce: brief lift, one restrained overshoot, then settle.
   Used only for state-changing actions (selection, power, modal symbol) and
   never as a looping decoration. */
export function bounceSymbol(el, {
  lift = 2, scale = 1.08, duration = MOTION.dur.base,
} = {}) {
  if (!el || reducedMotion()) return null;
  el.getAnimations().forEach((a) => {
    const id = String(a.id || "");
    if (id.startsWith("m-symbol-") || id.startsWith("m-press-")) a.cancel();
  });
  // 20% 快速抬起并放大，余下 80% 从峰值平滑收回。用独立 translate/scale
  // 属性，保留图标自身可能使用的 rotate 等功能 transform。
  const frames = [
    {
      translate: "0px 0px",
      scale: "1",
      offset: 0,
      easing: "cubic-bezier(.2,.8,.2,1)",
    },
    {
      translate: "0px " + (-lift) + "px",
      scale: String(scale),
      offset: 0.2,
      easing: "cubic-bezier(.22,1,.36,1)",
    },
    {
      translate: "0px 0px",
      scale: "1",
      offset: 1,
    },
  ];
  const a = anim(el, frames, { duration, easing: "linear", fill: "none" });
  if (a) a.id = "m-symbol-bounce";
  return a;
}

/* Tactile pointer feedback for icon-bearing controls. Initial press is nearly
   immediate; release is a short spring. One delegated listener serves every
   current and future page, so rerenders never accumulate handlers. */
const _pressAnim = new WeakMap();
const PRESS_SELECTOR = [
  ".btn", ".wb", ".mb", ".session-chip",
  ".monitor-toggle", ".mini-engine", ".mini-account", ".seg button",
  ".chip", ".grab-tab", ".settings-nav button", ".seat.pick",
  ".mt-train-pick", ".station-dd .item", ".search-dd .it",
].join(",");

function _pressHost(target) {
  if (!target || !target.closest) return null;
  const host = target.closest(PRESS_SELECTOR);
  if (!host || host.disabled || host.getAttribute("aria-disabled") === "true") return null;
  return host;
}

function _pressVisual(host) {
  return host.querySelector(".ui-icon, .dot");
}

function _cancelPress(target) {
  const held = _pressAnim.get(target);
  if (held) {
    try { held.cancel(); } catch (e) { /* already removed */ }
  }
  _pressAnim.delete(target);
}

let _motionFeedbackBound = false;
export function initMotionFeedback(root = document) {
  if (_motionFeedbackBound || !root || !root.addEventListener) return;
  _motionFeedbackBound = true;
  let active = null;

  const down = (e) => {
    if (e.button !== undefined && e.button !== 0) return;
    const host = _pressHost(e.target);
    if (!host || reducedMotion()) return;
    const symbol = _pressVisual(host);
    const target = symbol || host;
    if (!target || !target.animate) return;
    if (active) _cancelPress(active.target);
    _cancelPress(target);
    const pressed = { translate: "0px 0px", scale: "1" };
    const downFrame = symbol
      ? { translate: "0px 1px", scale: ".9" }
      : { translate: "0px 0px", scale: ".975" };
    const a = anim(target, [pressed, downFrame],
      { duration: 80, easing: "ease-out", fill: "forwards" });
    if (a) a.id = "m-press-down";
    _pressAnim.set(target, a);
    active = { target, symbol };
  };

  const up = (cancelled) => {
    if (!active) return;
    const { target, symbol } = active;
    active = null;
    _cancelPress(target);
    if (reducedMotion()) return;
    const frames = symbol ? [
      { translate: "0px 1px", scale: ".9" },
      { translate: "0px -.5px", scale: "1.08", offset: 0.46 },
      { translate: "0px 0px", scale: "1" },
    ] : [
      { translate: "0px 0px", scale: ".975" },
      { translate: "0px 0px", scale: "1.018", offset: 0.46 },
      { translate: "0px 0px", scale: "1" },
    ];
    const a = anim(target, frames, {
      duration: cancelled ? 120 : 240,
      easing: MOTION.ease.springSettle,
      fill: "none",
    });
    if (a) a.id = "m-press-release";
  };

  root.addEventListener("pointerdown", down, true);
  root.addEventListener("pointerup", () => up(false), true);
  root.addEventListener("pointercancel", () => up(true), true);
  const view = (root.ownerDocument && root.ownerDocument.defaultView) || root.defaultView || window;
  view.addEventListener("blur", () => up(true));
}

/* 列表/卡片错峰进场：由 renderPage 统一调用 → 全站同一节奏 */
export function staggerIn(root, sel = '.task, .train, .p', { step = 16, dur = 180, y = 2 } = {}) {
  if (!root || reducedMotion()) return;
  [...root.querySelectorAll(sel)].slice(0, 12).forEach((el, i) => {
    anim(el, [{ opacity: 0, transform: 'translateY(' + y + 'px)' }, { opacity: 1, transform: 'none' }],
      { duration: dur, easing: MOTION.ease.out, delay: i * step });
  });
}

/* 按钮 loading 状态：切 class + disabled（样式 .btn.is-loading 的 spinner） */
export function setLoading(btn, on) {
  if (!btn) return;
  btn.classList.toggle('is-loading', !!on);
  if (on) btn.setAttribute('aria-busy', 'true'); else btn.removeAttribute('aria-busy');
  btn.disabled = !!on;
}

/* 输入验证反馈：红边 + 轻摇（300ms 后自动复位） */
export function markInvalid(el) {
  if (!el) return;
  el.classList.add('m-invalid');
  el.classList.remove('m-shake');
  void el.offsetWidth;
  el.classList.add('m-shake');
  setTimeout(() => el.classList.remove('m-shake'), 320);
}
export function clearInvalid(el) { if (el) el.classList.remove('m-invalid'); }

/* 全局 Tooltip：延迟 500ms 出现，淡入；只用一个宿主，事件委托 */
let _tip = null, _tipTimer = 0;
export function initTooltips() {
  if (_tip || typeof document === 'undefined') return;
  _tip = document.createElement('div'); _tip.className = 'm-tip'; _tip.setAttribute('role', 'tooltip');
  document.body.appendChild(_tip);
  const hide = () => { clearTimeout(_tipTimer); _tip.classList.remove('on'); };
  const show = (el) => {
    const text = el.dataset.tip || el.getAttribute('title');
    if (!text) return;
    if (el.hasAttribute('title')) { el.dataset.tip = text; el.removeAttribute('title'); }
    _tip.textContent = text;
    const r = el.getBoundingClientRect();
    const tw = _tip.offsetWidth;
    const th = _tip.offsetHeight;
    const margin = 8;
    const gap = 6;
    const below = r.bottom + gap;
    const above = r.top - th - gap;
    const top = below + th > window.innerHeight - margin ? above : below;
    _tip.style.left = Math.max(margin, Math.min(window.innerWidth - tw - margin, r.left)) + 'px';
    _tip.style.top = Math.max(margin, Math.min(window.innerHeight - th - margin, top)) + 'px';
    _tip.classList.add('on');
  };
  document.addEventListener('mouseover', (e) => {
    const el = e.target.closest && e.target.closest('[title],[data-tip]');
    if (!el) return; clearTimeout(_tipTimer); _tipTimer = setTimeout(() => show(el), 500);
  });
  document.addEventListener('mouseout', hide);
  document.addEventListener('focusin', (e) => {
    const el = e.target.closest && e.target.closest('[title],[data-tip]');
    if (el) show(el); else hide();
  });
  document.addEventListener('focusout', hide);
  document.addEventListener('scroll', hide, true);
}

