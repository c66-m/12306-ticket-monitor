"""Real Electron renderer audit over the Chromium debugging port.

Usage:
  python ui/tests/renderer-audit.py [--cdp http://127.0.0.1:9222]

The script injects only renderer state for deterministic screenshots and
checks; it never writes backend task/settings data.
"""

from __future__ import annotations

import argparse
import base64
import json
import os
import sys
from pathlib import Path

from playwright.sync_api import sync_playwright


ROOT = Path(__file__).resolve().parents[2]
FIXTURE = json.loads((ROOT / "ui/tests/fixtures/ui-state.json").read_text(encoding="utf-8"))


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--cdp", default=os.environ.get("CDP_URL", "http://127.0.0.1:9222"))
    parser.add_argument("--out", default=str(ROOT / "_ui_shots" / "apple_rebuild_v3"))
    args = parser.parse_args()
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)

    failures: list[str] = []
    results: dict[str, object] = {}

    def check(name: str, ok: bool, detail: object = None) -> None:
        results[name] = detail if detail is not None else ok
        print(("PASS" if ok else "FAIL") + " | " + name + ((" | " + json.dumps(detail, ensure_ascii=False)) if detail is not None else ""))
        if not ok:
            failures.append(name)

    with sync_playwright() as p:
        browser = p.chromium.connect_over_cdp(args.cdp)
        context = browser.contexts[0]
        page = next((x for x in context.pages if x.url.endswith("/index.html")), None)
        if page is None:
            raise RuntimeError("主窗口 index.html 未出现在 CDP 页面列表中")

        ax = context.new_cdp_session(page)
        ax.send("Page.enable")
        ax.send("DOM.enable")
        ax.send("Accessibility.enable")

        def shot(filename: str) -> None:
            if os.environ.get("UI_AUDIT_SKIP_SHOTS") == "1":
                return
            frame = ax.send("Page.captureScreenshot", {"format": "png", "fromSurface": True})
            (out / filename).write_bytes(base64.b64decode(frame["data"]))

        def ax_info(selector: str) -> dict[str, object]:
            root_node = ax.send("DOM.getDocument", {"depth": 0})["root"]["nodeId"]
            node_id = ax.send("DOM.querySelector", {"nodeId": root_node, "selector": selector})["nodeId"]
            if not node_id:
                raise RuntimeError("AX target not found: " + selector)
            nodes = ax.send(
                "Accessibility.getPartialAXTree",
                {"nodeId": node_id, "fetchRelatives": False},
            ).get("nodes", [])
            node = next((n for n in nodes if not n.get("ignored", False)), nodes[0] if nodes else {})
            return {
                "role": (node.get("role") or {}).get("value", ""),
                "name": (node.get("name") or {}).get("value", ""),
                "ignored": bool(node.get("ignored", False)),
            }

        errors: list[str] = []
        page.on("pageerror", lambda e: errors.append("PAGEERROR: " + str(e)))
        page.on("console", lambda m: errors.append("CONSOLE: " + m.text) if m.type == "error" else None)

        # The audit injects a deterministic fixture and must not race the real
        # session watchdog or the background grab poller. Suppress those timers
        # in the renderer and remember "later" for any one-shot backend push.
        page.add_init_script(
            """(() => {
              try { sessionStorage.setItem('sessionExpiredDismissed', '1'); } catch (e) {}
              try {
                Object.defineProperty(Document.prototype, 'hidden', {
                  configurable: true,
                  get() { return true; }
                });
                Object.defineProperty(Document.prototype, 'visibilityState', {
                  configurable: true,
                  get() { return 'hidden'; }
                });
              } catch (e) {}
            })();"""
        )

        def wait_initial_refresh() -> None:
            page.wait_for_function(
                """() => {
                  const b = document.querySelector('.session-chip .meta b');
                  return !!b && b.textContent.trim() !== '加载中…';
                }""",
                timeout=30000,
            )

        page.set_viewport_size({"width": 1180, "height": 720})
        page.reload(wait_until="domcontentloaded")
        wait_initial_refresh()
        page.wait_for_timeout(250)
        page.evaluate(
            """(f) => {
              localStorage.removeItem('x12306.appear');
            }""",
            FIXTURE,
        )
        page.reload(wait_until="domcontentloaded")
        wait_initial_refresh()
        page.wait_for_timeout(250)
        page.evaluate(
            """async (f) => {
              const st = await import('./store.js');
              const S = st.S;
              S.grabBusy = true; S.monitorBusy = true; S.engineRunning = true;
              S.monitor = f.tasks; S.grab = f.grab; S.pax = f.pax; S.paxStamp = 'p1';
              S.history = f.history; S.problems = f.problems; S.settings = f.settings;
              S.settingsStamp = 's1'; S.session = {ok: true};
              S.account = {logged_in: true, name: '张小明'}; S.trainRes = f.trainRes;
              // Keep the real backend watchdog from replacing deterministic
              // test dialogs with an asynchronous session-expired modal.
              S._expiredDismissed = true;
              window.__st = st; window.__fixture = f;
              document.documentElement.dataset.theme = 'light';
            }""",
            FIXTURE,
        )

        def render(name: str, wait_ms: int = 260) -> None:
            page.evaluate(
                """async (name) => {
                  const st = window.__st, S = st.S;
                  S.page = name;
                  document.querySelectorAll('.nav-item').forEach((x) => {
                    const on = x.dataset.page === name;
                    x.classList.toggle('active', on);
                    if (on) x.setAttribute('aria-current', 'page'); else x.removeAttribute('aria-current');
                  });
                  st.renderPage(false);
                  const ss = await import('./components/session.js');
                  ss.renderSessionCard();
                }""",
                name,
            )
            page.wait_for_timeout(wait_ms)

        def apply_theme(dark: bool) -> None:
            page.evaluate(
                """async (dark) => {
                  const a = await import('./components/system-accent.js');
                  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
                  // The rebuilt neutral-white glass keeps the light accent palette
                  // even when Windows is in dark mode.
                  a.applySystemAccent(document.documentElement, '', false);
                }""",
                dark,
            )
            # Color transitions are intentional (150ms). Wait for the theme
            # switch to settle before measuring its final contrast or taking a
            # deterministic screenshot.
            page.wait_for_timeout(260)

        apply_theme(False)
        render("grab")
        log_audit = page.evaluate(
            """() => {
              const bar = document.querySelector('.logbar');
              const logs = document.querySelector('#logs');
              const toggle = document.querySelector('#btnToggleLog');
              return {
                collapsed: bar.classList.contains('collapsed'),
                expanded: toggle.getAttribute('aria-expanded'),
                logsDisplay: getComputedStyle(logs).display,
                height: Math.round(bar.getBoundingClientRect().height),
                contentHeight: Math.round(document.querySelector('#content').getBoundingClientRect().height)
              };
            }"""
        )
        page.locator("#btnToggleLog").click()
        page.wait_for_timeout(120)
        log_open = page.evaluate(
            """() => {
              const bar = document.querySelector('.logbar');
              const logs = document.querySelector('#logs');
              return {
                collapsed: bar.classList.contains('collapsed'),
                expanded: document.querySelector('#btnToggleLog').getAttribute('aria-expanded'),
                logsDisplay: getComputedStyle(logs).display,
                height: Math.round(bar.getBoundingClientRect().height)
              };
            }"""
        )
        check(
            "layout.logbar_default_collapsed_and_keyboard_toggle",
            log_audit["collapsed"]
            and log_audit["expanded"] == "false"
            and log_audit["logsDisplay"] == "none"
            and log_audit["height"] <= 64
            and not log_open["collapsed"]
            and log_open["expanded"] == "true"
            and log_open["logsDisplay"] != "none"
            and log_open["height"] >= log_audit["height"] + 90,
            {"collapsed": log_audit, "open": log_open},
        )
        page.locator("#btnToggleLog").click()
        page.wait_for_timeout(100)
        # A real window-focus event re-reads the host's dark-mode preference.
        # Re-apply the deterministic light test appearance after the clicks.
        apply_theme(False)
        contrast_light = page.evaluate(
            """() => {
              const parse = (s) => (s.match(/[\\d.]+/g) || []).slice(0, 3).map(Number);
              const lum = (c) => {
                const v = c.map((x) => x / 255).map((x) => x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4);
                return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2];
              };
              const ratio = (a, b) => {
                const x = lum(parse(a)), y = lum(parse(b));
                return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
              };
              const opacityChain = (el) => {
                let n = 1;
                for (let x = el; x; x = x.parentElement) n *= Number(getComputedStyle(x).opacity || 1);
                return n;
              };
              const probe = document.createElement('span');
              probe.style.color = 'var(--label-2)';
              document.querySelector('.topbar').appendChild(probe);
              const glassColor = getComputedStyle(probe).color;
              probe.remove();
              probe.style.color = 'var(--label-2)';
              document.querySelector('.main').appendChild(probe);
              const contentColor = getComputedStyle(probe).color;
              probe.remove();
              const active = document.querySelector('.nav-item.active');
              const activeText = active.querySelector('.tx');
              const textColor = getComputedStyle(activeText).color;
              const bgColor = getComputedStyle(active).backgroundColor;
              const refs = [
                document.querySelector('.session-chip .meta i'),
                document.querySelector('.brand .name small'),
                document.querySelector('.nav-label')
              ];
              return {
                glassColor, contentColor, textColor, bgColor,
                glassMatches: refs.map((el) => getComputedStyle(el).color),
                opacity: Math.min(...refs.map(opacityChain), opacityChain(activeText)),
                activeRatio: ratio(textColor, bgColor),
                bgAlpha: bgColor.startsWith('rgba') ? parseFloat((bgColor.match(/[\\d.]+$/) || [1])[0]) : 1
              };
            }"""
        )
        check(
            "contrast.light_frosted_panel_and_selected_state",
            contrast_light["glassColor"] == "rgb(48, 48, 52)"
            and contrast_light["contentColor"] == "rgb(48, 48, 52)"
            and all(x == contrast_light["glassColor"] for x in contrast_light["glassMatches"])
            and contrast_light["opacity"] == 1
            and contrast_light["activeRatio"] >= 5.5
            and contrast_light["bgAlpha"] == 1,
            contrast_light,
        )
        page.mouse.move(1172, 710)
        shot("01_1180_grab_light.png")

        materials = page.evaluate(
            """() => {
              const css = (sel) => {
                const s = getComputedStyle(document.querySelector(sel));
                return {bg: s.backgroundColor, image: s.backgroundImage, blur: s.backdropFilter || s.webkitBackdropFilter};
              };
              return {main: css('.main'), card: css('.grab-card'), log: css('.logbar'), top: css('.topbar'), side: css('.sidebar')};
            }"""
        )
        check(
            "materials.content_direct_transparency_and_floating_frost",
            "blur(30px)" in materials["main"]["blur"]
            and materials["main"]["bg"].startswith("rgba(")
            and materials["main"]["image"] != "none"
            and "blur(30px)" in materials["card"]["blur"]
            and materials["card"]["bg"].startswith("rgba(")
            and "blur(30px)" in materials["log"]["blur"]
            and materials["log"]["bg"].startswith("rgba(")
            and "blur(30px)" in materials["top"]["blur"]
            and "blur(30px)" in materials["side"]["blur"],
            materials,
        )
        whiteglass = page.evaluate(
            """() => {
              const neutral = (value) => (value.match(/rgba?\\([^)]+\\)/g) || []).every((part) => {
                const n = (part.match(/[\\d.]+/g) || []).map(Number);
                return n.length >= 3 && n[0] === n[1] && n[1] === n[2];
              });
              const css = (sel) => getComputedStyle(document.querySelector(sel));
              const surfaces = ['.main', '.card', '.logbar', '.topbar', '.sidebar'];
              return {
                glassRgb: getComputedStyle(document.documentElement).getPropertyValue('--glass-rgb').trim(),
                surfaces: surfaces.map((sel) => ({sel, bg: css(sel).backgroundColor, image: css(sel).backgroundImage})),
                allNeutral: surfaces.every((sel) => neutral(css(sel).backgroundImage))
              };
            }"""
        )
        check(
            "materials.neutral_transparent_white_glass",
            whiteglass["glassRgb"] == "255, 255, 255"
            and whiteglass["allNeutral"]
            and all(x["bg"].startswith("rgba(") for x in whiteglass["surfaces"]),
            whiteglass,
        )
        check(
            "materials.floating_glass",
            materials["top"]["blur"] != "none" and materials["side"]["blur"] != "none",
            {"top": materials["top"]["blur"], "side": materials["side"]["blur"]},
        )

        page.locator('.nav-item[data-page="monitor"]').click()
        page.wait_for_function(
            """() => {
              const el = document.querySelector('.page');
              return !!el && el.classList.contains('page-in') &&
                getComputedStyle(el).animationName === 'page-draw-in';
            }""",
            timeout=2000,
        )
        page_anim = page.evaluate(
            """() => {
              const el = document.querySelector('.page');
              return {cls: el && el.className, name: el ? getComputedStyle(el).animationName : ''};
            }"""
        )
        check("motion.page_in_really_runs", bool(page_anim["cls"] and "page-in" in page_anim["cls"] and page_anim["name"] == "page-draw-in"), page_anim)
        sidebar_motion = page.evaluate(
            """() => {
              const previousIcon = document.querySelector(
                '.side-nav .nav-item[data-page="monitor"] .ui-icon');
              const nextButton = document.querySelector(
                '.side-nav .nav-item[data-page="history"]');
              const nextIcon = nextButton.querySelector('.ui-icon');
              nextButton.click();
              const animations = [...previousIcon.getAnimations(), ...nextIcon.getAnimations()];
              const scaleAnimations = animations
                .filter((a) => String(a.transitionProperty || '') === 'scale');
              const transitions = scaleAnimations
                .map((a) => ({
                  duration: a.effect.getTiming().duration,
                  easing: a.effect.getTiming().easing,
                }));
              const previousStart = getComputedStyle(previousIcon).scale;
              const nextStart = getComputedStyle(nextIcon).scale;
              // Off-screen Electron can throttle CSS transition timelines. Finish
              // the real transitions explicitly to inspect their deterministic
              // selected and unselected end states.
              scaleAnimations.forEach((a) => a.finish());
              return {
                activePage: document.querySelector('.side-nav .nav-item.active')?.dataset.page,
                previousStart,
                nextStart,
                previousEnd: getComputedStyle(previousIcon).scale,
                nextEnd: getComputedStyle(nextIcon).scale,
                transitions,
              };
            }"""
        )
        page.wait_for_timeout(460)
        sidebar_settled = page.evaluate(
            """() => {
              const oldPage = document.querySelector('.page');
              const activeButton = document.querySelector('.side-nav .nav-item.active');
              activeButton.click();
              const previousIcon = document.querySelector(
                '.side-nav .nav-item[data-page="monitor"] .ui-icon');
              const selectedIcon = activeButton.querySelector('.ui-icon');
              const iconHost = activeButton.querySelector('.ic');
              const iconHostStyle = getComputedStyle(iconHost);
              const selectedStyle = getComputedStyle(selectedIcon);
              return {
                samePageNodeOnRepeat: oldPage === document.querySelector('.page'),
                activePage: activeButton.dataset.page,
                previousScale: Number.parseFloat(getComputedStyle(previousIcon).scale || '0'),
                selectedScale: Number.parseFloat(selectedStyle.scale || '0'),
                selectedScaleDuration: selectedStyle.transitionDuration,
                iconBackground: iconHostStyle.backgroundColor,
                iconBoxShadow: iconHostStyle.boxShadow,
                iconRadius: iconHostStyle.borderRadius,
              };
            }"""
        )
        check(
            "motion.sidebar_active_grows_and_previous_shrinks",
            sidebar_motion["activePage"] == "history"
            and len(sidebar_motion["transitions"]) >= 1
            and any(t["duration"] == 420 for t in sidebar_motion["transitions"])
            and all(0 < t["duration"] <= 420 for t in sidebar_motion["transitions"])
            and abs(float(sidebar_motion["previousEnd"] or "0") - 1) < 0.002
            and abs(float(sidebar_motion["nextEnd"] or "0") - 1.16) < 0.002
            and sidebar_settled["samePageNodeOnRepeat"]
            and sidebar_settled["activePage"] == "history"
            and abs(sidebar_settled["previousScale"] - 1) < 0.002
            and abs(sidebar_settled["selectedScale"] - 1.16) < 0.002
            and "0.42s" in sidebar_settled["selectedScaleDuration"],
            {"start": sidebar_motion, "settled": sidebar_settled},
        )
        check(
            "navigation.active_icon_has_no_circle_background",
            sidebar_settled["iconBackground"] == "rgba(0, 0, 0, 0)"
            and sidebar_settled["iconBoxShadow"] == "none"
            and sidebar_settled["iconRadius"] == "0px",
            sidebar_settled,
        )
        # The following layout checks operate on the monitor page.
        page.locator('.nav-item[data-page="monitor"]').click()
        page.wait_for_timeout(460)
        long_press = page.evaluate(
            """async () => {
              const host = document.createElement('button');
              host.className = 'btn';
              host.style.cssText = 'position:fixed;left:12px;top:80px;z-index:9999';
              const symbol = document.createElement('span');
              symbol.className = 'ui-icon';
              symbol.style.transform = 'rotate(180deg)';
              host.append(symbol);
              document.body.append(host);
              const fire = (type) => host.dispatchEvent(new PointerEvent(type, {
                bubbles: true, button: 0, pointerId: 991, isPrimary: true
              }));
              fire('pointerdown');
              let press = null;
              for (let i = 0; i < 30 && !(press = symbol.getAnimations().find((a) => a.id === 'm-press-down')); i++) {
                await new Promise((r) => requestAnimationFrame(r));
              }
              // Off-screen Electron can throttle the animation timeline. Finish
              // the real CSS animation explicitly so this deterministic audit
              // measures its held keyframe instead of wall-clock frame timing.
              if (press) press.finish();
              await new Promise((r) => requestAnimationFrame(r));
              const held = getComputedStyle(symbol);
              const mid = {
                scale: held.scale, filter: held.filter, transform: held.transform,
                down: symbol.getAnimations().some((a) => a.id === 'm-press-down')
              };
              fire('pointerup');
              let release = null;
              for (let i = 0; i < 30 && !(release = symbol.getAnimations().find(
                (a) => a.id === 'm-press-release')); i++) {
                await new Promise((r) => requestAnimationFrame(r));
              }
              if (release) release.finish();
              await new Promise((r) => requestAnimationFrame(r));
              const settled = getComputedStyle(symbol);
              const end = {
                scale: settled.scale, filter: settled.filter, transform: settled.transform,
                animations: symbol.getAnimations().length
              };
              host.remove();
              return {mid, end};
            }"""
        )
        check(
            "motion.long_press_release_and_transform_compose",
            long_press["mid"]["scale"] == "0.9"
            and long_press["mid"]["filter"] == "none"
            and long_press["mid"]["transform"].startswith("matrix(-1")
            and long_press["mid"]["down"]
            and long_press["end"]["scale"] == "none"
            and long_press["end"]["filter"] == "none"
            and long_press["end"]["transform"].startswith("matrix(-1")
            and long_press["end"]["animations"] == 0,
            long_press,
        )
        apply_theme(False)
        trip_layout = page.evaluate(
            """() => {
              const box = (sel) => {
                const el = document.querySelector(sel);
                const r = el.getBoundingClientRect();
                return {
                  width: Math.round(r.width * 10) / 10,
                  clientWidth: el.clientWidth,
                  scrollWidth: el.scrollWidth,
                  text: (el.value || el.textContent || '').trim()
                };
              };
              return {
                card: box('#mResultCard'),
                from: box('#mResultCard [data-st="qf"] input'),
                to: box('#mResultCard [data-st="qt"] input'),
                date: box('#mResultCard #mQDate'),
                go: box('#mResultCard #mQGo'),
                rows: document.querySelectorAll('#mResultCard .trip-bar > div').length
              };
            }"""
        )
        check(
            "responsive.monitor_trip_bar_readable_at_1180",
            trip_layout["rows"] == 2
            and trip_layout["from"]["width"] >= 110
            and trip_layout["to"]["width"] >= 110
            and trip_layout["from"]["clientWidth"] >= trip_layout["from"]["scrollWidth"]
            and trip_layout["to"]["clientWidth"] >= trip_layout["to"]["scrollWidth"]
            and trip_layout["date"]["width"] >= 100
            and trip_layout["go"]["width"] >= 78
            and trip_layout["go"]["text"] == "查询",
            trip_layout,
        )
        qf_ax = ax_info('#mResultCard #station-input-qf')
        qt_ax = ax_info('#mResultCard #station-input-qt')
        check(
            "a11y.monitor_station_ax_names",
            qf_ax["role"] == "combobox"
            and qf_ax["name"] == "出发站"
            and qt_ax["role"] == "combobox"
            and qt_ax["name"] == "到达站",
            {"from": qf_ax, "to": qt_ax},
        )
        page.mouse.move(1172, 710)
        shot("02_1180_monitor_light.png")

        menu_audit = page.evaluate(
            """async () => {
              const row = document.querySelector('.task');
              row.focus();
              row.dispatchEvent(new KeyboardEvent('keydown', {key: 'F10', shiftKey: true, bubbles: true, cancelable: true}));
              await new Promise((r) => setTimeout(r, 40));
              const dd = document.querySelector('#dd');
              const items = [...dd.querySelectorAll('[role="menuitem"]')];
              const first = document.activeElement && document.activeElement.dataset.i;
              document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {key: 'ArrowDown', bubbles: true, cancelable: true}));
              const second = document.activeElement && document.activeElement.dataset.i;
              document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true, cancelable: true}));
              await new Promise((r) => setTimeout(r, 20));
              return {
                role: dd.getAttribute('role'), hidden: dd.classList.contains('hidden'),
                tags: items.map((x) => x.tagName), first, second,
                focusReturned: document.activeElement === row,
                more: !!row.querySelector('.tk-more')
              };
            }"""
        )
        check(
            "keyboard.task_menu",
            menu_audit["role"] == "menu"
            and menu_audit["tags"]
            and all(x == "BUTTON" for x in menu_audit["tags"])
            and menu_audit["first"] == "0"
            and menu_audit["second"] == "1"
            and menu_audit["hidden"]
            and menu_audit["focusReturned"]
            and menu_audit["more"],
            menu_audit,
        )

        page.locator("#globalSearch").fill("北京")
        page.wait_for_timeout(650)
        page.locator("#globalSearch").press("ArrowDown")
        search_audit = page.evaluate(
            """() => {
              const input = document.querySelector('#globalSearch');
              const dd = document.querySelector('#searchDD');
              const selected = dd.querySelector('[role="option"][aria-selected="true"]');
              return {
                role: dd.getAttribute('role'),
                expanded: input.getAttribute('aria-expanded'),
                active: input.getAttribute('aria-activedescendant'),
                selected: selected && selected.id,
                options: dd.querySelectorAll('[role="option"]').length
              };
            }"""
        )
        page.locator("#globalSearch").press("Escape")
        search_closed = page.evaluate(
            "() => document.querySelector('#globalSearch').getAttribute('aria-expanded') === 'false' && document.querySelector('#searchDD').classList.contains('hidden')"
        )
        check(
            "keyboard.global_search_combobox",
            search_audit["role"] == "listbox"
            and search_audit["expanded"] == "true"
            and search_audit["options"] > 0
            and search_audit["active"]
            and search_audit["active"] == search_audit["selected"]
            and search_closed,
            {**search_audit, "closed": search_closed},
        )

        page.locator("#mNew").click()
        page.wait_for_timeout(320)
        station_input = page.locator('#modal [data-st="from"] input')
        station_input.fill("北京")
        page.wait_for_timeout(650)
        station_input.press("ArrowDown")
        station_before = page.evaluate(
            """() => {
              const input = document.querySelector('#modal [data-st="from"] input');
              const dd = document.querySelector('#modal [data-st="from"] .station-dd');
              const active = input.getAttribute('aria-activedescendant');
              return {
                role: input.getAttribute('role'),
                listRole: dd.getAttribute('role'),
                expanded: input.getAttribute('aria-expanded'),
                active,
                selectedId: dd.querySelector('[role="option"][aria-selected="true"]')?.id,
                options: dd.querySelectorAll('[role="option"]').length
              };
            }"""
        )
        station_input.press("Enter")
        station_after = page.evaluate(
            """() => {
              const input = document.querySelector('#modal [data-st="from"] input');
              return {value: input.value, expanded: input.getAttribute('aria-expanded')};
            }"""
        )
        check(
            "keyboard.station_combobox_and_commit",
            station_before["role"] == "combobox"
            and station_before["listRole"] == "listbox"
            and station_before["expanded"] == "true"
            and station_before["options"] > 0
            and station_before["active"]
            and station_before["active"] == station_before["selectedId"]
            and station_after["expanded"] == "false"
            and station_after["value"].startswith("北京"),
            {"before": station_before, "after": station_after},
        )
        page.locator("#modal [data-modal-close]").click()
        page.wait_for_timeout(120)

        page.locator("#sessionChip").click()
        page.wait_for_timeout(140)
        modal = page.evaluate(
            """() => {
              const m = document.querySelector('#modal');
              const h = m.querySelector('h3');
              const close = m.querySelector('[data-modal-close]');
              const active = document.activeElement;
              return {
                role: m.getAttribute('role'),
                labelled: m.getAttribute('aria-labelledby'),
                title: h && h.textContent,
                described: m.getAttribute('aria-describedby'),
                closeVisible: !!close && close.getBoundingClientRect().width > 0,
                focusInside: m.contains(active),
                inert: document.querySelector('#appShell').inert,
                closeButtons: [...m.querySelectorAll('.form-actions button')].map((x) => x.textContent.trim())
              };
            }"""
        )
        check(
            "modal.real_account_dialog",
            modal["role"] == "dialog"
            and modal["title"] == "账号"
            and modal["labelled"]
            and modal["described"]
            and modal["closeVisible"]
            and modal["focusInside"]
            and modal["inert"]
            and len(modal["closeButtons"]) >= 2,
            modal,
        )
        shot("03_account_modal.png")
        page.keyboard.press("Escape")
        page.wait_for_timeout(80)
        check(
            "modal.escape_and_focus_restore",
            page.evaluate("() => document.querySelector('#overlay').classList.contains('hidden') && document.activeElement === document.querySelector('#sessionChip')"),
        )
        page.evaluate("() => document.activeElement && document.activeElement.blur && document.activeElement.blur()")

        def modal_form_names() -> dict[str, object]:
            return page.evaluate(
                """() => {
                  const textOf = (ids) => ids.split(/\\s+/).filter(Boolean)
                    .map((id) => document.getElementById(id)?.textContent || '').join(' ').trim();
                  const controls = [...document.querySelectorAll(
                    '#modal input:not([type="hidden"]):not([type="file"]), #modal select, #modal textarea'
                  )];
                  const unnamed = controls.map((el) => {
                    const ariaLabel = (el.getAttribute('aria-label') || '').trim();
                    const labelledBy = textOf(el.getAttribute('aria-labelledby') || '');
                    const labels = [...(el.labels || [])].map((x) => x.textContent || '').join(' ').trim();
                    const name = ariaLabel || labelledBy || labels;
                    return name ? null : {
                      id: el.id,
                      tag: el.tagName,
                      type: el.getAttribute('type') || '',
                      cls: String(el.className || '').slice(0, 50)
                    };
                  }).filter(Boolean);
                  return {count: controls.length, unnamed};
                }"""
            )

        # Every form control must expose a programmatic name. This opens each
        # real modal path instead of only checking source strings.
        render("grab")
        page.locator("#gNew").click()
        page.locator("#gName").wait_for(state="visible", timeout=8000)
        page.wait_for_timeout(260)
        shot("11_grab_form_light.png")
        grab_layout = page.evaluate(
            """() => {
              const r = (el) => el.getBoundingClientRect();
              const modal = r(document.querySelector('#modal'));
              const title = r(document.querySelector('#modal h3'));
              const actions = r(document.querySelector('.grab-actions'));
              const close = r(document.querySelector('.modal-close'));
              const stored = r(document.querySelector('#gStored'));
              const overlap = !(stored.right <= close.left || stored.left >= close.right || stored.bottom <= close.top || stored.top >= close.bottom);
              return {
                titleVisible: title.top >= modal.top - 1 && title.bottom <= modal.bottom + 1,
                actionsHiddenAtTop: actions.top >= modal.bottom - 1,
                closeOverlapsStored: overlap,
                scrollTop: document.querySelector('#modal').scrollTop
              };
            }"""
        )
        grab_names = modal_form_names()
        check(
            "a11y.grab_form_accessible_names",
            grab_names["count"] >= 16 and len(grab_names["unnamed"]) == 0,
            grab_names,
        )
        grab_poll = page.evaluate(
            """() => {
              const input = document.querySelector('#gPoll');
              return {
                value: input?.value || '',
                min: input?.min || '',
                max: input?.max || '',
                step: input?.step || '',
                label: [...(input?.labels || [])].map((x) => x.textContent.trim()).join(' '),
              };
            }"""
        )
        check(
            "grab.form_uses_fast_safe_poll_default",
            grab_poll == {
                "value": "1",
                "min": "1",
                "max": "60",
                "step": "0.5",
                "label": "轮询间隔（1–60 秒）",
            },
            grab_poll,
        )
        grab_pax_group_ax = ax_info("#modal #gPax")
        grab_mid_ax = ax_info("#modal #station-input-gmid")
        check(
            "a11y.grab_group_and_descriptive_station_ax",
            grab_pax_group_ax["role"] == "group"
            and grab_pax_group_ax["name"] == "乘车人"
            and grab_mid_ax["role"] == "combobox"
            and grab_mid_ax["name"] == "指定中转站（可选，留空由官方推荐）",
            {"passengers": grab_pax_group_ax, "transfer": grab_mid_ax},
        )

        # Stored tasks fill the same form rather than opening a second editor.
        page.locator("#gStored").click()
        page.locator(".stored-picker-overlay").wait_for(state="visible", timeout=5000)
        stored_fill = page.evaluate(
            """() => ({
              directFillLabels: [...document.querySelectorAll('.stored-picker .stored-fill')]
                .map((el) => el.textContent.trim())
            })"""
        )
        page.locator(".stored-picker [data-stored-task]").first.click()
        page.wait_for_timeout(120)
        stored_applied = page.evaluate(
            """() => ({
              from: document.querySelector('#station-input-gfrom')?.value || '',
              to: document.querySelector('#station-input-gto')?.value || '',
              date: document.querySelector('#gDate')?.value || '',
              start: document.querySelector('#gStart')?.value || '',
              querySelected: document.querySelector('#grab-tab-query')?.getAttribute('aria-selected'),
              resultSections: document.querySelectorAll('.grab-result-section').length,
              layers: document.querySelectorAll('.stored-picker-overlay').length
            })"""
        )
        check(
            "grab.stored_task_fills_current_form",
            stored_fill["directFillLabels"] == ["直接填入"]
            and stored_applied == {
                "from": "北京南",
                "to": "上海虹桥",
                "date": "2027-01-15",
                "start": "2026-12-17T08:00",
                "querySelected": "true",
                "resultSections": 2,
                "layers": 0,
            },
            {"labels": stored_fill, "applied": stored_applied},
        )

        # One query must load both direct and transfer results at the same time.
        # Direct stays above transfer, without a separate result-kind switch.
        page.locator("#gQuery").click()
        page.wait_for_function(
            """() => document.querySelector('#gDirectCount')?.textContent.trim() === '2'
                     && document.querySelector('#gTransferCount')?.textContent.trim() === '1'""",
            timeout=8000,
        )
        page.wait_for_timeout(180)
        combined_results = page.evaluate(
            """() => ({
              resultTabs: document.querySelectorAll('.result-tab').length,
              sections: [...document.querySelectorAll('.grab-result-section')].map((x) => {
                const r = x.getBoundingClientRect();
                return {
                  title: x.querySelector('.grab-result-head b')?.textContent.trim() || '',
                  top: r.top,
                  bottom: r.bottom,
                  visible: r.width > 0 && r.height > 0 && getComputedStyle(x).display !== 'none'
                };
              }),
              directKind: document.querySelector('#gQResult .route-kind.direct')?.textContent.trim(),
              directRoute: document.querySelector('#gQResult .train-route')?.textContent.trim(),
              directKinds: [...document.querySelectorAll('#gQResult .mt-train .route-kind')]
                .map((x) => x.textContent.trim()),
              transferKind: document.querySelector('#gTResult .route-kind.transfer')?.textContent.trim(),
              transferKinds: [...document.querySelectorAll('#gTResult .transfer-item .route-kind.transfer')]
                .map((x) => x.textContent.trim()),
              transferRoute: document.querySelector('#gTResult .transfer-head b')?.textContent.trim(),
              legs: [...document.querySelectorAll('#gTResult .transfer-leg-route')]
                .map((x) => x.textContent.trim()),
              wait: document.querySelector('#gTResult .transfer-wait')?.textContent.replace(/\\s+/g, ' ').trim() || '',
              hasOldTopTab: !!document.querySelector('#grab-tab-transfer')
            })"""
        )
        shot("11a_grab_combined_direct_light.png")
        shot("11b_grab_combined_transfer_light.png")
        check(
            "grab.combined_query_stacks_direct_above_transfer",
            combined_results["resultTabs"] == 0
            and len(combined_results["sections"]) == 2
            and combined_results["sections"][0]["title"] == "直达车次"
            and combined_results["sections"][1]["title"] == "中转换乘"
            and all(section["visible"] for section in combined_results["sections"])
            and combined_results["sections"][0]["bottom"] <= combined_results["sections"][1]["top"]
            and combined_results["directKind"] == "直达"
            and combined_results["directRoute"] == "北京南 → 上海虹桥 · 全程 4小时28分"
            and combined_results["directKinds"] == ["直达", "直达"]
            and combined_results["transferKind"] == "中转"
            and combined_results["transferKinds"]
            and all(kind == "中转" for kind in combined_results["transferKinds"])
            and combined_results["transferRoute"] == "北京南 → 上海虹桥"
            and combined_results["legs"] == ["北京南 → 济南西", "济南西 → 上海虹桥"]
            and "中间停靠" in combined_results["wait"]
            and "济南西" in combined_results["wait"]
            and "等待换乘 42分钟" in combined_results["wait"]
            and not combined_results["hasOldTopTab"],
            combined_results,
        )
        page.evaluate(
            """() => {
              const modal = document.querySelector('#modal');
              const max = Math.max(0, modal.scrollHeight - modal.clientHeight);
              modal.scrollTop = Math.min(260, Math.max(0, max - 80));
            }"""
        )
        page.wait_for_timeout(160)
        sticky_header = page.evaluate(
            """() => {
              const modal = document.querySelector('#modal');
              const head = document.querySelector('.modal-head');
              const close = document.querySelector('.modal-head .modal-close');
              const footer = document.querySelector('.modal-footer-actions');
              const next = head.nextElementSibling;
              const m = modal.getBoundingClientRect();
              const h = head.getBoundingClientRect();
              const c = close.getBoundingClientRect();
              const f = footer.getBoundingClientRect();
              const n = next.getBoundingClientRect();
              const space = getComputedStyle(modal);
              const scrollbarWidth = modal.getBoundingClientRect().width
                - parseFloat(space.borderLeftWidth) - parseFloat(space.borderRightWidth)
                - modal.clientWidth;
              const bgBefore = getComputedStyle(head).backgroundColor;
              document.documentElement.style.setProperty('--float-alpha', '0.01');
              const bgAfter = getComputedStyle(head).backgroundColor;
              document.documentElement.style.removeProperty('--float-alpha');
              return {
                scrollTop: modal.scrollTop,
                scrollable: modal.scrollHeight > modal.clientHeight,
                headDelta: Math.abs(h.top - m.top),
                closeInsideHead: c.top >= h.top - 1 && c.bottom <= h.bottom + 1,
                headerGap: Math.max(0, n.top - h.bottom),
                headerOpaque: bgBefore == 'rgb(255, 255, 255)' && bgAfter == bgBefore,
                headerBackdrop: getComputedStyle(head).backdropFilter,
                footerHiddenMidScroll: f.top >= m.bottom - 1,
                scrollbarWidth: scrollbarWidth,
                indicatorVisible: !!document.querySelector('.modal-scroll-indicator.visible'),
              };
            }"""
        )
        check(
            "grab.form_header_stays_pinned_while_scrolling",
            sticky_header["scrollable"]
            and sticky_header["scrollTop"] >= 200
            and sticky_header["headDelta"] <= 2
            and sticky_header["closeInsideHead"]
            and sticky_header["headerGap"] <= 8
            and sticky_header["headerOpaque"]
            and sticky_header["headerBackdrop"] == "none"
            and abs(sticky_header["scrollbarWidth"]) <= 0.5
            and sticky_header["indicatorVisible"],
            sticky_header,
        )
        page.evaluate(
            """() => {
              const modal = document.querySelector('#modal');
              modal.scrollTop = modal.scrollHeight - modal.clientHeight;
            }"""
        )
        page.wait_for_timeout(100)
        footer_at_bottom = page.evaluate(
            """() => {
              const modal = document.querySelector('#modal');
              const footer = document.querySelector('.modal-footer-actions');
              const m = modal.getBoundingClientRect();
              const f = footer.getBoundingClientRect();
              return {
                atBottom: modal.scrollTop + modal.clientHeight >= modal.scrollHeight - 1,
                visible: f.top < m.bottom - 1 && f.bottom <= m.bottom + 1 && f.bottom > m.top,
                scrollTop: modal.scrollTop,
                modalBottom: m.bottom,
                footerTop: f.top,
                footerBottom: f.bottom,
              };
            }"""
        )
        check(
            "grab.footer_only_reveals_at_end_of_scroll",
            sticky_header["footerHiddenMidScroll"]
            and footer_at_bottom["atBottom"]
            and footer_at_bottom["visible"],
            {"midScroll": sticky_header["footerHiddenMidScroll"], "bottom": footer_at_bottom},
        )
        page.evaluate("() => { document.querySelector('#modal').scrollTop = 0; }")

        # Stored-task picker is a nested modal: it must take focus off the form,
        # trap Tab, close on Escape without closing the form, and restore focus.
        page.locator("#gStored").click()
        page.locator(".stored-picker-overlay").wait_for(state="visible", timeout=5000)
        page.wait_for_timeout(160)
        shot("12_stored_picker_light.png")
        stored_before = page.evaluate(
            """() => {
              const layer = document.querySelector('.stored-picker-overlay');
              const dialog = layer?.querySelector('.stored-picker');
              const base = document.querySelector('#modal');
              return {
                count: document.querySelectorAll('.stored-picker-overlay').length,
                role: dialog?.getAttribute('role'),
                modal: dialog?.getAttribute('aria-modal'),
                labelled: dialog?.getAttribute('aria-labelledby'),
                described: dialog?.getAttribute('aria-describedby'),
                baseInert: !!base?.inert,
                baseHidden: base?.getAttribute('aria-hidden'),
                focusInside: !!dialog && dialog.contains(document.activeElement),
                focusId: document.activeElement?.id || ''
              };
            }"""
        )
        for _ in range(10):
            page.keyboard.press("Tab")
        stored_tabs = page.evaluate(
            """() => {
              const dialog = document.querySelector('.stored-picker');
              return {
                focusInside: !!dialog && dialog.contains(document.activeElement),
                focusId: document.activeElement?.id || '',
                focusStored: !!document.activeElement?.matches?.('[data-stored-task]')
              };
            }"""
        )
        page.keyboard.press("Escape")
        page.wait_for_timeout(100)
        stored_after = page.evaluate(
            """() => {
              const base = document.querySelector('#modal');
              return {
                layers: document.querySelectorAll('.stored-picker-overlay').length,
                formVisible: !document.querySelector('#overlay').classList.contains('hidden'),
                baseInert: !!base?.inert,
                baseHidden: base?.hasAttribute('aria-hidden'),
                focusId: document.activeElement?.id || ''
              };
            }"""
        )
        check(
            "a11y.stored_picker_focus_trap_escape_restore",
            stored_before["count"] == 1
            and stored_before["role"] == "dialog"
            and stored_before["modal"] == "true"
            and bool(stored_before["labelled"])
            and bool(stored_before["described"])
            and stored_before["baseInert"]
            and stored_before["baseHidden"] == "true"
            and stored_before["focusInside"]
            and stored_tabs["focusInside"]
            and stored_after["layers"] == 0
            and stored_after["formVisible"]
            and not stored_after["baseInert"]
            and not stored_after["baseHidden"]
            and stored_after["focusId"] == "gStored",
            {"before": stored_before, "afterTabs": stored_tabs, "afterEscape": stored_after},
        )
        page.locator("#gCancel").click()
        page.wait_for_timeout(100)

        render("monitor")
        page.locator(".task").first.focus()
        page.keyboard.press("Enter")
        page.locator("#fTrains").wait_for(state="visible", timeout=5000)
        page.wait_for_timeout(260)
        shot("13_monitor_form_light.png")
        monitor_layout = page.evaluate(
            """() => {
              const r = (el) => el.getBoundingClientRect();
              const modalEl = document.querySelector('#modal');
              const modal = r(modalEl);
              const title = r(document.querySelector('#modal h3'));
              const actions = r(document.querySelector('.modal-footer-actions'));
              const head = r(document.querySelector('.modal-head'));
              const max = Math.max(0, modalEl.scrollHeight - modalEl.clientHeight);
              const hiddenAtTop = actions.top >= modal.bottom - 1;
              modalEl.scrollTop = max;
              const bottomActions = r(document.querySelector('.modal-footer-actions'));
              const shownAtBottom = bottomActions.top < modal.bottom - 1
                && bottomActions.bottom <= modal.bottom + 1
                && bottomActions.bottom > modal.top;
              const headPinnedAtBottom = Math.abs(head.top - modal.top) <= 2;
              modalEl.scrollTop = 0;
              return {
                titleVisible: title.top >= modal.top - 1 && title.bottom <= modal.bottom + 1,
                hiddenAtTop: hiddenAtTop,
                shownAtBottom: shownAtBottom,
                headPinnedAtBottom: headPinnedAtBottom,
                scrollable: max > 0,
                usesModalHead: !!document.querySelector('#modal .modal-head'),
                scrollTop: modalEl.scrollTop
              };
            }"""
        )
        check(
            "layout.long_modals_keep_title_visible_and_reveal_actions_at_end",
            grab_layout["titleVisible"]
            and grab_layout["actionsHiddenAtTop"]
            and not grab_layout["closeOverlapsStored"]
            and grab_layout["scrollTop"] == 0
            and monitor_layout["titleVisible"]
            and monitor_layout["hiddenAtTop"]
            and monitor_layout["shownAtBottom"]
            and monitor_layout["headPinnedAtBottom"]
            and monitor_layout["usesModalHead"]
            and monitor_layout["scrollable"]
            and monitor_layout["scrollTop"] == 0,
            {"grab": grab_layout, "monitor": monitor_layout},
        )
        monitor_names = modal_form_names()
        monitor_seats_ax = ax_info("#modal #fSeats")
        monitor_pax_ax = ax_info("#modal #fPax")
        monitor_auto_ax = ax_info('#modal [aria-labelledby="fAutoLabel"]')
        monitor_from_ax = ax_info("#modal #station-input-from")
        monitor_to_ax = ax_info("#modal #station-input-to")
        check(
            "a11y.monitor_form_accessible_names",
            monitor_names["count"] >= 14 and len(monitor_names["unnamed"]) == 0,
            monitor_names,
        )
        check(
            "a11y.monitor_groups_and_station_ax_names",
            monitor_seats_ax["role"] == "group"
            and monitor_seats_ax["name"] == "席别"
            and monitor_pax_ax["role"] == "group"
            and monitor_pax_ax["name"] == "乘车人"
            and monitor_auto_ax["role"] == "group"
            and monitor_auto_ax["name"] == "自动下单"
            and monitor_from_ax["name"] == "出发站"
            and monitor_to_ax["name"] == "到达站",
            {
                "seats": monitor_seats_ax,
                "passengers": monitor_pax_ax,
                "auto": monitor_auto_ax,
                "from": monitor_from_ax,
                "to": monitor_to_ax,
            },
        )
        page.keyboard.press("Escape")
        page.wait_for_timeout(100)

        render("pax")
        pax_kinds = page.evaluate(
            """() => [...document.querySelectorAll('#pList .p')].map((row) => ({
              name: row.querySelector('b')?.textContent.trim(),
              kind: row.querySelector('.pax-kind')?.textContent.trim(),
              aria: row.getAttribute('aria-label')
            }))"""
        )
        check(
            "pax.kind_labels_after_each_name",
            [row["kind"] for row in pax_kinds] == ["成人", "学生", "儿童"]
            and all(row["kind"] in row["aria"] for row in pax_kinds),
            pax_kinds,
        )
        pax_alignment = page.evaluate(
            """() => {
              const rows = [...document.querySelectorAll('#pList .p')];
              const kinds = [...document.querySelectorAll('#pList .pax-kind')]
                .map((el) => ({text: el.textContent.trim(), color: getComputedStyle(el).color,
                               bg: getComputedStyle(el).backgroundColor}));
              const defaultLabel = document.querySelector('#pList .def');
              const defaultStyle = defaultLabel ? getComputedStyle(defaultLabel) : null;
              return {
                idLeft: rows.map((row) => row.querySelector('.idno').getBoundingClientRect().left),
                moreButtons: document.querySelectorAll('#pList .pax-more').length,
                kinds,
                defaultColor: defaultStyle ? defaultStyle.color : '',
                defaultBg: defaultStyle ? defaultStyle.backgroundColor : ''
              };
            }"""
        )
        check(
            "pax.columns_stay_aligned_with_and_without_default_badge",
            len(pax_alignment["idLeft"]) == 3
            and max(pax_alignment["idLeft"]) - min(pax_alignment["idLeft"]) <= 0.5
            and pax_alignment["moreButtons"] == 0,
            pax_alignment,
        )
        check(
            "pax.kind_labels_are_neutral_and_default_keeps_accent",
            len({(k["color"], k["bg"]) for k in pax_alignment["kinds"]}) == 1
            and pax_alignment["defaultBg"] != pax_alignment["kinds"][0]["bg"],
            pax_alignment,
        )
        shot("13a_pax_kind_labels_light.png")
        pax_context = page.evaluate(
            """async () => {
              const row = document.querySelector('#pList .p');
              const rect = row.getBoundingClientRect();
              row.dispatchEvent(new MouseEvent('contextmenu', {
                bubbles: true, cancelable: true, button: 2, clientX: rect.left + 40, clientY: rect.top + 20
              }));
              await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
              const menu = document.querySelector('#dd');
              const opened = {
                visible: !menu.classList.contains('hidden'),
                role: menu.getAttribute('role'),
                label: menu.getAttribute('aria-label'),
                items: [...menu.querySelectorAll('[role="menuitem"]')].map((x) => x.textContent.trim())
              };
              menu.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true, cancelable: true}));
              await new Promise((resolve) => requestAnimationFrame(resolve));
              return {opened, closed: menu.classList.contains('hidden')};
            }"""
        )
        check(
            "pax.context_menu_remains_on_right_click_only",
            pax_context["opened"]["visible"]
            and pax_context["opened"]["items"] == ["编辑", "已是默认", "删除"]
            and pax_context["closed"],
            pax_context,
        )
        page.locator("#pNew").click()
        page.locator("#pName").wait_for(state="visible", timeout=5000)
        page.wait_for_timeout(260)
        shot("14_pax_form_light.png")
        pax_form_kind = page.evaluate(
            """() => ({
              value: document.querySelector('#pKind')?.value || '',
              options: [...document.querySelectorAll('#pKind option')]
                .filter((x) => !x.disabled).map((x) => x.textContent.trim()),
              label: [...(document.querySelector('#pKind')?.labels || [])]
                .map((x) => x.textContent.trim()).join(' '),
            })"""
        )
        check(
            "pax.form_exposes_adult_student_child_choice",
            pax_form_kind == {
                "value": "adult",
                "options": ["成人", "学生", "儿童"],
                "label": "乘车人类型",
            },
            pax_form_kind,
        )
        pax_names = modal_form_names()
        check(
            "a11y.pax_form_accessible_names",
            pax_names["count"] == 5 and len(pax_names["unnamed"]) == 0,
            pax_names,
        )
        page.keyboard.press("Escape")
        page.wait_for_timeout(100)

        render("grab")
        page.locator("#gSale").click()
        page.locator("#sDays").wait_for(state="visible", timeout=5000)
        page.wait_for_timeout(260)
        shot("15_sale_query_light.png")
        sale_names = modal_form_names()
        sale_from_ax = ax_info("#modal #station-input-sFrom")
        sale_to_ax = ax_info("#modal #station-input-sTo")
        check(
            "a11y.sale_query_accessible_names",
            sale_names["count"] == 3 and len(sale_names["unnamed"]) == 0,
            sale_names,
        )
        check(
            "a11y.sale_query_station_ax_names",
            sale_from_ax["role"] == "combobox"
            and sale_from_ax["name"] == "出发站"
            and sale_to_ax["role"] == "combobox"
            and sale_to_ax["name"] == "到达站",
            {"from": sale_from_ax, "to": sale_to_ax},
        )
        page.keyboard.press("Escape")
        page.wait_for_timeout(100)

        font_issues = []
        for page_name in ["grab", "monitor", "pax", "history", "errlog"]:
            render(page_name)
            found = page.evaluate(
                """() => [...document.querySelectorAll('body *')].filter((el) => {
                  if (!el.offsetParent || !el.textContent.trim()) return false;
                  if ([...el.children].some((c) => c.textContent.trim())) return false;
                  const size = parseFloat(getComputedStyle(el).fontSize);
                  return size > 0 && size < 11.9;
                }).slice(0, 20).map((el) => ({
                  tag: el.tagName, cls: String(el.className).slice(0, 60), size: getComputedStyle(el).fontSize, text: el.textContent.trim().slice(0, 32)
                }))"""
            )
            font_issues.extend({"page": page_name, **item} for item in found)
        check("typography.no_sub_12px_text_all_pages", len(font_issues) == 0, font_issues)

        problem_row = page.locator(".pl-item").first
        problem_before = page.evaluate(
            """() => {
              const row = document.querySelector('.pl-item');
              const trace = document.querySelector('.problem-trace');
              return {tag: row?.tagName, expanded: row?.getAttribute('aria-expanded'), hidden: trace?.classList.contains('hidden')};
            }"""
        )
        problem_row.focus()
        page.keyboard.press("Enter")
        page.wait_for_timeout(80)
        problem_after = page.evaluate(
            """() => {
              const row = document.querySelector('.pl-item');
              const trace = document.querySelector('.problem-trace');
              return {expanded: row?.getAttribute('aria-expanded'), hidden: trace?.classList.contains('hidden')};
            }"""
        )
        check(
            "keyboard.problem_row_enter",
            problem_before["tag"] == "BUTTON"
            and problem_before["expanded"] == "false"
            and problem_before["hidden"]
            and problem_after["expanded"] == "true"
            and not problem_after["hidden"],
            {"before": problem_before, "after": problem_after},
        )
        render("monitor")

        page.evaluate("() => { document.documentElement.dataset.reducedTransparency = 'true'; }")
        reduced_mat = page.evaluate(
            """() => {
              const top = getComputedStyle(document.querySelector('.topbar'));
              const main = getComputedStyle(document.querySelector('.main'));
              const card = getComputedStyle(document.querySelector('.card'));
              const logbar = getComputedStyle(document.querySelector('.logbar'));
              return {
                top: top.backdropFilter,
                topBg: top.backgroundColor,
                main: main.backdropFilter,
                mainBg: main.backgroundColor,
                card: card.backdropFilter,
                cardBg: card.backgroundColor,
                logbar: logbar.backdropFilter,
                logbarBg: logbar.backgroundColor
              };
            }"""
        )
        check(
            "a11y.reduced_transparency",
            reduced_mat["top"] == "none"
            and reduced_mat["main"] == "none"
            and reduced_mat["card"] == "none"
            and reduced_mat["logbar"] == "none"
            and "rgba" not in reduced_mat["topBg"]
            and "rgba" not in reduced_mat["mainBg"]
            and "rgba" not in reduced_mat["cardBg"]
            and "rgba" not in reduced_mat["logbarBg"],
            reduced_mat,
        )
        page.evaluate("() => { document.documentElement.dataset.reducedTransparency = 'false'; }")
        sep_before = page.evaluate("() => getComputedStyle(document.querySelector('.card')).borderTopColor")
        page.evaluate("() => { document.documentElement.dataset.highContrast = 'true'; }")
        high = page.evaluate(
            "() => ({border: getComputedStyle(document.querySelector('.card')).borderTopWidth, sep: getComputedStyle(document.querySelector('.card')).borderTopColor})"
        )
        check(
            "a11y.high_contrast",
            high["border"] == "1px" and high["sep"] != sep_before,
            {**high, "baselineSeparator": sep_before},
        )
        page.evaluate("() => { document.documentElement.dataset.highContrast = 'false'; }")

        page.emulate_media(forced_colors="active")
        forced = page.evaluate(
            """() => ({
              matches: matchMedia('(forced-colors: active)').matches,
              blur: getComputedStyle(document.querySelector('.main')).backdropFilter,
              border: getComputedStyle(document.querySelector('.main')).borderTopWidth
            })"""
        )
        check("a11y.forced_colors", forced["matches"] and forced["blur"] == "none" and forced["border"] == "1px", forced)
        page.emulate_media(forced_colors="none")
        # Chromium can retain forced-color computed styles for a short paint
        # interval after emulation is disabled. Wait for the real active-state
        # material to return before measuring dark-system contrast.
        page.wait_for_timeout(220)

        render("grab")
        apply_theme(True)
        page.wait_for_function(
            """() => {
              const active = document.querySelector('.nav-item.active');
              if (!active) return false;
              const bg = getComputedStyle(active).backgroundColor;
              return bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent';
            }""",
            timeout=5000,
        )
        contrast_dark = page.evaluate(
            """() => {
              const parse = (s) => (s.match(/[\\d.]+/g) || []).slice(0, 3).map(Number);
              const lum = (c) => {
                const v = c.map((x) => x / 255).map((x) => x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4);
                return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2];
              };
              const ratio = (a, b) => {
                const x = lum(parse(a)), y = lum(parse(b));
                return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
              };
              const opacityChain = (el) => {
                let n = 1;
                for (let x = el; x; x = x.parentElement) n *= Number(getComputedStyle(x).opacity || 1);
                return n;
              };
              const probe = document.createElement('span');
              probe.style.color = 'var(--label-2)';
              document.querySelector('.topbar').appendChild(probe);
              const glassColor = getComputedStyle(probe).color;
              probe.remove();
              probe.style.color = 'var(--label-2)';
              document.querySelector('.main').appendChild(probe);
              const contentColor = getComputedStyle(probe).color;
              probe.remove();
              const active = document.querySelector('.nav-item.active');
              const activeText = active.querySelector('.tx');
              const textColor = getComputedStyle(activeText).color;
              const bgColor = getComputedStyle(active).backgroundColor;
              const refs = [
                document.querySelector('.session-chip .meta i'),
                document.querySelector('.brand .name small'),
                document.querySelector('.nav-label')
              ];
              return {
                glassColor, contentColor, textColor, bgColor,
                glassMatches: refs.map((el) => getComputedStyle(el).color),
                opacity: Math.min(...refs.map(opacityChain), opacityChain(activeText)),
                activeRatio: ratio(textColor, bgColor),
                bgAlpha: bgColor.startsWith('rgba') ? parseFloat((bgColor.match(/[\\d.]+$/) || [1])[0]) : 1
              };
            }"""
        )
        check(
            "contrast.white_glass_under_dark_system",
            contrast_dark["glassColor"] == "rgb(48, 48, 52)"
            and contrast_dark["contentColor"] == "rgb(48, 48, 52)"
            and all(x == contrast_dark["glassColor"] for x in contrast_dark["glassMatches"])
            and contrast_dark["opacity"] == 1
            and contrast_dark["activeRatio"] >= 5.5
            and contrast_dark["bgAlpha"] == 1,
            contrast_dark,
        )
        page.mouse.move(1172, 710)
        shot("04_1180_grab_dark.png")
        apply_theme(False)

        page.set_viewport_size({"width": 960, "height": 640})
        page.wait_for_timeout(320)
        render("monitor")
        page.mouse.move(952, 632)
        shot("05_960_monitor.png")
        responsive = page.evaluate(
            """() => {
              const grid = document.querySelector('.grid');
              const nav = document.querySelector('.nav-item .tx');
              return {
                gridCols: getComputedStyle(grid).gridTemplateColumns.split(' ').filter(Boolean).length,
                navDisplay: getComputedStyle(nav).display,
                navWidth: Math.round(nav.getBoundingClientRect().width),
                sidebar: Math.round(document.querySelector('.sidebar').getBoundingClientRect().width),
                contentOverflow: document.querySelector('#content').scrollWidth - document.querySelector('#content').clientWidth,
                docOverflow: document.documentElement.scrollWidth - innerWidth
              };
            }"""
        )
        check(
            "responsive.960_single_column_with_labels",
            responsive["gridCols"] == 1
            and responsive["navDisplay"] != "none"
            and responsive["navWidth"] > 25
            and responsive["sidebar"] >= 170
            and responsive["contentOverflow"] <= 1
            and responsive["docOverflow"] <= 1,
            responsive,
        )
        sidebar_entry = page.evaluate(
            """() => {
              const side = document.querySelector('.sidebar');
              const btn = document.querySelector('#btnSettings');
              const sr = side.getBoundingClientRect();
              const br = btn.getBoundingClientRect();
              return {
                tag: btn.tagName,
                text: btn.innerText.trim(),
                shortcut: btn.getAttribute('aria-keyshortcuts'),
                shortcutBadge: !!btn.querySelector('.shortcut'),
                display: getComputedStyle(btn).display,
                focusable: btn.tabIndex >= 0,
                width: Math.round(br.width),
                bottomGap: Math.round(sr.bottom - br.bottom),
                inside: br.left >= sr.left && br.right <= sr.right && br.bottom <= sr.bottom,
                sidebarBottom: Math.round(sr.bottom),
                buttonBottom: Math.round(br.bottom)
              };
            }"""
        )
        check(
            "navigation.sidebar_settings_entry",
            sidebar_entry["tag"] == "BUTTON"
            and sidebar_entry["text"] == "设置"
            and sidebar_entry["shortcut"] == "Control+,"
            and not sidebar_entry["shortcutBadge"]
            and sidebar_entry["display"] != "none"
            and sidebar_entry["focusable"]
            and sidebar_entry["width"] >= 120
            and 0 <= sidebar_entry["bottomGap"] <= 16
            and sidebar_entry["inside"],
            sidebar_entry,
        )
        render("grab")
        page.mouse.move(952, 632)
        shot("06_960_grab.png")

        page.set_viewport_size({"width": 1180, "height": 720})
        page.wait_for_timeout(300)
        render("grab")

        appear_before_mini = page.evaluate("() => localStorage.getItem('x12306.appear')")
        page.evaluate(
            """() => {
              const a = JSON.parse(localStorage.getItem('x12306.appear') || '{}');
              a.glass = 38;
              a.blur = 12;
              localStorage.setItem('x12306.appear', JSON.stringify(a));
            }"""
        )
        mini = None
        page.locator("#btnMini").click()
        page.wait_for_timeout(850)
        mini = next((x for x in context.pages if x.url.endswith("/mini.html")), None)
        if mini:
            mini_errors: list[str] = []
            mini.on("pageerror", lambda e: mini_errors.append("PAGEERROR: " + str(e)))
            mini.on("console", lambda m: mini_errors.append("CONSOLE: " + m.text) if m.type == "error" else None)
            # Resize the real native window. CDP viewport emulation is scoped
            # to the audit connection and can leave the effective renderer
            # smaller than the Electron window if the connection is dropped.
            mini.evaluate("() => window.resizeTo(460, 420)")
            mini.wait_for_timeout(600)
            mini.screenshot(path=str(out / "07_mini_460.png"), omit_background=True)
            mini_drag = mini.evaluate(
                """() => {
                  const style = (selector) => getComputedStyle(document.querySelector(selector)).webkitAppRegion;
                  return {
                    bar: style('.mini-bar'),
                    brand: style('.mini-brand'),
                    engine: style('.mini-engine'),
                    buttons: [...document.querySelectorAll('.mini-bar button')].map(
                      (node) => getComputedStyle(node).webkitAppRegion
                    ),
                    buttonContents: [...document.querySelectorAll('.mini-bar button *')].map(
                      (node) => getComputedStyle(node).webkitAppRegion
                    ),
                  };
                }"""
            )
            check(
                "mini.header_drag_region_excludes_buttons",
                mini_drag["bar"] == "drag"
                and mini_drag["brand"] == "drag"
                and mini_drag["engine"] == "no-drag"
                and all(value == "no-drag" for value in mini_drag["buttons"])
                and all(value == "no-drag" for value in mini_drag["buttonContents"]),
                mini_drag,
            )
            mini_material = mini.evaluate(
                """() => {
                  const bar = getComputedStyle(document.querySelector('.mini-bar'));
                  const panel = getComputedStyle(document.querySelector('.mini-panel'));
                  const icon = getComputedStyle(document.querySelector('.mini-empty-icon'));
                  return {
                    theme: document.documentElement.dataset.theme,
                    barBg: bar.backgroundColor,
                    barBlur: bar.backdropFilter || bar.webkitBackdropFilter,
                    panelBg: panel.backgroundColor,
                    accentBg: icon.backgroundColor
                  };
                }"""
            )
            check(
                "mini.inherits_neutral_white_material_and_light_accent",
                mini_material["theme"] in {"light", "dark"}
                and "0.68" in mini_material["barBg"]
                and "12px" in mini_material["barBlur"]
                and "0.68" in mini_material["panelBg"]
                and mini_material["accentBg"] == "rgb(219, 236, 255)",
                mini_material,
            )
            mini_460 = mini.evaluate(
                """() => {
                  const within = (child, parent) => {
                    const a = child.getBoundingClientRect(), b = parent.getBoundingClientRect();
                    return a.top >= b.top - 1 && a.bottom <= b.bottom + 1 && a.left >= b.left - 1 && a.right <= b.right + 1;
                  };
                  const tasks = document.querySelector('.mini-tasks');
                  const logs = document.querySelector('.mini-logs');
                  const taskRich = tasks.querySelector('.mini-empty-rich');
                  const logRich = logs.querySelector('.mini-empty-rich');
                  const action = taskRich.querySelector('.mini-empty-action');
                  return {
                    viewport: [innerWidth, innerHeight],
                    taskRichInside: within(taskRich, tasks),
                    logRichInside: within(logRich, logs),
                    actionVisible: !!action && within(action, tasks),
                    taskRect: [Math.round(tasks.getBoundingClientRect().top), Math.round(tasks.getBoundingClientRect().bottom)],
                    taskRichRect: [Math.round(taskRich.getBoundingClientRect().top), Math.round(taskRich.getBoundingClientRect().bottom)],
                    actionRect: action ? [Math.round(action.getBoundingClientRect().top), Math.round(action.getBoundingClientRect().bottom)] : null
                  };
                }"""
            )
            check(
                "mini.460_empty_content_fully_visible",
                mini_460["viewport"] == [460, 420]
                and mini_460["taskRichInside"]
                and mini_460["logRichInside"]
                and mini_460["actionVisible"],
                mini_460,
            )
            mini.evaluate(
                """async () => {
                  const a = await import('./components/system-accent.js');
                  document.documentElement.dataset.theme = 'light';
                  a.applySystemAccent(document.documentElement, '', false);
                }"""
            )
            mini.wait_for_timeout(100)
            mini.screenshot(path=str(out / "07a_mini_460_light.png"), omit_background=True)
            mini.evaluate(
                """async () => {
                  const a = await import('./components/system-accent.js');
                  document.documentElement.dataset.theme = 'dark';
                  a.applySystemAccent(document.documentElement, '', false);
                }"""
            )
            mini.wait_for_timeout(80)
            mini.evaluate("() => window.resizeTo(340, 260)")
            mini.wait_for_timeout(360)
            mini.screenshot(path=str(out / "08_mini_340.png"), omit_background=True)
            mini_audit = mini.evaluate(
                """() => {
                  const box = document.querySelector('.mini-tasks');
                  const action = box.querySelector('.mini-empty-action');
                  const a = action?.getBoundingClientRect();
                  const b = box.getBoundingClientRect();
                  return {
                    backDisplay: getComputedStyle(document.querySelector('#mBack')).display,
                    backWidth: document.querySelector('#mBack').getBoundingClientRect().width,
                    richEmpty: document.querySelectorAll('.mini-empty-rich').length,
                    actionVisible: !!a && a.top >= b.top - 1 && a.bottom <= b.bottom + 1,
                    taskOverflow: box.scrollHeight - box.clientHeight,
                    overflow: document.querySelector('.mini-shell').scrollWidth - document.querySelector('.mini-shell').clientWidth,
                    fonts: [...document.querySelectorAll('body *')].filter((el) => {
                      if (!el.offsetParent || !el.textContent.trim()) return false;
                      if ([...el.children].some((c) => c.textContent.trim())) return false;
                      const size = parseFloat(getComputedStyle(el).fontSize);
                      return size > 0 && size < 11.9;
                    }).slice(0, 20).map((el) => ({cls: String(el.className), size: getComputedStyle(el).fontSize, text: el.textContent.trim().slice(0, 20)}))
                  };
                }"""
            )
            check(
                "mini.340_back_empty_typography",
                mini_audit["backDisplay"] != "none"
                and mini_audit["backWidth"] >= 24
                and mini_audit["actionVisible"]
                and mini_audit["taskOverflow"] <= 1
                and mini_audit["overflow"] <= 1
                and len(mini_audit["fonts"]) == 0,
                mini_audit,
            )
            mini.wait_for_timeout(260)
            mini_fill = mini.evaluate(
                """() => {
                  const shell = document.querySelector('.mini-shell').getBoundingClientRect();
                  return {
                    viewport: [innerWidth, innerHeight],
                    outer: [outerWidth, outerHeight],
                    shell: [Math.round(shell.width), Math.round(shell.height)],
                    origin: [Math.round(shell.left), Math.round(shell.top)],
                  };
                }"""
            )
            check(
                "mini.full_window_coverage_after_native_resize",
                abs(mini_fill["viewport"][0] - mini_fill["shell"][0]) <= 1
                and abs(mini_fill["viewport"][1] - mini_fill["shell"][1]) <= 1
                and mini_fill["viewport"] == mini_fill["outer"]
                and mini_fill["origin"] == [0, 0],
                mini_fill,
            )
            mini.evaluate("() => window.resizeTo(620, 560)")
            mini.wait_for_timeout(360)
            mini.screenshot(path=str(out / "09_mini_620.png"), omit_background=True)
            mini_tall = mini.evaluate(
                """() => {
                  const box = document.querySelector('.mini-tasks');
                  const action = box.querySelector('.mini-empty-action');
                  const a = action?.getBoundingClientRect();
                  const b = box.getBoundingClientRect();
                  const copy = box.querySelector('.mini-empty-rich > span:last-of-type');
                  const range = document.createRange();
                  range.selectNodeContents(copy);
                  return {
                    viewport: [innerWidth, innerHeight],
                    actionVisible: !!a && a.top >= b.top - 1 && a.bottom <= b.bottom + 1,
                    taskOverflow: box.scrollHeight - box.clientHeight,
                    copyLines: range.getClientRects().length,
                    shellFit: Math.abs(
                      document.querySelector('.mini-shell').getBoundingClientRect().height - innerHeight
                    ) <= 1,
                  };
                }"""
            )
            check(
                "mini.tall_window_keeps_empty_action_visible",
                mini_tall["viewport"] == [620, 560]
                and mini_tall["actionVisible"]
                and mini_tall["taskOverflow"] <= 1
                and mini_tall["copyLines"] == 1
                and mini_tall["shellFit"],
                mini_tall,
            )
            check("mini.no_console_errors", len(mini_errors) == 0, mini_errors)
            try:
                mini.evaluate("() => document.querySelector('#mClose').click()")
            except Exception:
                pass  # closing the window destroys this Playwright target by design
            page.wait_for_timeout(500)
            check(
                "mini.close_button_destroys_window",
                not any(target.url.endswith("/mini.html") for target in context.pages),
            )
            page.evaluate(
                """(raw) => {
                  if (raw === null) localStorage.removeItem('x12306.appear');
                  else localStorage.setItem('x12306.appear', raw);
                }""",
                appear_before_mini,
            )
        else:
            check("mini.opened", False, "mini.html 未出现")

        check("renderer.no_console_errors", len(errors) == 0, errors)
        browser.close()

    print("SUMMARY", json.dumps({"failed": failures, "checks": len(results)}, ensure_ascii=False))
    return 1 if failures else 0


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    raise SystemExit(main())
