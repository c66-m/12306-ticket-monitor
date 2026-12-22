"""Render real renderer files with an in-memory bridge and verify task dialogs.

This test serves ``ui/`` on loopback, injects a fake window API, and never
contacts 12306 or reads the user's application data.
"""

from __future__ import annotations

import functools
import http.server
import json
import pathlib
import socketserver
import sys
import threading

from playwright.sync_api import sync_playwright


ROOT = pathlib.Path(__file__).resolve().parents[2]
UI = ROOT / "ui"
OUT = ROOT / "_ui_shots" / "modal_chrome_standard"

MOCK = r"""
(() => {
  try { sessionStorage.setItem('sessionExpiredDismissed', '1'); } catch (_) {}
  try {
    Object.defineProperty(Document.prototype, 'hidden', { configurable: true, get: () => true });
    Object.defineProperty(Document.prototype, 'visibilityState', { configurable: true, get: () => 'hidden' });
  } catch (_) {}
  const replies = {
    getSettings: {},
    getAccount: {logged_in: true, name: "测试"},
    checkSession: {ok: true},
    listMonitorTasks: {tasks: [], engineRunning: false, engine_alive: false},
    listGrabTasks: {tasks: []},
    grabTicker: {running: false},
    listPassengers: {passengers: []},
    listHistory: {records: []},
    listPresets: {presets: []},
    checkUpdate: {has_new: false}
  };
  window.api = {
    call: (method) => Promise.resolve(replies[method] || {}),
    onPush: () => {}, win: () => Promise.resolve(), top: () => Promise.resolve(false),
    mini: () => Promise.resolve(), miniClose: () => Promise.resolve(),
    miniWin: () => Promise.resolve(),
    sysAppearance: () => Promise.resolve({dark: false, accent: "#008b8b"}),
    onSysAppearance: () => {}, onSysTheme: () => {}, storageInfo: () => Promise.resolve({}),
    storageChoose: () => Promise.resolve({}), migrateLegacyAppearance: () => Promise.resolve({}),
    settingsOpen: () => Promise.resolve()
  };
})();
"""


class QuietHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, fmt: str, *args: object) -> None:
        pass


class LoopbackServer(socketserver.TCPServer):
    allow_reuse_address = True


