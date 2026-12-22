/* Shared glass-material tokens for the main window and the compact companion.
   Colours stay neutral white; transparency follows the user-facing 0-100 scale
   where 100 means no white fill and 0 means a fully opaque material. */

export const FIXED_UI_RADIUS = 22;
export const FIXED_GLASS_SHEEN = 50;

export const MATERIAL_DEF = {
  transparency: 32,
  blur: 30,
  radius: FIXED_UI_RADIUS,
  sheen: FIXED_GLASS_SHEEN,
};

function clamp(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

export function normalizeMaterial(raw = {}) {
  let transparency = raw.transparency;
  if (transparency == null) {
    // Older versions stored white-layer opacity in `glass`. Preserve the
    // rendered matte while moving the user-facing control to transparency.
    let legacyOpacity = raw.glass ?? 68;
    if (Number.isFinite(Number(legacyOpacity)) && Number(legacyOpacity) > 0 && Number(legacyOpacity) <= 1) {
      legacyOpacity = Number(legacyOpacity) * 100;
    }
    transparency = 100 - Number(legacyOpacity);
  }
  return {
    transparency: clamp(transparency, 0, 100, MATERIAL_DEF.transparency),
    blur: clamp(raw.blur ?? raw.aBlur, 0, 40, MATERIAL_DEF.blur),
    // Geometry and highlight are product constants. Stored values from older
    // builds are deliberately ignored so old experiments cannot change them.
    radius: FIXED_UI_RADIUS,
    sheen: FIXED_GLASS_SHEEN,
  };
}

export function applyMaterialTokens(root, raw = {}) {
  const material = normalizeMaterial(raw);
  const opacity = 1 - material.transparency / 100;
  const inset = Math.min(0.42, opacity * 0.56);
  const sheen = (material.sheen / 100) * opacity;

  root.style.setProperty("--glass-a", opacity.toFixed(2));
  root.style.setProperty("--panel-alpha", opacity.toFixed(2));
  root.style.setProperty("--surface-alpha", opacity.toFixed(2));
  root.style.setProperty("--float-alpha", opacity.toFixed(2));
  root.style.setProperty("--inset-alpha", inset.toFixed(2));
  root.style.setProperty("--blur", material.blur + "px");
  root.style.setProperty("--ui-radius", material.radius + "px");
  root.style.setProperty("--win-radius", material.radius + "px");
  root.style.setProperty("--radius-card", material.radius + "px");
  root.style.setProperty("--radius-panel", Math.max(10, material.radius - 2) + "px");
  root.style.setProperty("--sheen-glass", (sheen * 0.48).toFixed(3));
  root.style.setProperty("--sheen-main-strong", (sheen * 0.48).toFixed(3));
  root.style.setProperty("--sheen-main-soft", (sheen * 0.28).toFixed(3));
  root.style.setProperty("--sheen-card", (sheen * 0.40).toFixed(3));
  root.style.setProperty("--sheen-dark-strong", (sheen * 0.40).toFixed(3));
  root.style.setProperty("--sheen-dark-soft", (sheen * 0.24).toFixed(3));
  return material;
}
