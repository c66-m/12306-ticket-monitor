/* motion-check.mjs —— 动画系统自检（node ui/tests/motion-check.mjs）
   覆盖：Spring 收敛/中断连续、token 齐全、内核导出、CSS 降级与 token 存在 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { Spring, MOTION, flipList, roll, anim, staggerIn, setLoading, initTooltips, bounceSymbol, initMotionFeedback } from '../components/motion.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const css = fs.readFileSync(path.join(here, '../style.css'), 'utf8');

// 1) token 齐全 / 时长上限 700ms
assert.ok(MOTION.dur.instant === 220 && MOTION.dur.max === 700);
for (const k of ['springTight', 'springSoft', 'springSettle']) assert.ok(MOTION.ease[k].startsWith('cubic-bezier'));
for (const v of ['--m-dur-instant', '--m-ease-spring-soft', '--m-stagger', '--m-d-lift'])
  assert.ok(css.includes(v), 'missing token ' + v);
assert.ok(css.includes('prefers-reduced-motion'), 'missing reduced-motion rule');
assert.ok(!/transition:\s*all\b/.test(css), 'transition: all must not exist');

// 2) Spring 收敛
let s = new Spring(0, .35, .82); s.to(100);
for (let i = 0; i < 240; i++) s.step(1 / 60);
assert.ok(Math.abs(s.v - 100) < 0.01 && s.rest, 'spring must settle at target, got ' + s.v);

// 3) 中断连续：中途改目标不跳变
s = new Spring(0, .35, .82); s.to(100); s.step(1 / 60); s.step(1 / 60);
const before = s.v; s.to(200); s.step(1 / 60);
assert.ok(s.v > before - 1, 'interrupt jump backwards');
assert.ok(s.v < 150, 'must not jump directly to new target: ' + s.v);

// 4) 内核导出
for (const f of [flipList, roll, anim, staggerIn, setLoading, initTooltips, bounceSymbol, initMotionFeedback])
  assert.equal(typeof f, 'function');

// 5) motion.js 有全局暴露（源文本）
const src = fs.readFileSync(path.join(here, '../components/motion.js'), 'utf8');
assert.ok(src.includes('export class Spring') && src.includes('export function flipList') && src.includes('export function roll'));
assert.ok(css.includes('@keyframes result-symbol-in'));
assert.ok(!css.includes('status-breathe'), 'status dots must not breathe forever');
assert.ok(!/\.(?:monitor-toggle|mini-engine)[^{}]*\{[^{}]*animation:[^{}]*infinite/.test(css), 'resting status controls must be static');
assert.ok(src.includes('m-press-down') && src.includes('m-symbol-bounce'));
{
  globalThis.matchMedia = () => ({ matches: false });
  let captured = null;
  const fakeEl = {
    getAnimations: () => [],
    animate: (frames, options) => {
      captured = { frames, options };
      return {};
    },
  };
  bounceSymbol(fakeEl, { lift: 2, scale: 1.12, duration: 500 });
  assert.ok(captured, 'bounceSymbol must schedule a WAAPI animation');
  assert.equal(captured.options.duration, 500);
  assert.equal(captured.frames[0].offset, 0);
  assert.equal(captured.frames[1].offset, 0.2);
  assert.equal(captured.frames[2].offset, 1);
  assert.equal(captured.frames[1].scale, '1.12');
  assert.equal(captured.frames[2].scale, '1');
  assert.ok(captured.frames.every((f) => !('transform' in f)),
            'symbol bounce must compose with functional transforms');
}
assert.ok(src.includes('getBoundingClientRect') && src.includes('translate(') && src.includes('scale(') && src.includes('transformOrigin'), 'FLIP must preserve position and dimensions');
assert.ok(src.includes('const symbol = _pressVisual(host)') && src.includes('scale: ".975"') && src.includes('scale: ".9"'), 'press feedback must distinguish icons from control surfaces');
assert.ok(src.includes('translate:') && src.includes('scale:') && !/m-press-(?:down|release)[\s\S]{0,350}transform:/.test(src), 'press feedback must compose with functional CSS transforms');
const pressBody = src.slice(src.indexOf('const pressed'), src.indexOf('root.addEventListener("pointerdown"'));
assert.ok(!pressBody.includes('filter:'), 'press feedback must stay on compositor-only transform properties');
assert.ok(src.includes('view.addEventListener("blur"') && !src.includes('root.addEventListener("blur"'), 'element focus changes must not cancel press feedback as a window blur');
assert.ok(!/export const LIVE|export const now|function engine\(|setProgress|rollStatbar/.test(src), 'unused motion kernels must not remain');
assert.ok(css.includes('.page.page-in') && css.includes('@keyframes page-draw-in'), 'page entrance animation must be styled');
assert.ok(!/\.task-dot\.st-monitoring[\s\S]{0,80}status-breathe/.test(css), 'task rows must not pulse continuously');
assert.ok(/\.nav-item \.ic \.ui-icon[\s\S]*?transition:\s*scale 420ms/.test(css),
          'sidebar icons must animate their persistent scale state');
assert.ok(/\.nav-item\.active \.ic \.ui-icon\s*\{\s*scale:\s*1\.16;\s*\}/.test(css),
          'the selected sidebar icon must remain enlarged');
assert.ok(/\.nav-item\.active \.ic\s*\{[^}]*background:\s*transparent;[^}]*box-shadow:\s*none;/.test(css),
          'the selected icon must not have a circular background');
assert.ok(!/\.nav-item:active\s*\{[^}]*transform/.test(css),
          'sidebar clicks must use the persistent selected scale, not a whole-row bounce');

console.log('motion-check OK: ' + [1,2,3,4,5].length + ' groups');
