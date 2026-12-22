/* Semantic, translucent-material, selected-state and fixed-accent contrast
   checks. Values come from the production CSS and the production palette
   derivation; no mock palette is maintained in this test. */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { deriveAccentPalette } from "../components/system-accent.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const css = fs.readFileSync(path.join(here, "../style.css"), "utf8");

function block(selector) {
  const start = css.indexOf(selector + " {");
  assert.ok(start >= 0, "missing CSS block: " + selector);
  const body = css.slice(start + selector.length + 2, css.indexOf("}", start));
  return Object.fromEntries([...body.matchAll(/--([\w-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));
}

function rgb(value) {
  const h = /^#([0-9a-f]{6})$/i.exec(value);
  if (h) return [0, 2, 4].map((i) => parseInt(h[1].slice(i, i + 2), 16));
  const a = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/i.exec(value);
  assert.ok(a, "unsupported test color: " + value);
  return [Number(a[1]), Number(a[2]), Number(a[3]), a[4] == null ? 1 : Number(a[4])];
}

function over(fg, bg) {
  const c = rgb(fg);
  const alpha = c[3] ?? 1;
  return c.slice(0, 3).map((v, i) => v * alpha + bg[i] * (1 - alpha));
}

function glassOver(theme, backdrop) {
  const c = theme["glass-rgb"].split(",").map((v) => Number(v.trim()));
  const alpha = Number(theme["glass-a"]);
  return c.map((v, i) => v * alpha + backdrop[i] * (1 - alpha));
}

function panelOver(theme, backdrop) {
  const c = theme["glass-rgb"].split(",").map((v) => Number(v.trim()));
  const alpha = Number(theme["panel-alpha"]);
  return c.map((v, i) => v * alpha + backdrop[i] * (1 - alpha));
}

function luminance(color) {
  const c = color.map((v) => v / 255).map((v) => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}

function ratio(a, b) {
  const x = luminance(a), y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

const light = block(":root");
const dark = block('html[data-theme="dark"]');
const lightBg = rgb(light.bg);
// Both Windows colour schemes use the neutral white material. Opaque
// fallback/reduced-transparency surfaces therefore use --bg in both blocks.
const darkBg = rgb(dark.bg);
const black = [0, 0, 0];
const white = [255, 255, 255];

const cases = [
  ["light label", rgb(light.label), lightBg],
  ["light secondary", rgb(light["label-2"]), lightBg],
  ["light glass secondary / dark backdrop", rgb(light["label-2-glass"]), glassOver(light, black)],
  ["light glass secondary / bright backdrop", rgb(light["label-2-glass"]), glassOver(light, white)],
  ["light main-panel secondary / dark backdrop", rgb(light["label-2-glass"]), panelOver(light, black)],
  ["light main-panel secondary / bright backdrop", rgb(light["label-2-glass"]), panelOver(light, white)],
  ["light accent text", rgb(light["accent-text"]), rgb(light["accent-soft"])],
  ["light accent fill", rgb(light["on-accent"]), rgb(light["accent-fill"])],
  ["light green text", rgb(light["green-text"]), lightBg],
  ["light orange text", rgb(light["orange-text"]), lightBg],
  ["light red text", rgb(light["red-text"]), lightBg],
  ["light gray text", rgb(light["gray-text"]), lightBg],
  ["dark label", rgb(dark.label), darkBg],
  ["dark secondary", rgb(dark["label-2"]), darkBg],
  ["dark glass secondary / dark backdrop", rgb(dark["label-2-glass"]), glassOver(dark, black)],
  ["dark glass secondary / bright backdrop", rgb(dark["label-2-glass"]), glassOver(dark, white)],
  ["dark main-panel secondary / dark backdrop", rgb(dark["label-2-glass"]), panelOver(dark, black)],
  ["dark main-panel secondary / bright backdrop", rgb(dark["label-2-glass"]), panelOver(dark, white)],
  ["dark accent text", rgb(dark["accent-text"]), rgb(dark["accent-soft"])],
  ["dark accent fill", rgb(dark["on-accent"]), rgb(dark["accent-fill"])],
  ["dark green text", rgb(dark["green-text"]), darkBg],
  ["dark orange text", rgb(dark["orange-text"]), darkBg],
  ["dark red text", rgb(dark["red-text"]), darkBg],
  ["dark gray text", rgb(dark["gray-text"]), darkBg],
];

let min = Infinity;
for (const [name, fg, bg] of cases) {
  const value = ratio(fg, bg);
  min = Math.min(min, value);
  assert.ok(value >= 4.5, name + " contrast " + value.toFixed(2) + " is below 4.50");
}

// Glass text tokens must be fully opaque; alpha was previously stacked on
// top of alpha throughout the dark glass UI and hid real contrast failures.
for (const [name, color] of [
  ["light glass secondary", light["label-2-glass"]],
  ["dark glass secondary", dark["label-2-glass"]],
]) {
  assert.equal(rgb(color)[3], undefined, name + " must be an opaque token");
}

// The primary action palette must stay blue even when Windows reports warm,
// green, purple or near-black accent samples.
const fixedAccent = deriveAccentPalette();
let accentCount = 0;
for (const darkMode of [false, true]) {
  for (const accent of ["#007aff", "#ff9500", "#34c759", "#af52de", "#011b20", "#ffffff"]) {
    const p = deriveAccentPalette(accent, darkMode);
    const text = ratio(rgb(p.accentText), rgb(p.accentSoft));
    const fill = ratio(rgb(p.onAccent), rgb(p.accentFill));
    min = Math.min(min, text, fill);
    accentCount += 2;
    assert.ok(text >= 5.5, `${accent} ${darkMode ? "dark" : "light"} accent text ${text.toFixed(2)} < 5.50`);
    assert.ok(fill >= 4.5, `${accent} ${darkMode ? "dark" : "light"} accent fill ${fill.toFixed(2)} < 4.50`);
    assert.equal(p.source, "fixed");
    assert.deepEqual(p, fixedAccent, "system accent must not alter the production blue palette");
  }
}

console.log(
  "contrast-check OK: " + (cases.length + accentCount) +
  " pairs (including alpha glass, frosted panel and accent palettes), minimum " + min.toFixed(2) + ":1"
);
