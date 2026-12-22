# 阶段二 · 设计系统规划（Design Plan）

## 0. 定位

- 产品：12306 车票监控（桌面端 Electron，Windows）。用户：挂机抢票的普通出行者。
- 设计命题：**站台时刻表**——一条安静的铁路时刻表。数据（车次、时间、状态）是主角，装饰退到最少。
- 签名元素：监控页「发车牌」深色统计条（#171A22 底 + 琥珀数字 + tabular-nums）；章节题头后的铁轨虚线。
- 原则：内容层实底、功能层玻璃；颜色只表意；字号只有 6 档；间距 4 的倍数；半径同心。

## 1. Design Tokens（落地在 ui/style.css :root）

### 1.1 颜色（light/dark）
| Token | light | dark | 用途 | 实测对比（对白/黑底） |
|---|---|---|---|---|
| --ink | #16161A | #ECEEF4 | 主文字 | 17.2:1 / 16.7:1 |
| --ink-2 | #4C4C57 | #B6BCC9 | 次要文字 | 8.5:1 / 8.1:1 |
| --ink-3 | #6B6B78 | #8D92A1 | 弱化 | 5.25:1 / 5.59:1 |
| --accent | #2E6BFF（可设）| 同 | 主操作/选中 | 4.5:1 |
| --ok | #15803D | #4ADE80 | 成功 | 5.0:1 |
| --warn | #B45309 | #FBBF24 | 警告 | 5.0:1 |
| --err | #DC2626 | #F87171 | 错误 | 4.8:1 |
| --surface | rgba(255,255,255,.94) | rgba(24,27,36,.90) | 内容层实底 | — |
| --surface-2 | rgba(255,255,255,.70) | rgba(34,38,50,.72) | 次内容 | — |
| --stroke / --stroke-2 | rgba(22,22,26,.10/.16) | rgba(255,255,255,.10/.18) | 描边 | — |

### 1.2 字阶（6 级，根字号 = --fs 15px 可调）
--text-caption .78rem → --text-footnote .84rem → --text-body .92rem → --text-callout 1rem → --text-title 1.12rem → --text-display 1.5rem
（v2 已把 51 处 < .78rem 的字号抬到最低档；对比度统一按 WCAG AA 4.5:1）

### 1.3 间距 / 尺寸 / 圆角
- 间距档：4 8 12 16 24 32 48 64（--sp-1/2/3/4/6/8/12/16）；组内等距。
- 尺寸档：16 24 32 40 48 64（--s-16 ... --s-64）；图标容器统一。
- 圆角：--r-4/--r-8/--r-12/--r-16/--r-full；嵌套半径 = max(0, outer − padding)。全局壳半径 --radius 仍由设置页可调。

### 1.4 动效 token（来自 apple-design-motion references/motion-tokens.css）
- spring: --spring-tight cubic-bezier(.34,1.56,.64,1) · --spring-soft cubic-bezier(.3,1.2,.5,1) · --spring-settle cubic-bezier(.2,.8,.2,1)
- 时长: --t-instant 220ms --t-fast 300ms --t-base 420ms --t-slow 620ms --t-max 700ms（原 v2 的 120-320ms 全部对齐到此表）
- 位移: nudge 2 / lift 4 / slide 6（小距离才不拖沓）

## 2. 布局方案

```
┌──────────────────────────────────────────────────────────┐
│ topbar 52  [session chip]        [monitor toggle]  [␣␣␣] │   ← 玻璃功能层
├───────┬──────────────────────────────────────────────────┤
│side   │ content（page 绝对定位、切换动画）                 │
│14.2rem│  ┌─ statbar「发车牌」──────────────────────────┐  │
│       │  │ 0 监控中 | 0 已抢到 | ...   [buttons]       │  │
│ nav   │  ├─ 任务列表(task 行) ────┬─ 车次查询 ────────┤  │
│       │  └────────────────────────┴───────────────────┘  │
│ setting│ logbar（玻璃）                                   │
└───────┴──────────────────────────────────────────────────┘
```

- 响应式：<=980 设置单列、<=920 grab 搜索条 2 列、窗口 min 1180×720（main.js 已 min）。
- 结构四则：size ≤6 档、spacing 4n、concentric radius、同左对齐线。

## 3. 组件规范（要点）

- 按钮：btn（默认透明）/ btn-call（accent 实底，唯一主操作）/ btn-ghost（surface-2 + stroke）/ btn-mini / btn-pill。focus-visible 焦点环 3px 26% accent。
- 卡片：.card = --surface 实底 + 1px --stroke 描边 + --shadow-1；不再用 backdrop-filter。
- 列表行：.task/.train/.p 用 --surface-2 → hover --surface；不移动不缩放（高频交互不加动效）。
- 弹层：overlay 200ms fade；modal 320ms spring；toast 320ms spring；dd 200ms。
- 表单：input focus 3px ring，error 用 feedback.warn；check 30~31px。
- 导航：6 项（SVG 16 grid 线性图标）+ 分组 label + badge。active 14% accent + 左 3px 条。
- 头像 chip：--surface-2 / hover --surface；账号小窗 modal。

## 4. 动效规范（8 内核落地计划）

| 内核 | 落点 |
|---|---|
| Spring | 模态/开关（CSS spring 曲线）；由 motion.js Spring 负责可中断的弹层 scale |
| 单时钟 | ui/components/motion.js：一个 rAF，dt clamp 50ms，later() |
| WAAPI burst | 成功 toast 点击处 6 粒微 burst（少量、可去掉） |
| FLIP | 任务列表重新渲染时 transform 过渡（monitor 任务行） |
| Roll | statbar 数字变化时机械滚动（.roll-slot） |
| Ghost pointer | 不使用（无 autoplay demo；避免多动）|
| HiDPI canvas | 不使用（无图表画布）|
| 降级 | prefers-reduced-motion + html[data-motion=off] → Spring jump、动画 0 |

## 5. 验收门槛
- Lighthouse式：正文 contrast>=4.5:1；可达键盘；reduced-motion；min window 1180×720 无溢出；console 0 error；6 页 per page screenshot.
