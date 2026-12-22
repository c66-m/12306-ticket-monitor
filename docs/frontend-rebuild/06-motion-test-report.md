# 06 · 动画系统测试报告

- `node ui/tests/motion-check.mjs` → `motion-check OK: 5 groups`
  - token 齐全且 max<=700；无 transition:all；含 prefers-reduced-motion 规则
  - Spring 收敛到目标（240 步 1/60s）；中断改目标不跳变
  - 内核导出齐全（flipList/roll/anim/staggerIn/setLoading/initTooltips）
- CDP 实测：
  - 连续快速切页 12 次 → page 内容 160、pageerror 0
  - modal 打开 50ms 后 Esc → overlay 已隐藏、pageerror 0（中途打断不残留）
  - emulate_media(reduced_motion=reduce) → matchMedia=true
  - reload 后 pageerror 0；motion import 正常；tooltip host 存在
- 回归：pytest 与基线一致 22 failed / 897 passed / 15 skipped（既有 OrderflowE2EMock 隔离问题）
