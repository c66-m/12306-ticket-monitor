# 12306 车票监控 · 前端重建 · 阶段一审计报告

日期：2026-12-17 | 范围：`C:\12306-dev`（当前工作源码）| 状态：审计完成，未改源码

## 1. 技术栈 / 架构

- **形态**：Electron 33.4.11 桌面应用（frame:false 无边框，自绘顶栏），Windows x64。
- **前端**：原生 HTML + CSS + ES Modules（`<script type="module">`，零构建、零框架、零依赖）。
- **主进程**：`electron/main.js` 创建 BrowserWindow，spawn Python 子进程，JSON-RPC over stdin/stdout。
- **预加载**：`electron/preload.js` 暴露 `window.api`（call / onPush / win / top / mini / sysTheme ...），旧方法名→命名空间名映射。
- **后端**：Python `api.py` 的 `rpc_dispatch` → `rpc/*` 域模块（session/grab/tasks/orders/passengers/settings/sale/history…）。
- **数据流**：`store.js call()` → `window.api.call()` → preload `_resolveMethod` → ipcRenderer.invoke('rpc') → main pyCall → py stdin → api.py → reply stdout → py-push → 所有窗口。
- **状态**：`store.js` 的全局 `S`（page/engineRunning/monitor/grab/pax/settings/session/account…），页面渲染函数直接读 S、写 innerHTML。
- **其他前端**：`ui/mini.html + mini.css + mini.js` 迷你小窗（460×420 独立 BrowserWindow）；`web-dashboard/index.html` 为另一份静态独立演示稿（单文件、无后端，**不接业务，不在本轮重建范围**，只记录）。

## 2. 页面清单（ui/ 路由由 store.js PAGES 决定）

| page key | 名称 | 渲染入口 | 说明 |
|---|---|---|---|
| grab | 抢票任务 | pages/grab.js → renderGrab | 默认首页；任务卡列表 + 新建/编辑抢票任务表单（含中转/储存任务） |
| monitor | 直接抢票 | pages/monitor.js → renderMonitor | statbar + 任务列表 + 车次查询 |
| pax | 乘车人 | pages/pax.js → renderPax | 乘车人列表、新增/编辑、12306 同步 |
| history | 历史 | pages/history.js → renderHistory | 购票历史/对账 |
| errlog | 问题日志 | pages/errlog.js → renderErrlog | 分级筛选、展开堆栈 |
| settings | 设置 | pages/settings.js → renderSettings | 外观/窗口/邮件/维护/高级设置 |

**浮层 / 二级界面**：全局模态 `#overlay > #modal`（openModal 单槽）、右键菜单 `#dd`、toast `#toast`、搜索下拉 `#searchDD`/`.station-dd`、存放任务选择器 `.stored-picker-overlay`、账号小窗、登录失效弹窗、确认框 confirmBox。
**状态界面**：空状态（empty-hint / pax-gate / 暂无任务）、加载态（toast 正在检查…）、错误态（g-result / problem-trace / feedback.warn）、成功反馈（toast）。
**窗口**：主窗 1180×720 min、mini 小窗 460×420、无边框拖拽区 `.tb-drag`、窗口按钮 `.wb`。

## 3. 组件清单（按文件）

