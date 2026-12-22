// Keep only the locales used by this Chinese desktop app. Electron ships every
// Chromium locale by default (~40 MB), most of which can never be selected.
const fs = require("fs");
const path = require("path");

const KEEP = new Set(["en-GB.pak", "en-US.pak", "zh-CN.pak", "zh-TW.pak"]);
const locales = path.join(__dirname, "..", "node_modules", "electron", "dist", "locales");

if (fs.existsSync(locales)) {
  let removed = 0;
  for (const name of fs.readdirSync(locales)) {
    if (!name.endsWith(".pak") || KEEP.has(name)) continue;
    const file = path.join(locales, name);
    const stat = fs.lstatSync(file);
    if (!stat.isFile()) continue;
    fs.unlinkSync(file);
    removed += 1;
  }
  if (removed) console.log(`[electron] 已裁剪 ${removed} 个未使用的语言包`);
}
