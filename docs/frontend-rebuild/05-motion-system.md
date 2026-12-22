# 05 · 全局组件动画系统（Motion Design System）

## 1. 基础设施

### 1.1 Motion Tokens（style.css :root · 全部统一）
| 组 | token | 值 |
|---|---|---|
| 时长 | --m-dur-instant / fast / base / slow / max | 220 / 300 / 420 / 620 / 700 ms |
| 弹簧 | --m-ease-spring-tight | cubic-bezier(.34,1.56,.64,1) 按钮 |
| 弹簧 | --m-ease-spring-soft | cubic-bezier(.3,1.2,.5,1) 通用 |
| 弹簧 | --m-ease-spring-settle | cubic-bezier(.2,.8,.2,1) 位置 |
| 进入 | --m-ease-enter | cubic-bezier(.6,0,.3,1) |
| 发散 | --m-ease-out | cubic-bezier(.2,.7,.3,1) |
| 延迟 | --m-stagger | 30 ms（列表错峰步长） |
| 幅度 | --m-d-nudge / lift / slide | 2 / 4 / 6 px |
JS 镜像：`MOTION = { dur:{...}, ease:{...}, dist:{...}, stagger:30 }`（motion.js 导出）。

### 1.2 统一动画控制层 `ui/components/motion.js`
| API | 说明 |
|---|---|
| `Spring(class)` | 可中断弹簧：`to()` 保留速度，`step(dt)`，`rest`；reduced → jump |
| `LIVE` / `later` / `now` | 单时钟 rAF：dt clamp 50ms，整页一个循环 |
| `anim(el, frames, opts)` | WAAPI 统一入口：默认 easing/duration，reduced → 0ms |
| `staggerIn(root,sel)` | 列表/卡片错峰进场（renderPage 统一调用，全站一致） |
| `flipList(container, mutate)` | FLIP 列表重排：只动 transform |
| `roll(slot, html, dir)` | 数字滚动槽（机械计数器 60ms 错时） |
| `setLoading(btn,on)` | 按钮 loading/spinner + aria-busy |
| `markInvalid(el)` / `clearInvalid` | 输入验证反馈（红边+shake 300ms） |
| `initTooltips()` | 全局 Tooltip：500ms 延迟、淡入、事件委托（title→data-tip） |
| `setProgress(el,v)` | 进度条 scaleX 平滑（CSS --v） |
| `reducedMotion()` | document[data-motion=off] 或 prefers-reduced-motion |

### 1.3 页面级转场
- `.page.page-in` → `page-draw-in` 320ms（translateY 10px+scale .995→1），退出即换页。
- 子项 `.task/.train/.p/.card`：`staggerIn()` 30ms 步进、300ms、位移 4px。
- 页面滚动：无滚动容器级额外；内容自身滚动（`overflow-y:auto`）不绑定 show/hide。
- 路由切换保持视觉连续：同页壳（nav + topbar）不动，只 content 换页。

## 2. 组件动画目录（16项，状态=是否已接业务）
| 组件 | 实现 | 触发 | 结束态 | 已用 |
|---|---|---|---|---|
| Button | .btn transitions / :active scale(.97) / .btn.is-loading spinner | hover/active/click | 恢复 | ✅ monitor mQGo setLoading |
| Card | .card.is-interactive hover lift 4px/active .994 | hover/click | 原位 | 类已定义（供点击卡启用） |
| Modal | `modal-in` 320ms spring + overlay fade 200ms + focus trap | openModal/close | 隐藏+焦点归还 | ✅ 全站 openModal |
| Drawer | （无该业务界面，未建）| — | — | — |
| Dropdown | `dd-in` 200ms（dd/search-dd/station-dd） | 展开 | 关闭 | ✅ 右键菜单/搜索下拉 |
| Tooltip | initTooltips() 500ms 延迟 + .m-tip 淡入 | hover/focus | 淡出 | ✅ 全局（title 属性） |
| Tabs | .grab-tab.on m-tab-pop 300ms + 颜色切换 | 切 tab | 选中 | ✅ 抢票任务表单 |
| Navigation | page-draw-in + nav-item transitions .12s | goto | active 态 | ✅ 6 页 |
| Input | focus 环 3px + .m-invalid + .m-shake | focus/blur/验证 | 还原 | ✅ 全部输入 + markInvalid API |
| Checkbox/Radio/Switch | .check:active .97 + switch spring knob | change | 选中 | ✅ 设置页开关/乘车人勾选 |
| Toast/Notification | toast-in 320ms spring | toast() | 2.6s 自动隐藏 | ✅ 全站 |
| Loading/Skeleton | .btn.is-loading spinner / .skeleton shimmer | 异步 | — | ✅ 按钮 + CSS 可复用 |
| List | FLIP flipList + staggerIn | 重排/过滤 | 原位 | ✅ monitor 任务列表 |
| Number Counter | roll() 数字滚动槽 | statbar 数值变 | 新数值 | ✅ monitor statbar |
| Progress | .m-progress (>i scaleX --v) + .indeterminate | setProgress | — | 组件库已备（当前无进度条业务） |
| Accordion | details summary ▸ 旋转 300ms | click summary | 展开 | ✅ grab 高级设置 |

## 3. 使用说明
```js
import { anim, staggerIn, flipList, roll, setLoading, markInvalid, MOTION } from './components/motion.js';
setLoading(btn, true); try { await rpc(); } finally { setLoading(btn, false); }
flipList(listEl, () => { listEl.innerHTML = rowsHtml(); }, { selector: '.task', keyAttr: 'data-name' });
roll(el, '42', +1);
```

## 4. 降级
- prefers-reduced-motion: 全局 CSS transition/animation 0.001ms + Spring.step→jump + anim() duration 0 + staggerIn 直接 return。
- 设置页「动效：关闭」= html[data-motion='off'] 同理。
- prefers-reduced-transparency: 玻璃改实底。

## 5. 交互契约
所有动效触发条件/结束态见上表；不做无限循环（除 loading/pulse 常驻），不做为了炫技的动画；高频交互（hover/点击）只做颜色/描边，不位移。
