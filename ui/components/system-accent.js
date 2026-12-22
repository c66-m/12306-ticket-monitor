/* The product keeps one stable blue accent across Windows colour schemes and
   system accent changes. The public API remains for renderer compatibility,
   but operating-system accent samples are deliberately ignored so primary
   actions and selected navigation never turn green, teal, orange, or purple. */

const FALLBACK_LIGHT = "#007aff";

function clamp(value, min = 0, max = 255) {
  return Math.max(min, Math.min(max, value));
}

function parseHex(value) {
  let raw = String(value || "").trim();
  if (raw.startsWith("#")) raw = raw.slice(1);
  if (/^[0-9a-f]{8}$/i.test(raw)) raw = raw.slice(0, 6);
  if (!/^[0-9a-f]{6}$/i.test(raw)) return null;
  return [0, 2, 4].map((i) => parseInt(raw.slice(i, i + 2), 16));
}

function toHex(color) {
  return "#" + color.map((v) => Math.round(clamp(v)).toString(16).padStart(2, "0")).join("");
}

function mix(from, to, amount) {
  return from.map((v, i) => v + (to[i] - v) * amount);
}

function composite(fg, bg, alpha) {
  return fg.map((v, i) => v * alpha + bg[i] * (1 - alpha));
}

function luminance(color) {
  const c = color.map((v) => clamp(v) / 255)
    .map((v) => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}

function contrast(a, b) {
  const x = luminance(a);
  const y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

function raiseContrast(color, background, target, toward) {
  if (contrast(color, background) >= target) return color;
  let best = color;
  for (let step = 1; step <= 48; step++) {
    best = mix(color, toward, step / 48);
    if (contrast(best, background) >= target) return best;
  }
  return toward;
}

export function deriveAccentPalette(_accent, _dark) {
  const base = parseHex(FALLBACK_LIGHT);
  const cell = [255, 255, 255];
  const softAlpha = 0.14;
  const selectedBackground = composite(base, cell, softAlpha);
  const textToward = luminance(selectedBackground) > 0.42 ? [0, 0, 0] : [255, 255, 255];
  const accentText = raiseContrast(base, selectedBackground, 5.6, textToward);

  const white = [255, 255, 255];
  const black = [0, 0, 0];
  const whiteRatio = contrast(white, base);
  const blackRatio = contrast(black, base);
  // Blue and purple are the familiar prominent-button accents on Apple
  // platforms. Prefer white there and darken the fill to meet 4.5:1 instead
  // of switching to black text, which would turn a blue action into an olive
  // looking control once darkened.
  const onAccent = (whiteRatio >= blackRatio || (luminance(base) < 0.36 && whiteRatio >= 2.8)) ? white : black;
  const fillToward = onAccent === white ? black : white;
  const accentFill = raiseContrast(base, onAccent, 4.5, fillToward);

  return {
    accent: toHex(base),
    accentFill: toHex(accentFill),
    accentText: toHex(accentText),
    accentSoft: toHex(selectedBackground),
    focusRing: toHex(accentText),
    onAccent: toHex(onAccent),
    contrastText: contrast(accentText, selectedBackground),
    contrastFill: contrast(onAccent, accentFill),
    source: "fixed",
  };
}

export function applySystemAccent(root) {
  const palette = deriveAccentPalette();
  if (!root || !root.style) return palette;
  root.style.setProperty("--accent", palette.accent);
  root.style.setProperty("--accent-fill", palette.accentFill);
  root.style.setProperty("--accent-text", palette.accentText);
  root.style.setProperty("--accent-soft", palette.accentSoft);
  root.style.setProperty("--focus-ring", palette.focusRing);
  root.style.setProperty("--on-accent", palette.onAccent);
  root.dataset.accentSource = palette.source;
  return palette;
}
