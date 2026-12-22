# 07 · v4 精细化重构 · 当前版本审计

## 1. 当前结构
- Electron 33 无边框主窗 1180×720；`html` → `body` → `.app`（flex column）→ `.topbar` + `.shell`（`.sidebar` + `.main` → `.content` + `.logbar`）。
- style.css 670 行 + v4 motion tokens；tokens 在 :root（--ink/-surface/--stroke/--accent/--radius/--spacing 字阶）。
- settings.js 267 行：4 个 group：外观 / 窗口 / 邮件通知 / 维护，2 列 grid（settings-grid）。

## 2. 当前 Color Token 审计（问题）
| Token | 现値 | 问题 |
|---|---|---|
| --accent | #2E6BFF | 4.5:1 边界、饱和偏高 # 强刺激 |
| --surface | rgba(255,255,255,.94) | 过白、刺眼，与玻璃层脱节 |
| --surface-2 | rgba(255,255,255,.70) | 同上 |
| .statbar | #171A22 实底 | 突兀纯黑大块（用户点名） |
| .task .train-no | #171A22 | 同上小面积（可保留但要柔化） |
| --ok #15803D / --warn #B45309 / --err #DC2626 | 高饱和 | 色块硬 |
| --glass-rgb 255,255,255 | 冷白 | 缺暖度 |
| --shadow 0 10px 30px .10 | 重 | 与 inset 高光叠加双层感 |

## 3. 设置项审计（逐项）
| 设置 | 控件 | 绑定路径 | 修改生效 | 持久 | 问题 |
|---|---|---|---|---|---|
| 主题 | seg aTheme | S.appear.theme→applyAppearance→data-theme | ✅ | localStorage | — |
| 界面密度 | aDensity | data-density→--gap | ✅（仅 gap） | ✅ | scope 小 |
| 动效 | aMotion | data-motion→CSS/reducedMotion | ✅ | ✅ | — |
| 字体 | aFont | --font | ✅ | ✅ | — |
| 字号 | aFs | --fs | ✅ | ✅ | — |
| 主色 | aAccent | --accent / grad | ✅ | ✅ | 过饱和 |
| 模糊度 | aBlur | --blur | ✅ 仅 .glass-chrome | ✅ | 内容面无模糊（v2 设定） |
| 圆角 | aRadius | --radius | ✅ | ✅ | 全局同一个值，无层级 |
| 玻璃透明度 | aGlass | --glass-a | ⚠️ 仅 glass-chrome（v2 的 --surface 不受它控制） | ✅ | 用户觉「没效果」 |
| 日志高度 | aLogh | --log-h | ✅ | ✅ | — |
| 背景 | aWall | body[data-wall] | ✅ | ✅ | — |
| 自定义背景 | aWallUrl/aWallFile | S.appear.custom dataURL | ✅ | localStorage | — |
| 邮件 6 项 | data-mail | saveSettings email | ✅ | config.json | — |
| 发送测试 | sTest | testEmail | ✅ | — | — |
| 恢复默认外观 | aReset | APPEAR_DEF→apply | ✅ | ✅ | — |
| 清空本地数据 | aWipe | localStorage.clear | ✅ | — | — |
| poll_interval_seconds | **无 UI** | getSettings 已返回 | — | — | 未暴露 |
| task_defaults ×4 | **无 UI** | getSettings 已返回 | — | — | 未暴露 |
| order_mode | **无 UI** | getSettings 已返回 | — | — | 未暴露 |

**API 有但界面没有**：`getSettings()` 返回 `order_mode / poll_interval_seconds / task_defaults` → 全是可写（saveSettings 已支持）；当前设置页完全没渲染 → 补进「抢票设置」。
**没有 API 的配置**：auto_start_engine / browser_headless / order_retry_* 等只在 config.json（getSettings 未返回，saveSettings 不接收）→ 不伪造控件，列「未开放」说明。

## 4. 窗口边缘审计
- `.app { padding: 0 .8rem .8rem; }` → **顶部 padding 0**，topbar 紧贴窗口上缘，四角圆角被窗口边界裁掉。
- html/body 无 `border-radius`/`overflow: hidden` → 面板圆角与窗口直角冲突（四角违和）。
- `.glass-chrome` 和 `.glass-surface` 都 `border-radius: var(--radius)`（18px）：嵌套层外圆=内圆，不满足 inner = outer − padding（非同心）。
- .topbar：`-webkit-app-region: drag` 有；窗口控制按钮位于 right；四角：左上 user chip 与 topbar 边、右上按钮、左下「设置」、右下日志条。
- 双层描边：glass-chrome 有 border + box-shadow inset 0 1px var(--hl) + shadow → 视觉重。
- 缺少窗口级 radius token（无 --win-radius / --win-pad）。
- Electron BrowserWindow `frame:false` + backgroundColor #E8EBF2，无 transparent；需 CSS 侧圆角遮罩防止方形角。

## 5. 动画保护清单（不得动）
- v4 motion tokens `--m-*`、motion.js 全部 API、staggerIn / flipList / roll / modal focus trap。

## 6. 本轮范围
1. Color Tokens 重定 + 逐区改色（statbar/topbar/sidebar/surface/status/inputs）
2. Radius/Spacing/Border/Shadow tokens 体系 + 窗口四角修复（--win-pad/--win-radius，app padding）
3. 设置中心改左侧分类导航（6 类）+右侧滚动
4. 设置项功能补齐：poll_interval_seconds、task_defaults、order_mode；修复 aGlass 覆盖内容面；统一保存反馈
5. 设置项测试表、回归、设计审查
