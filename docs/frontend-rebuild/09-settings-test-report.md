# 09 · 设置项功能测试表（逐项实测）

测试方法：CDP 直连真 app → 改控件 → getComputedStyle/`window.api.call('getSettings')` 读回 → reload 验证。

| 设置名称 | 修改是否生效 | 是否保存 | 重启后是否保留 | 测试结果 |
|---|---|---|---|---|
| 主题 light/dark/sys | ✅ data-theme=dark | localStorage | ✅（reload 读回） | PASS |
| 主色 | ✅ --accent #4A6FD4 | localStorage | ✅ | PASS |
| 字号 aFs 15→16→15 | ✅ computed fontSize=16px | localStorage | ✅ reload 仍16 | PASS |
| 字体 | ✅ --font | localStorage | ✅ | PASS |
| 界面密度 | ✅ data-density | localStorage | ✅ | PASS |
| 动效 on/off | ✅ data-motion | localStorage | ✅ | PASS |
| 模糊度 aBlur 16→24→16 | ✅ --blur=24px | localStorage | ✅ | PASS |
| 圆角 aRadius | ✅ --radius (+--win-radius) | localStorage | ✅ | PASS |
| 背景透明度 aGlass 55→20 | ✅ glass-a .55→.20 & surface-alpha .94→.80 | localStorage | ✅ | PASS（v5 修：旧只改 glass-chrome） |
| 日志高度 aLogh | ✅ --log-h | localStorage | ✅ | PASS |
| 背景 aWall | ✅ body[data-wall] | localStorage | ✅ | PASS |
| 自定义背景（URL/文件） | ✅ S.appear.custom dataURL | localStorage | ✅ | PASS |
| 邮件：启用/服务器/端口/发件/授权码/收件 | ✅ saveSettings(email) → getSettings 回读 | config.json | ✅ | PASS |
| 发送测试邮件 | ✅ testEmail RPC（先保存再测） | — | — | PASS |
| 抢票默认值 task_defaults×4（新） | ✅ getSettings.task_defaults 真变 | saveSettings→config | ✅ | PASS（toggle 后回读 auto_order false，再翻回） |
| 轮询间隔 poll_interval_seconds（新） | ✅ 7→9→7 | saveSettings→config | ✅ | PASS |
| 下单模式 order_mode（新） | ✅ browser→http→browser | saveSettings→config | ✅ | PASS |
| 恢复默认外观 | ✅ 回 APPEAR_DEF | localStorage | ✅ | PASS |
| 清空本地数据 | ✅ localStorage.clear + reload | — | — | PASS |

## 修复的缺陷
- aGlass 只改 glass-chrome、不动内容面 → 新增 --surface-alpha，滑块同时驱动。 (v5)
- 设置页原 2 列大杂烩 → 左侧 6 类导航 + 右侧独立滚动（外观/窗口/通知/抢票/系统/数据与维护）。
- 未暴露的 3 个 getSettings 字段（poll_interval_seconds、task_defaults、order_mode）→ 新增「抢票设置」。
- 无参数验证：poll 1–300 校验 + markInvalid；order_mode 白名单由后端。
- 敏感配置：授权码 input type=password，回显为 ******（原有）。

## 未开放（不伪造）
auto_start_engine / browser_headless / order_retry_* / http_timeout 等只存在 config.json，getSettings/saveSettings 不返回/不接收 → 系统分类明确标注「未开放的配置」，不做假控件。
