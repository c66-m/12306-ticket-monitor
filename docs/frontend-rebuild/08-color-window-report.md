# 08 · 色彩体系 + 窗口边缘 修复说明

## Color Tokens（修改前后）
| token | 旧 | 新 | 对比(新/白) |
|---|---|---|---|
| --accent | #2E6BFF | #4A6FD4 | 4.65:1 |
| --accent-grad | #4C8BFF→#1F55E0 | #6082DF→#3D5BBB | — |
| --surface | rgba(255,255,255,.94) | rgba(249,248,244, var(--surface-alpha,.94)) 暖白 | — |
| --surface-2 | rgba(255,255,255,.70) | rgba(249,248,244, .72*alpha) | — |
| --stroke | rgba(22,22,26,.10) | rgba(52,48,40,.10) | — |
| --glass-rgb | 255,255,255 | 250,250,247 | — |
| --ok | #15803D | #2E7D5B | 5.0:1 |
| --warn | #B45309 | #9C6B1E | 4.63:1 |
| --err | #DC2626 | #C2413C | ~4.9:1 |
| .statbar bg | #171A22（纯黑） | rgba(62,72,90,.82) + blur14 深灰蓝 | — |
| .train-no bg | #171A22 | rgba(62,72,90,.88) | — |
| --shadow | 0 10px 30px .10 | 0 6px 22px .08 | — |

- 全部页面统一引用 :root 变量；无页面级颜色定义残留（grep 验证：无 #2E6BFF 等硬编码）。
- accent 默认与 ACCENTS 列表同步柔化；旧 localStorage accent #2E6BFF 自动迁移到 #4A6FD4。
- JS 注入 --surface-alpha：背景透明度滑块 = glass-a 同时驱动内容面（旧版只影响 glass-chrome 的 bug 修掉）。

## 窗口边缘 / 圆角系统
| token | 值 |
|---|---|
| --win-pad | 12px（四边统一） |
| --win-radius | 16px（默认=设置圆角 18） |
| --border-w | 1px |
| .glass-chrome radius | calc(var(--radius) - 4px) = 14 (topbar/sidebar/logbar) |
| .glass-surface radius | calc(var(--radius) - 2px) = 16 |

改动：
1. `.app` padding 从 `0 .8rem .8rem` → `var(--win-pad)`（四边 12px）→ topbar 不再贴顶。
2. `html { border-radius: var(--win-radius); overflow: hidden; }` + body::after window 1px 内描边（z1000, pointer-events none）→ 四角裁切统一。
3. 容器层级圆角同心：window 16 → chrome 14 → surface 16 → 内部卡片 8/12。
4. 减少双重描边：glass-chrome 只保留 border + inset 高光，shadow 变浅；--hl 从 .92→.85。
5. --win-radius 随设置'窗口圆角'滑块（applyAppearance 写 `--win-radius = a.radius+'px'`）。

四角检查（CDP 实测）：topbar top=12 left=12；html radius 18px overflow hidden；scrollWidth<=innerWidth / scrollHeight<=innerHeight → 无溢出。
