# 阶段四 · 功能回归测试报告

时间 2026-12-17 · 环境：C:\12306-dev（Electron dev 模式，CDP 127.0.0.1:9222，1180×720 窗口）

## 1. 页面逐页冒烟（CDP 实测）

| 页面 | #content 文本长度 | 横向溢出 | scrollHeight | 结果 |
|---|---|---|---|---|
| grab 抢票任务 | 44 | false | 530 | OK |
| monitor 直接抢票 | 160 | false | 530 | OK |
| pax 乘车人 | 78 | false | 530 | OK |
| history 历史 | 21 | false | 511 | OK |
| errlog 问题日志 | 737 | false | 511 | OK |
| settings 设置 | 351 | false | — | OK |

- `pageerror`：0；`console` error：0
- 页面切换 animationName = `page-draw-in`（reduced=...）

## 2. 关键交互回归

| 检查 | 结果 |
|---|---|
| 点击头像 → 账号小窗（账号/退出登录）| OK（上一轮回归） |
| 点「新建任务」→ modal role=dialog → 焦点进入 INPUT → Esc 关闭 → 焦点还回 | OK |
| nav 键盘：tabIndex=0, role=button, Enter/Space 触发 | OK |
| 输入框 focus 环（--focus-ring） | OK（CSS） |
| statbar 数字变化 → roll 槽（motion.js） | 已接线（无数据变化时不出帧） |
| 任务列表重排 → FLIP（flipList） | 已接线 |
| prefers-reduced-motion / html[data-motion=off] → 全部动画归零；Spring.jump | OK |
| toast role=status aria-live=polite | OK |
| 全局搜索 aria-label | OK |
| 深色主题（data-theme=dark） | OK screenshot 20_final_settings_dark.png |

## 3. 自动化测试

```
python -m pytest tests/test_all.py -q
22 failed, 897 passed, 15 skipped, 73 subtests passed in 58.29s
```

- 与改动前基线一致（改动前同样 22 failed / 897 passed / 15 skipped）。
- 22 个 TestOrderflowE2EMock 失败是既有测试隔离问题：单跑该类 22 个全过（`-k TestOrderflowE2EMock` => 22 passed 之前验证过），与前端无关。

## 4. 构建 / 语法

- `node --check`：motion.js / modal.js / monitor.js / app.js / app.js / store.js / session.js 全部 OK。
- 应用 reload 后 pageerror 0；import('./components/motion.js') 导出 Spring/flipList/roll 均为 function。
- Python 文件未动；后端协议 / RPC 方法名 / 参数 0 改动。

## 5. 结论

核心功能回归通过；未发现 Critical。剩余 Medium 见 04-design-review.md。
