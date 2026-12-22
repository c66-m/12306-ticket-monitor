"use strict";

const fs = require("fs");
const path = require("path");

const PREF_FILE = "storage.json";
const CONFIG_FILES = ["config.json", "launcher_config.json"];

function samePath(a, b) {
  const left = path.resolve(a);
  const right = path.resolve(b);
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function isInside(child, parent) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function defaultRoot({ packaged, userData, appDir }) {
  return packaged ? path.join(userData, "backend") : path.resolve(appDir);
}

function rootDirs(root) {
  return {
    root: path.resolve(root),
    data: path.join(path.resolve(root), "data"),
    config: path.resolve(root),
    logs: path.join(path.resolve(root), "logs"),
  };
}

function devDirs(appDir) {
  const root = path.resolve(appDir);
  return { root, data: path.join(root, "data"), config: root, logs: path.join(root, "logs") };
}

function readPreference(userData) {
  try {
    const value = JSON.parse(fs.readFileSync(path.join(userData, PREF_FILE), "utf8"));
    const root = typeof value.root === "string" ? value.root.trim() : "";
    if (!root || !path.isAbsolute(root) || path.parse(root).root === path.resolve(root)) return "";
    return path.resolve(root);
  } catch {
    return "";
  }
}

function writePreference(userData, root) {
  fs.mkdirSync(userData, { recursive: true });
  const target = path.join(userData, PREF_FILE);
  const temp = target + ".tmp-" + process.pid;
  fs.writeFileSync(temp, JSON.stringify({ version: 1, root }, null, 2), "utf8");
  fs.renameSync(temp, target);
}

function resolveStorage(options) {
  const saved = readPreference(options.userData);
  const fallbackRoot = defaultRoot(options);
  if (saved) {
    return Object.assign(rootDirs(saved), {
      custom: true,
      packaged: !!options.packaged,
      defaultRoot: fallbackRoot,
      preferenceFile: path.join(options.userData, PREF_FILE),
    });
  }
  const dirs = options.packaged ? rootDirs(fallbackRoot) : devDirs(options.appDir);
  return Object.assign(dirs, {
    custom: false,
    packaged: !!options.packaged,
    defaultRoot: fallbackRoot,
    preferenceFile: path.join(options.userData, PREF_FILE),
  });
}

function publicInfo(dirs) {
  return {
    root: dirs.root,
    data: dirs.data,
    config: dirs.config,
    logs: dirs.logs,
    custom: dirs.custom,
    defaultRoot: dirs.defaultRoot,
    packaged: dirs.packaged,
    canChange: true,
  };
}

function validateTarget(target, current) {
  const resolved = path.resolve(target);
  if (!path.isAbsolute(target) || path.parse(resolved).root === resolved) {
    throw new Error("不能把应用数据直接保存到磁盘根目录");
  }
  if (samePath(resolved, current.root)) {
    throw new Error("这里已经是当前储存位置");
  }
  for (const source of [current.root, current.data, current.config, current.logs]) {
    if (source && (isInside(resolved, source) || isInside(source, resolved))) {
      throw new Error("请选择当前储存目录之外的一个空文件夹");
    }
  }
  fs.mkdirSync(resolved, { recursive: true });
  if (fs.readdirSync(resolved).length) {
    throw new Error("目标文件夹必须为空，避免覆盖其中已有的文件");
  }
  const probe = path.join(resolved, ".12306-write-test-" + process.pid);
  try {
    fs.writeFileSync(probe, "ok", "utf8");
  } finally {
    try { fs.unlinkSync(probe); } catch { /* already removed */ }
  }
  return resolved;
}

function copyKnownData(source, target) {
  for (const name of CONFIG_FILES) {
    const from = path.join(source.config, name);
    if (fs.existsSync(from)) fs.copyFileSync(from, path.join(target, name));
  }
  for (const [from, name] of [[source.data, "data"], [source.logs, "logs"]]) {
    if (!from || !fs.existsSync(from) || samePath(from, source.config)) continue;
    fs.cpSync(from, path.join(target, name), {
      recursive: true,
      errorOnExist: true,
      force: false,
      preserveTimestamps: true,
    });
  }
}

function rollbackTarget(target) {
  const names = [...CONFIG_FILES, "data", "logs"];
  for (const name of names) {
    const candidate = path.join(target, name);
    if (!isInside(candidate, target)) continue;
    try { fs.rmSync(candidate, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

function migrateStorage(current, target) {
  const resolved = validateTarget(target, current);
  try {
    copyKnownData(current, resolved);
    fs.mkdirSync(path.join(resolved, "data"), { recursive: true });
    fs.mkdirSync(path.join(resolved, "logs"), { recursive: true });
  } catch (error) {
    rollbackTarget(resolved);
    throw error;
  }
  return rootDirs(resolved);
}

module.exports = {
  discardMigration: rollbackTarget,
  defaultRoot,
  migrateStorage,
  publicInfo,
  readPreference,
  resolveStorage,
  rootDirs,
  samePath,
  validateTarget,
  writePreference,
};