| 文件 | 组件 | 关键导出 |
|---|---|---|
| store.js | 全局状态、RPC 封装、页面注册/导航 | S, call, goto, renderPage, registerPage, PAGES |
| app.js | 入口：push 订阅、全局绑定、轮询、启动 | bindGlobal, refreshAll, doLogin |
| components/dom.js | `$` / `esc` | - |
| components/toast.js | toast 轻提示 | toast() |
| components/modal.js | 模态槽、confirmBox、modalKind、onModalClosed | openModal |
| components/session.js | 会话卡/账号小窗/失效弹窗/登录失效探针 | showAccountDialog, showSessionExpiredDialog, refreshSession |
| components/log.js | 日志缓冲/批量 | pushLog, pushLogBatch |
| components/dd.js | 右键菜单 | showDD |
| components/station.js | 车站联想输入 | - |
| components/sale-query.js | 查询开售日期工具 | - |
| components/appearance.js | 主题/壁纸/主色/字体（写 CSS 变量）| applyAppearance, loadAppearance |
| pages/*.js 6 个 | 6 个业务页面（见上） | renderX |
| mini.js/mini.html/mini.css | 小窗界面 | - |
| index.html | 顶栏 + 侧栏 + 主区 + 日志条 + 浮层容器 | - |
| style.css | 全局样式（670 行，v2 重写版） | - |

## 4. 业务功能清单（前端入口 → 调用）

1. 抢票任务：listGrabTasks/ saveGrabTask / deleteGrabTask / startGrab / stopGrab / grabResult / grabTicker；新建表单：站名联想、日期、席别、乘车人、开抢时间、提前提醒、预热、详细设置、中转查询（queryTransfer）、储存任务（listStoredTasks / saveStoredTask / deleteStoredTask）、开售日期（querySaleDates）。
2. 直接抢票：监控任务 listMonitorTasks / createTask / deleteTask / setTaskStatus / pauseAll / resumeAll / startEngine / stopEngine；任务行右键菜单、管理批量删、搜索过滤（页面跳转 + 站名查票 queryTickets）。
3. 乘车人：listPassengers / savePassengers / passengerDetail / sync12306Passengers / 删除。
4. 历史：listHistory / reconcileHistory。
5. 问题日志：listProblemLogs / clearProblemLogs；筛选/展开。
6. 设置：getSettings / saveSettings / testEmail / saveSettings 自动保存；外观（主题/密度/动效/字体/字号/主色/玻璃/圆角/日志高/壁纸）；邮件通知；维护（恢复默认外观/清空本地数据）。
7. 会话：checkSession / relogin / logout / getAccount；账户小窗（登录/退出）；看门狗 sessionExpired。
8. 其它：checkUpdate、ipLocate、searchStation、seatPriorityFeedback、推拽窗口（win/top/mini）、sysTheme。

## 5. 前端问题审计（v2 重写后仍存在 / 待重建）

| 级别 | 问题 | 证据 |
|---|---|---|
| High | 无 JS 级动用内核：全站只有 CSS 过渡，无 Spring/WAAPI/FLIP/roll/单时钟 | ui/ 无 motion 模块 |
| High | 尺寸/间距/圆角仍有许多 off-scale 值：随 CSS 遗留 .45/.55/.65/.72/.85rem 等 | 全量 gsub 未做（阶段三实施） |
| High | 键盘：`.nav-item` 是 div 不能 Tab；模态无 focus trap，打开不自动聚焦 | index.html / modal.js |
| Medium | 无 aria-label 的图标按钮若干（wb 有 aria-label；search 的 si 无、nav ic 是 aria-hidden） | index.html |
| Medium | 大量 inline style（`style="flex:1"` 等）在 JS 模板里，无法统一主题 | pages/*.js grep |
| Medium | aria-live：toast 无 role=status；动态更新无播报 | toast.js |
| Medium | 小窗 mini.css 仍是旧玻璃语言（与主窗 v2 不一致） | mini.css |
| Low | `.cta` 等个别文字硬编码颜色 | style.css |
| Low | 部分 aria-hidden 缺失的 emoji 按钮（✓ 等） | pages |
| Low | `transition: all` 未出现（已查）；但仍有 transition on width/left 需检查 | style.css |

## 6. 重构风险清单

1. **类名耦合**：JS 模板大量 class 名（477 个 selector），改 CSS 必须保留全部选择器（v2 已检查覆盖）。
2. **ID 耦合**：app.js/pages 用 #id 绑定，重排 DOM 不能改 id。
3. **内联宽度**：grab 表单 grid 固定列数，窄屏需 media query（已有 920/980 两档）。
4. **后端协议不可动**：rpc method 名字、参数结构、py-push 事件名（log/session/sessionExpired）冻结。
5. **测试**：tests/test_all.py 大量字符串断言（类名/文案），改文案要同步测试。
6. **备份**：v2 之前 style.css/index.html 备份在 *.bak-apple-20261217-211054（可回滚）。
7. **旧浏览器**：Electron 33 = Chromium 130，支持 :has/:view-transition/@starting-style/WAAPI。

## 7. 结论

- 前端规模：23 文件 / 4284 行（含 wallpaper 行数噪声；ui 代码 22 文件 ≈ 3.7k 行）。
- 页面 6 个、浮层 7 类、组件 14 个、RPC 方法 48 个。
- 无循环依赖（store 注册表机制）；无构造工具链。
- 阶段二开始前：不做源码覆盖。
