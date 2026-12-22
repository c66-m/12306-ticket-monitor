"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const storage = require("../storage");

const temp = fs.mkdtempSync(path.join(os.tmpdir(), "t12306-storage-"));
try {
  const userData = path.join(temp, "user-data");
  const current = storage.resolveStorage({ packaged: true, userData, appDir: path.join(temp, "app") });
  assert.strictEqual(current.custom, false);
  assert.strictEqual(current.root, path.join(userData, "backend"));

  fs.mkdirSync(current.config, { recursive: true });
  fs.mkdirSync(path.join(current.data, ".browser_profile"), { recursive: true });
  fs.mkdirSync(current.logs, { recursive: true });
  fs.writeFileSync(path.join(current.config, "config.json"), '{"ticket":{"poll_seconds":1}}');
  fs.writeFileSync(path.join(current.data, "passengers.json"), "encrypted-passengers");
  fs.writeFileSync(path.join(current.data, ".browser_profile", "Cookies"), "login-state");
  fs.writeFileSync(path.join(current.logs, "app.log"), "log");

  const target = path.join(temp, "chosen-empty-folder");
  fs.mkdirSync(target);
  storage.migrateStorage(current, target);
  assert.strictEqual(fs.readFileSync(path.join(target, "config.json"), "utf8"), '{"ticket":{"poll_seconds":1}}');
  assert.strictEqual(fs.readFileSync(path.join(target, "data", "passengers.json"), "utf8"), "encrypted-passengers");
  assert.strictEqual(fs.readFileSync(path.join(target, "data", ".browser_profile", "Cookies"), "utf8"), "login-state");
  assert.strictEqual(fs.readFileSync(path.join(target, "logs", "app.log"), "utf8"), "log");

  storage.writePreference(userData, target);
  storage.writePreference(userData, target); // Windows 上再次保存也必须原子替换旧偏好
  const next = storage.resolveStorage({ packaged: true, userData, appDir: path.join(temp, "app") });
  assert.strictEqual(next.custom, true);
  assert.strictEqual(next.root, target);
  assert.strictEqual(next.data, path.join(target, "data"));
  assert.strictEqual(next.logs, path.join(target, "logs"));

  fs.writeFileSync(path.join(target, "existing.txt"), "do not overwrite");
  const another = path.join(temp, "another-target");
  fs.mkdirSync(another);
  assert.throws(() => storage.validateTarget(target, next), /当前储存位置/);
  assert.throws(() => storage.validateTarget(path.join(target, "nested-empty"), next), /之外的一个空文件夹/);
  fs.writeFileSync(path.join(another, "existing.txt"), "keep");
  assert.throws(() => storage.validateTarget(another, next), /目标文件夹必须为空/);

  console.log("storage.test OK: default, migration, profile preservation, preference, target guards");
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
