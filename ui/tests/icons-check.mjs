/* icons-check.mjs —— layered icon set and static HTML hydration. */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { icon, hydrateIcons } from "../components/icons.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const names = [
  "ticket", "train", "radar", "search", "plus", "calendar", "swap", "play",
  "pause", "stop", "edit", "trash", "document", "bookmark", "refresh", "check",
  "close", "alert", "lock", "user", "users", "eye", "receipt", "pin", "mini",
  "minimize", "maximize", "back", "chevronDown", "chevronRight", "settings",
  "history", "list", "shield", "link", "ellipsis", "returnKey",
];

for (const name of names) {
  const svg = icon(name);
  assert.ok(svg.startsWith('<svg class="ui-icon'), name + " must return an SVG");
  assert.ok(svg.includes('viewBox="0 0 24 24"'), name + " must use the 24px grid");
  assert.ok(/<(path|circle|rect)/.test(svg), name + " must contain geometry");
  assert.ok(!/NaN|undefined/.test(svg), name + " must not contain invalid coordinates");
}

const layered = icon("ticket");
assert.ok(layered.includes("i-bg") && layered.includes("i-detail") && layered.includes("i-solid"));
for (const name of ["pin", "mini", "minimize", "maximize", "close", "back"]) {
  const svg = icon(name);
  assert.ok(!/i-bg|i-soft|i-halo/.test(svg), name + " must render as a plain toolbar glyph without a backdrop");
}
assert.ok(icon("minimize").includes('d="M6.5 12h11"'), "minimize must read as one crisp bar");
assert.ok(icon("close").includes('d="M7 7 17 17M17 7 7 17"'), "close must be a clean two-stroke symbol");

const target = { dataset: { icon: "radar" }, attrs: {}, setAttribute(k, v) { this.attrs[k] = v; }, innerHTML: "" };
hydrateIcons({ querySelectorAll: () => [target] });
assert.ok(target.innerHTML.includes("i-soft") && target.innerHTML.includes("i-solid"));
assert.equal(target.attrs["aria-hidden"], "true");

const root = path.join(here, "..");
const index = fs.readFileSync(path.join(root, "index.html"), "utf8");
const mini = fs.readFileSync(path.join(root, "mini.html"), "utf8");
assert.ok(index.includes('data-icon="user"') && index.includes('data-icon="settings"') && mini.includes('data-icon="ticket"'));

console.log("icons-check OK: " + names.length + " symbols");