def read_metrics(page, name: str) -> dict[str, object]:
    page.evaluate("() => { document.querySelector('#modal').scrollTop = 0; }")
    page.wait_for_timeout(80)
    initial = page.evaluate(
        """() => {
          const modal = document.querySelector('#modal');
          const head = modal.querySelector('.modal-head');
          const footer = modal.querySelector('.modal-footer-actions');
          const track = document.querySelector('.modal-scroll-track');
          const indicator = document.querySelector('.modal-scroll-indicator');
          const next = head.nextElementSibling;
          const m = modal.getBoundingClientRect();
          const f = footer.getBoundingClientRect();
          const h = head.getBoundingClientRect();
          const n = next.getBoundingClientRect();
          const style = getComputedStyle(modal);
          const modalStyle = getComputedStyle(modal);
          const headStyle = getComputedStyle(head);
          const appStyle = getComputedStyle(document.querySelector('.app'));
          const rootStyle = getComputedStyle(document.documentElement);
          const primary = document.querySelector('.modal .btn-call');
          const primaryStyle = primary ? getComputedStyle(primary) : null;
          const scrollbarWidth = modal.getBoundingClientRect().width
            - parseFloat(style.borderLeftWidth) - parseFloat(style.borderRightWidth)
            - modal.clientWidth;
          const bgBefore = getComputedStyle(head).backgroundColor;
          document.documentElement.style.setProperty('--float-alpha', '0.01');
          const bgAfter = getComputedStyle(head).backgroundColor;
          document.documentElement.style.removeProperty('--float-alpha');
          const tr = track.getBoundingClientRect();
          const ir = indicator.getBoundingClientRect();
          return {
            scrollable: modal.scrollHeight > modal.clientHeight,
            scrollbarWidth,
            headerGap: Math.max(0, n.top - h.bottom),
            headerOpaque: bgBefore == 'rgb(255, 255, 255)' && bgAfter == bgBefore,
            headerBackdrop: getComputedStyle(head).backdropFilter,
            headerPinned: Math.abs(h.top - m.top) <= 2,
            headerRightAligned: Math.abs(h.right - m.right) <= 1,
            headerTopLeftRadius: headStyle.borderTopLeftRadius,
            headerTopRightRadius: headStyle.borderTopRightRadius,
            headerBottomLeftRadius: headStyle.borderBottomLeftRadius,
            headerBottomRightRadius: headStyle.borderBottomRightRadius,
            modalTopLeftRadius: modalStyle.borderTopLeftRadius,
            modalTopRightRadius: modalStyle.borderTopRightRadius,
            modalBottomLeftRadius: modalStyle.borderBottomLeftRadius,
            modalBottomRightRadius: modalStyle.borderBottomRightRadius,
            appTopLeftRadius: appStyle.borderTopLeftRadius,
            appTopRightRadius: appStyle.borderTopRightRadius,
            appBottomLeftRadius: appStyle.borderBottomLeftRadius,
            appBottomRightRadius: appStyle.borderBottomRightRadius,
            accentSource: document.documentElement.dataset.accentSource,
            accentToken: rootStyle.getPropertyValue('--accent').trim(),
            accentFillToken: rootStyle.getPropertyValue('--accent-fill').trim(),
            primaryButtonBackground: primaryStyle ? primaryStyle.backgroundColor : '',
            footerInitiallyHidden: f.top >= m.bottom - 1,
            closeInHeader: !!head.querySelector('.modal-close'),
            trackVisible: track.classList.contains('visible'),
            indicatorVisible: indicator.classList.contains('visible'),
            trackStartsBelowHeader: tr.top >= h.bottom - 0.5,
            trackAlignedRight: Math.abs(tr.right - m.right) <= 1,
            indicatorInsideTrack: ir.top >= tr.top - 1 && ir.bottom <= tr.bottom + 1,
          };
        }"""
    )
    page.evaluate(
        """() => {
          const modal = document.querySelector('#modal');
          modal.scrollTop = Math.max(0, Math.min(260, modal.scrollHeight - modal.clientHeight - 80));
        }"""
    )
    page.wait_for_timeout(120)
    middle = page.evaluate(
        """() => {
          const modal = document.querySelector('#modal');
          const head = modal.querySelector('.modal-head');
          const footer = modal.querySelector('.modal-footer-actions');
          const track = document.querySelector('.modal-scroll-track');
          const indicator = document.querySelector('.modal-scroll-indicator');
          const m = modal.getBoundingClientRect();
          const h = head.getBoundingClientRect();
          const f = footer.getBoundingClientRect();
          const t = track.getBoundingClientRect();
          const i = indicator.getBoundingClientRect();
          return {
            scrollTop: modal.scrollTop,
            headerPinned: Math.abs(h.top - m.top) <= 2,
            footerHidden: f.top >= m.bottom - 1,
            trackVisible: !!track && track.classList.contains('visible'),
            indicatorVisible: !!document.querySelector('.modal-scroll-indicator.visible'),
            trackStartsBelowHeader: t.top >= h.bottom - 0.5,
            trackAlignedRight: Math.abs(t.right - m.right) <= 1,
            trackStaysInsideModal: t.bottom <= m.bottom + 0.5,
            indicatorInsideTrack: i.top >= t.top - 1 && i.bottom <= t.bottom + 1,
          };
        }"""
    )
    page.screenshot(path=str(OUT / f"{name}-middle.png"))
    drag = {"skipped": not bool(initial["scrollable"]), "worked": False}
    if initial["scrollable"]:
        box = page.locator(".modal-scroll-indicator").bounding_box()
        if box:
            before = float(page.evaluate("() => document.querySelector('#modal').scrollTop"))
            x = box["x"] + box["width"] / 2
            y = box["y"] + min(18, box["height"] / 2)
            page.mouse.move(x, y)
            page.mouse.down()
            page.mouse.move(x, y + 36, steps=5)
            page.mouse.up()
            page.wait_for_timeout(80)
            after = float(page.evaluate("() => document.querySelector('#modal').scrollTop"))
            drag = {"skipped": False, "worked": after > before + 1, "before": before, "after": after}
    page.evaluate(
        """() => {
          const modal = document.querySelector('#modal');
          modal.scrollTop = modal.scrollHeight - modal.clientHeight;
        }"""
    )
    page.wait_for_timeout(100)
    bottom = page.evaluate(
        """() => {
          const modal = document.querySelector('#modal');
          const footer = modal.querySelector('.modal-footer-actions');
          const track = document.querySelector('.modal-scroll-track');
          const indicator = document.querySelector('.modal-scroll-indicator');
          const m = modal.getBoundingClientRect();
          const f = footer.getBoundingClientRect();
          const t = track.getBoundingClientRect();
          const i = indicator.getBoundingClientRect();
          const footerStyle = getComputedStyle(footer);
          return {
            atBottom: modal.scrollTop + modal.clientHeight >= modal.scrollHeight - 1,
            footerVisible: f.top < m.bottom - 1 && f.bottom <= m.bottom + 1 && f.bottom > m.top,
            trackEndsAtFooter: t.bottom <= f.top + 0.5,
            indicatorEndsAboveFooter: i.bottom <= f.top + 0.5,
            footerTopLeftRadius: footerStyle.borderTopLeftRadius,
            footerTopRightRadius: footerStyle.borderTopRightRadius,
            footerBottomLeftRadius: footerStyle.borderBottomLeftRadius,
            footerBottomRightRadius: footerStyle.borderBottomRightRadius,
          };
        }"""
    )
    page.screenshot(path=str(OUT / f"{name}-bottom.png"))
    page.keyboard.press("Escape")
    page.wait_for_timeout(80)
    return {"initial": initial, "middle": middle, "drag": drag, "bottom": bottom}


