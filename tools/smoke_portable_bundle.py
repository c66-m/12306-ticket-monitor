"""Isolated end-to-end smoke test for the packaged desktop application.

The test redirects APPDATA, LOCALAPPDATA, and WebView2 storage to a temporary
directory. It opens no 12306 page and performs no login, ticket query, order,
or payment action.
"""

from __future__ import annotations

import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import psutil
import requests
from playwright.sync_api import sync_playwright


ROOT = Path(__file__).resolve().parents[1]
PACKAGE = ROOT / "release" / "12306-ticket-monitor"
SHELL = PACKAGE / "12306-ticket-monitor.exe"
BACKEND = (PACKAGE / "backend" / "api.exe").resolve()


def visible_console_windows(pids: set[int]) -> list[dict[str, object]]:
    """返回指定进程中实际显示的顶层控制台窗口。"""
    if os.name != "nt" or not pids:
        return []

    import ctypes
    from ctypes import wintypes

    user32 = ctypes.WinDLL("user32", use_last_error=True)
    found: list[dict[str, object]] = []
    callback_type = ctypes.WINFUNCTYPE(
        wintypes.BOOL, wintypes.HWND, wintypes.LPARAM
    )
    user32.IsWindowVisible.argtypes = [wintypes.HWND]
    user32.IsWindowVisible.restype = wintypes.BOOL
    user32.GetWindowThreadProcessId.argtypes = [
        wintypes.HWND,
        ctypes.POINTER(wintypes.DWORD),
    ]
    user32.GetWindowThreadProcessId.restype = wintypes.DWORD
    user32.GetWindowTextLengthW.argtypes = [wintypes.HWND]
    user32.GetWindowTextLengthW.restype = ctypes.c_int
    user32.GetWindowTextW.argtypes = [
        wintypes.HWND,
        wintypes.LPWSTR,
        ctypes.c_int,
    ]
    user32.GetWindowTextW.restype = ctypes.c_int
    user32.GetClassNameW.argtypes = [
        wintypes.HWND,
        wintypes.LPWSTR,
        ctypes.c_int,
    ]
    user32.GetClassNameW.restype = ctypes.c_int
    user32.EnumWindows.argtypes = [callback_type, wintypes.LPARAM]
    user32.EnumWindows.restype = wintypes.BOOL

    def inspect_window(hwnd: int, _: int) -> bool:
        if not user32.IsWindowVisible(hwnd):
            return True
        pid = wintypes.DWORD()
        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
        if pid.value not in pids:
            return True

        title_length = user32.GetWindowTextLengthW(hwnd)
        title = ctypes.create_unicode_buffer(title_length + 1)
        class_name = ctypes.create_unicode_buffer(256)
        user32.GetWindowTextW(hwnd, title, len(title))
        user32.GetClassNameW(hwnd, class_name, len(class_name))
        found.append(
            {
                "pid": pid.value,
                "class": class_name.value,
                "title": title.value,
            }
        )
        return True

    user32.EnumWindows(callback_type(inspect_window), 0)
    return found


def choose_port() -> int:
    for port in range(9341, 9400):
        with socket.socket() as sock:
            try:
                sock.bind(("127.0.0.1", port))
            except OSError:
                continue
            return port
    raise RuntimeError("没有可用的本地调试端口")


def wait_cdp(port: int, proc: subprocess.Popen[bytes], timeout: float = 35) -> dict:
    deadline = time.monotonic() + timeout
    last_error: Exception | None = None
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            raise RuntimeError(f"桌面壳提前退出，退出码 {proc.returncode}")
        try:
            response = requests.get(
                f"http://127.0.0.1:{port}/json/version",
                timeout=2,
                proxies={"http": None, "https": None},
            )
            if response.ok:
                return response.json()
        except Exception as exc:
            last_error = exc
        time.sleep(0.25)
    raise RuntimeError(f"WebView2 调试端口未就绪: {last_error}")


