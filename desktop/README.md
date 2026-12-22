# 桌面外壳

Tauri 外壳负责无边框窗口、抢票小窗、置顶、系统外观和 Python 进程桥。
`ui/` 仍是唯一的界面源码，`api.py` 与现有业务模块仍是唯一的业务实现。

运行链路为：

1. Tauri 主进程启动 Python JSON-RPC 服务。
2. 本地 WebView2 加载 `ui/index.html` 或 `ui/mini.html`。
3. `ui/tauri-bridge.js` 把现有 `window.api` 调用转给 Rust。
4. Rust 再经逐行 JSON-RPC 调用 Python。

项目启动方式要求 Windows 10/11、已安装的 WebView2 Runtime 和 Python 3。
真实下单仍由现有 Python 与 Playwright 链路执行，Playwright 只在需要时加载。

构建发布程序：

```powershell
.\desktop\build.ps1
```

程序输出到项目根目录的 `12306-ticket-monitor.exe`。这是 GUI 子系统程序，
双击即可直接打开窗口，不经过命令脚本。构建缓存位于
`desktop/src-tauri/target/`，不属于最终程序，可用 `.\desktop\build.ps1 -Clean`
在构建完成后清理。

构建完整便携版（Python 后端、Playwright 运行依赖和界面全部打入目录）：

```powershell
.\desktop\package.ps1
```

输出位于 `release\12306-ticket-monitor\`，可整体复制到另一台 Windows 10/11
x64 电脑运行。目标电脑仍需系统自带的 Microsoft Edge WebView2 Runtime；便携版
不需要另装 Python，也不会删除已有用户数据。直接双击包内
`12306-ticket-monitor.exe` 即可启动，不会弹出命令窗口。

