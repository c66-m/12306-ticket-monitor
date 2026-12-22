# 阶段五 · 最终设计审查（apple-design-motion 五维）

## Design review: 12306 车票监控 桌面端 v3「站台时刻表」

### Summary
**Good**。命题从「到处玻璃」修正为「内容实底 / 功能层玻璃」的两层结构；签名元素 = 发车牌深色统计条 + 铁轨虚线。基础字号与对比度已过线，动效上了单时钟内核。

### Critical（0）
无。

### Improvements（已修）
- **High · 无 JS 动效内核** → 新增 `ui/components/motion.js`：Spring 类、单时钟（LIVE/later，dt 50ms clamp）、FLIP（.task 列表重排）、Roll（statbar 数字）、WAAPI 用 element.animate。`pages/monitor.js` 已接 flipList/roll。
- **High · 键盘不可达的 nav** → app.js 给 .nav-item 加 tabIndex=0 / role=button / Enter|Space。
- **High · 模态无焦点管理** → modal.js：role=dialog aria-modal，打开聚焦第一个 focusable，Tab 循环，Esc 关闭，关闭还回原焦点。
- **Medium · toast 无读屏** → role=status aria-live=polite；搜索 input aria-label；si aria-hidden。
- **Medium · mini 小窗旧色** → mini.css 的 ink/ok/warn 已对齐 v2 tokens。
- **Medium · 对比度** → ink-3 2.64→5.25:1；warn 2.15→5.02；ok 3.3→5.02（前序 v2）。
- **High · Liquid Glass 侵权内容层** → .glass-surface 改实底（v2）；仅 .glass-chrome 保留 backdrop-filter。

### 剩余 / 已知
- 少量 inline style 仍留在 JS 模板（long tail），未全清 → Low。
- 间距里仍有 .45/.55 etc 的旧值（未全量 snap 到 4n）→ Medium，留待后续。
- `web-dashboard/index.html`（独立静态演示单页，无后端、非业务页面）不在本轮范围，未动。
- `prefers-reduced-motion` 已有 CSS+JS 双降级；`prefers-reduced-transparency` 已有。

### What works
- 六页 + 七类浮层共用一套 token；样式选择器覆盖 482 条规则；全站无 pageerror。
- 语义色只表意；警告/成功/错误在 light/dark 都有 5:1。
- 1 个签名元素（发车牌），其余安静。

### 引用
- `materials.md › Liquid Glass`: content layer 不用 Liquid Glass。
- `typography.md › Ensuring legibility`: macOS 默认 13 pt / 最小 10 pt。
- `color.md › Best practices`: 正文对比度 4.5:1。
- `motion.md › Best practices`: brief, precise, optional（reduced-motion）。
- `structure-motion.md`: structure four（size/spacing/radius/alignment）+ 8 kernels 参数。

### 验收
全部页面截图通过（20_final_*.png），无横向溢出，pageerror 0；pytest 与基线同（22 既有失败 / 897 passed）。
