# 10 · v5 精细化重构 · 设计审查（apple-design-motion 五维）

### Summary
**Good**。v2/v4 结构保留，色彩去饱和、暖白化，窗口四角对齐；设置中心分类化，全部设置真生效。

### 检查结果
- Accessibility: 对比度新值全部 ≥4.5:1（accent 4.65, ok 5.0, warn 4.63, err ~4.9）；焦点环保留。
- Platform: 桌面快捷键/焦点/escape 保留；设置分类符合左边栏+右侧 scroll 的 macOS 结构。
- Visual: 无纯黑大色块，statbar 深灰蓝半透明；surface 暖白；无多层重复描边。
- Interaction: 设置即时生效、乐观并发保存；未变动的 Motion 全保留（v4 的 staggerIn/flipList/roll/modal）。
- Content: 「背景透明度」等 label 改名；未开放配置明示原因，不编造。

### Remaining
- 少数旧 CSS 间距值仍未 snap 到 4px 档（v2 遗留，Low）。
- inline style 未全清 (Low)。
- Drawer/Progress 仍为组件库级 (no business).