def main() -> int:
    OUT.mkdir(parents=True, exist_ok=True)
    handler = functools.partial(QuietHandler, directory=str(UI))
    server = LoopbackServer(("127.0.0.1", 0), handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    url = f"http://127.0.0.1:{server.server_address[1]}/index.html"
    results: dict[str, object] = {}
    errors: list[str] = []
    failed: list[str] = []
    try:
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(channel="msedge", headless=True)
            page = browser.new_page(viewport={"width": 1180, "height": 620})
            page.on("pageerror", lambda error: errors.append(str(error)))
            page.add_init_script(MOCK)
            page.goto(url, wait_until="domcontentloaded")
            page.wait_for_timeout(900)
            page.evaluate(
                """async () => {
                  const accent = await import('./components/system-accent.js');
                  accent.applySystemAccent(document.documentElement, '#008b8b', false);
                }"""
            )
            page.evaluate(
                """async () => {
                  const store = await import('./store.js');
                  await import('./pages/grab.js');
                  store.S.pax = Array.from({length: 20}, (_, i) => ({
                    name: '测试乘车人' + i,
                    id_type_code: '1',
                    id_type: '二代身份证',
                    id_no: 'x',
                    mobile: '',
                    type_name: i % 3 === 0 ? '儿童' : '成人',
                  }));
                  store.S._expiredDismissed = true;
                  store.S.page = 'grab';
                  store.renderPage(false);
                }"""
            )
            page.wait_for_timeout(520)
            page.screenshot(path=str(OUT / "main-fixed-blue-with-teal-system-accent.png"))
            dialogs = [
                ("grab", "const m = await import('./pages/grab.js'); await m.openGrabForm();"),
                (
                    "monitor",
                    "const m = await import('./pages/monitor.js'); "
                    "await m.openMonitorTaskForm({name: '测试任务', from: '北京南', to: '上海虹桥', "
                    "trains: ['G1'], dates: ['2027-01-15'], passengers: []});",
                ),
                ("pax", "const m = await import('./pages/pax.js'); await m.openPaxForm();"),
            ]
            for name, opener in dialogs:
                page.evaluate("async () => { " + opener + " }")
                page.locator("#modal .modal-head").wait_for(state="visible", timeout=5000)
                page.wait_for_timeout(420)
                page.screenshot(path=str(OUT / f"{name}-top.png"))
                metrics = read_metrics(page, name)
                results[name] = metrics
                initial = metrics["initial"]
                middle = metrics["middle"]
                drag = metrics["drag"]
                bottom = metrics["bottom"]
                scrollable = bool(initial["scrollable"])
                ok = (
                    bool(initial["headerOpaque"])
                    and initial["headerBackdrop"] == "none"
                    and bool(initial["headerPinned"])
                    and bool(initial["headerRightAligned"])
                    and initial["headerTopLeftRadius"] == "22px"
                    and initial["headerTopRightRadius"] == "22px"
                    and initial["headerBottomLeftRadius"] == "0px"
                    and initial["headerBottomRightRadius"] == "0px"
                    and all(initial[key] == "22px" for key in (
                        "modalTopLeftRadius", "modalTopRightRadius",
                        "modalBottomLeftRadius", "modalBottomRightRadius",
                        "appTopLeftRadius", "appTopRightRadius",
                        "appBottomLeftRadius", "appBottomRightRadius",
                    ))
                    and bool(initial["closeInHeader"])
                    and initial["accentSource"] == "fixed"
                    and initial["accentToken"] == "#007aff"
                    and initial["accentFillToken"] == "#0070ea"
                    and initial["primaryButtonBackground"] == "rgb(0, 112, 234)"
                    and float(initial["headerGap"]) <= 8
                    and abs(float(initial["scrollbarWidth"])) <= 0.5
                    and bool(middle["headerPinned"])
                    and (
                        (
                            bool(middle["footerHidden"])
                            and bool(middle["trackVisible"])
                            and bool(middle["indicatorVisible"])
                            and bool(middle["trackStartsBelowHeader"])
                            and bool(middle["trackAlignedRight"])
                            and bool(middle["trackStaysInsideModal"])
                            and bool(middle["indicatorInsideTrack"])
                            and bool(initial["footerInitiallyHidden"])
                            and bool(initial["trackVisible"])
                            and bool(initial["indicatorVisible"])
                            and bool(initial["trackStartsBelowHeader"])
                            and bool(initial["trackAlignedRight"])
                            and bool(initial["indicatorInsideTrack"])
                        )
                        if scrollable
                        else (
                            not bool(initial["footerInitiallyHidden"])
                            and not bool(initial["trackVisible"])
                            and not bool(initial["indicatorVisible"])
                            and not bool(middle["footerHidden"])
                        )
                    )
                    and bool(bottom["atBottom"])
                    and bool(bottom["footerVisible"])
                    and bool(bottom["trackEndsAtFooter"])
                    and bool(bottom["indicatorEndsAboveFooter"])
                    and bottom["footerTopLeftRadius"] == "0px"
                    and bottom["footerTopRightRadius"] == "0px"
                    and bottom["footerBottomLeftRadius"] == "22px"
                    and bottom["footerBottomRightRadius"] == "22px"
                    and (not scrollable or bool(drag["worked"]))
                )
                if not ok:
                    failed.append(name)
            browser.close()
    finally:
        server.shutdown()
        server.server_close()
    if errors:
        failed.append("renderer-errors")
    print(json.dumps({"passed": not failed, "failed": failed, "errors": errors, "results": results}, ensure_ascii=False, indent=2))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