def kill_tree(proc: subprocess.Popen[bytes]) -> None:
    try:
        parent = psutil.Process(proc.pid)
        children = parent.children(recursive=True)
    except psutil.Error:
        children = []
    for child in children:
        try:
            child.kill()
        except psutil.Error:
            pass
    try:
        proc.kill()
    except OSError:
        pass
    try:
        proc.wait(timeout=5)
    except subprocess.TimeoutExpired:
        pass


def run() -> dict:
    if not SHELL.is_file() or not BACKEND.is_file():
        raise RuntimeError("便携包缺少桌面壳或后端程序")

    base = Path(tempfile.mkdtemp(prefix="t12306-portable-smoke-"))
    appdata = base / "appdata"
    localappdata = base / "localappdata"
    webview = base / "webview"
    for directory in (appdata, localappdata, webview):
        directory.mkdir()

    port = choose_port()
    env = os.environ.copy()
    env.update(
        {
            "APPDATA": str(appdata),
            "LOCALAPPDATA": str(localappdata),
            "PATH": r"C:\Windows\System32;C:\Windows",
            "WEBVIEW2_USER_DATA_FOLDER": str(webview),
            "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS": (
                f"--remote-debugging-port={port} --disable-background-networking "
                "--disable-component-update --disable-sync --disable-extensions "
                "--disable-default-apps --disable-breakpad --no-first-run "
                "--disable-spell-check "
                "--disable-features=Translate,MediaRouter,OptimizationHints"
            ),
            # 回归：全局 PYTHON 不得覆盖便携包自带的 backend\api.exe。
            "PYTHON": r"Z:\definitely-missing-python\python.exe",
        }
    )
    for key in ("PYTHONPATH", "PYTHONHOME", "VIRTUAL_ENV", "CONDA_PREFIX"):
        env.pop(key, None)

    stdout_path = base / "shell.stdout.log"
    stderr_path = base / "shell.stderr.log"
    stdout = stdout_path.open("wb")
    stderr = stderr_path.open("wb")
    proc = subprocess.Popen(
        [str(SHELL)],
        cwd=str(PACKAGE),
        env=env,
        stdout=stdout,
        stderr=stderr,
        creationflags=subprocess.CREATE_NEW_PROCESS_GROUP,
    )
    try:
        version = wait_cdp(port, proc)
        with sync_playwright() as playwright:
            browser = playwright.chromium.connect_over_cdp(f"http://127.0.0.1:{port}")
            main_page = None
            deadline = time.monotonic() + 20
            while time.monotonic() < deadline and main_page is None:
                for context in browser.contexts:
                    for page in context.pages:
                        if "tauri.localhost" in page.url and "mini.html" not in page.url:
                            main_page = page
                            break
                    if main_page is not None:
                        break
                main_page.wait_for_timeout(200) if main_page else time.sleep(0.2)
            if main_page is None:
                raise RuntimeError("主界面未出现在 WebView2 调试目标中")

            main_page.wait_for_function(
                "() => !!window.api && typeof window.api.call === 'function'",
                timeout=20_000,
            )
            main_page.wait_for_timeout(500)
            settings = main_page.evaluate(
                "async () => await window.api.call('getSettings', {})"
            )
            tasks = main_page.evaluate(
                "async () => await window.api.call('listMonitorTasks', {})"
            )
            storage = main_page.evaluate("async () => await window.api.storageInfo()")
            expected_root = (appdata / "12306-ticket-monitor" / "backend").resolve()
            if not storage.get("packaged") or not storage.get("canChange"):
                raise RuntimeError(f"便携版储存信息异常: {storage}")
            if Path(storage["root"]).resolve() != expected_root:
                raise RuntimeError(f"便携版数据未隔离到测试目录: {storage['root']}")

            descendants = psutil.Process(proc.pid).children(recursive=True)
            console_shells = sorted(
                {
                    (child.name() or "").casefold()
                    for child in descendants
                    if (child.name() or "").casefold()
                    in {
                        "cmd.exe",
                        "powershell.exe",
                        "pwsh.exe",
                        "windowsterminal.exe",
                    }
                }
            )
            if console_shells:
                raise RuntimeError(f"启动过程中出现命令行外壳: {console_shells}")
            console_host_pids = {
                child.pid
                for child in descendants
                if (child.name() or "").casefold() == "conhost.exe"
            }
            visible_windows = visible_console_windows(console_host_pids)
            if visible_windows:
                raise RuntimeError(f"启动过程中出现可见控制台窗口: {visible_windows}")
            backend_running = any(
                child.is_running()
                and child.exe()
                and Path(child.exe()).resolve() == BACKEND
                for child in descendants
            )
            python_running = any(
                (child.name() or "").lower().startswith("python")
                for child in descendants
            )
            if not backend_running:
                raise RuntimeError("未检测到包内 backend\\api.exe")
            if python_running:
                raise RuntimeError("便携包错误启动了外部 Python")

            opened = main_page.evaluate("async () => await window.api.mini()")
            mini_page = None
            deadline = time.monotonic() + 15
            while time.monotonic() < deadline and mini_page is None:
                main_page.wait_for_timeout(200)
                for context in browser.contexts:
                    for page in context.pages:
                        if page.url.endswith("/mini.html"):
                            mini_page = page
                            break
                    if mini_page is not None:
                        break
            if mini_page is None:
                raise RuntimeError("小窗未打开")
            mini_page.wait_for_function(
                "() => !!window.api && !!document.querySelector('#mClose')",
                timeout=15_000,
            )

            closed = main_page.evaluate("async () => await window.api.miniClose()")
            deadline = time.monotonic() + 10
            while time.monotonic() < deadline:
                main_page.wait_for_timeout(200)
                if not any(
                    page.url.endswith("/mini.html")
                    for context in browser.contexts
                    for page in context.pages
                ):
                    break
            if not closed or any(
                page.url.endswith("/mini.html")
                for context in browser.contexts
                for page in context.pages
            ):
                raise RuntimeError("小窗未能关闭")

            main_page.evaluate(
                "() => { setTimeout(() => window.api.win('close').catch(() => {}), 120); return true; }"
            )

        try:
            proc.wait(timeout=15)
        except subprocess.TimeoutExpired as exc:
            raise RuntimeError("窗口关闭后后端进程未退出") from exc
        if proc.returncode != 0:
            raise RuntimeError(f"桌面壳退出码异常: {proc.returncode}")

        time.sleep(0.5)
        leftovers = []
        for pid in [proc.pid] + [child.pid for child in descendants]:
            try:
                process = psutil.Process(pid)
                if process.is_running():
                    leftovers.append(pid)
            except psutil.Error:
                pass
        if leftovers:
            raise RuntimeError(f"退出后仍有项目进程: {leftovers}")

        return {
            "passed": True,
            "browser": version.get("Browser"),
            "settings_type": type(settings).__name__,
            "tasks_type": type(tasks).__name__,
            "storage_root": storage["root"],
            "packaged_backend": str(BACKEND),
            "python_override_ignored": True,
            "console_shells": console_shells,
            "visible_console_windows": visible_windows,
            "mini_open": bool(opened),
            "mini_closed": bool(closed),
            "exit_code": proc.returncode,
            "leftovers": leftovers,
        }
    finally:
        if proc.poll() is None:
            kill_tree(proc)
        stdout.close()
        stderr.close()
        if os.environ.get("KEEP_PORTABLE_TEST") != "1":
            shutil.rmtree(base, ignore_errors=True)
        else:
            print(f"kept={base}")


def main() -> int:
    try:
        result = run()
    except Exception as exc:
        print(f"FAIL: {exc}", file=sys.stderr)
        return 1
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
    raise SystemExit(main())
