"""Verify the embedded settings page over the real Electron CDP connection.

The settings entry must switch pages inside the main window. This audit also
checks the neutral transparent-white material, live material controls,
persistence, accessibility, and system-dark behavior.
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


def rgba_alpha(value: str) -> float:
    return float(value.rsplit(",", 1)[1].rstrip(")"))


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--cdp", default=os.environ.get("CDP_URL", "http://127.0.0.1:9222"))
    parser.add_argument("--out", default=str(ROOT / "_ui_shots" / "apple_rebuild_v9"))
    args = parser.parse_args()
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)

    failures: list[str] = []

    def check(name: str, ok: bool, detail: object = None) -> None:
        print(
            ("PASS" if ok else "FAIL")
            + " | "
            + name
            + ((" | " + json.dumps(detail, ensure_ascii=False)) if detail is not None else "")
        )
        if not ok:
            failures.append(name)

    with sync_playwright() as p:
        browser = p.chromium.connect_over_cdp(args.cdp)
        context = browser.contexts[0]
        page = next((x for x in context.pages if x.url.endswith("/index.html")), None)
        if page is None:
            raise RuntimeError("main index.html window is not available over CDP")
        cdp = context.new_cdp_session(page)
        cdp.send("Page.enable")

        def shot(filename: str) -> None:
            if os.environ.get("UI_AUDIT_SKIP_SHOTS") == "1":
                return
            # CDP capture does not wait on compositor font frames that can stall
            # Playwright's convenience screenshot on virtual Electron displays.
            frame = cdp.send("Page.captureScreenshot", {"format": "png", "fromSurface": True})
            (out / filename).write_bytes(base64.b64decode(frame["data"]))

        errors: list[str] = []
        page.on("pageerror", lambda e: errors.append("PAGEERROR: " + str(e)))
        page.on(
            "console",
            lambda m: errors.append("CONSOLE: " + m.text) if m.type == "error" else None,
        )

        page.set_viewport_size({"width": 1180, "height": 720})
        page.reload(wait_until="domcontentloaded")
        page.wait_for_timeout(650)
        saved_storage = page.evaluate(
            """() => ({
              appear: localStorage.getItem('x12306.appear'),
              pane: localStorage.getItem('x12306.settingsPane')
            })"""
        )
        page.evaluate(
            """() => {
              localStorage.removeItem('x12306.appear');
              localStorage.removeItem('x12306.settingsPane');
            }"""
        )
        page.reload(wait_until="domcontentloaded")
        page.wait_for_timeout(700)
        page.bring_to_front()
        pages_before = len(context.pages)

        bridge = page.evaluate(
            """async () => ({
              appearanceApi: typeof window.api.sysAppearance,
              appearanceEvents: typeof window.api.onSysAppearance,
              settingsCompatibilityApi: typeof window.api.settingsOpen,
              pageEntry: typeof window.openSettingsPage,
              prefs: await window.api.sysAppearance()
            })"""
        )
        check(
            "bridge.native_appearance_and_embedded_entry",
            bridge["appearanceApi"] == "function"
            and bridge["appearanceEvents"] == "function"
            and bridge["settingsCompatibilityApi"] == "function"
            and bridge["pageEntry"] == "function"
            and all(
                k in bridge["prefs"]
                for k in ("dark", "reducedTransparency", "highContrast", "forcedColors")
            )
            and "accent" not in bridge["prefs"],
            bridge,
        )

        sidebar_entry = page.evaluate(
            """() => {
              const btn = document.querySelector('#btnSettings');
              const side = document.querySelector('.sidebar');
              const br = btn.getBoundingClientRect(), sr = side.getBoundingClientRect();
              return {
                text: btn.innerText.trim(),
                title: btn.title,
                shortcut: btn.getAttribute('aria-keyshortcuts'),
                shortcutBadge: !!btn.querySelector('.shortcut'),
                bottomGap: Math.round(sr.bottom - br.bottom),
                inside: br.left >= sr.left && br.right <= sr.right && br.bottom <= sr.bottom,
                focusable: btn.tabIndex >= 0
              };
            }"""
        )
        check(
            "settings.sidebar_entry_bottom_left",
            sidebar_entry["text"] == "设置"
            and sidebar_entry["title"] == ""
            and sidebar_entry["shortcut"] == "Control+,"
            and not sidebar_entry["shortcutBadge"]
            and 0 <= sidebar_entry["bottomGap"] <= 16
            and sidebar_entry["inside"]
            and sidebar_entry["focusable"],
            sidebar_entry,
        )

        page.locator("#btnSettings").click()
        page.wait_for_timeout(420)
        after_click = page.evaluate(
            """() => ({
              url: location.href,
              title: document.title,
              pageVisible: !!document.querySelector('.settings-page'),
              sidebarActive: document.querySelector('#btnSettings')?.classList.contains('active'),
              activeRegularNav: [...document.querySelectorAll('.side-nav .nav-item.active')].length
            })"""
        )
        check(
            "settings.sidebar_entry_switches_main_window_page",
            after_click["url"].endswith("/index.html")
            and after_click["title"].startswith("设置")
            and after_click["pageVisible"]
            and after_click["sidebarActive"]
            and after_click["activeRegularNav"] == 0
            and len(context.pages) == pages_before,
            {**after_click, "pages": [x.url for x in context.pages]},
        )

        page.locator("#btnSettings").focus()
        page.wait_for_timeout(650)
        tooltip = page.evaluate(
            """() => {
              const btn = document.querySelector('#btnSettings');
              const tip = document.querySelector('.m-tip.on');
              return { visible: !!tip, text: tip ? tip.textContent.trim() : '', title: btn?.title || '' };
            }"""
        )
        check(
            "settings.sidebar_has_no_hover_or_focus_prompt",
            not tooltip["visible"] and tooltip["title"] == "",
            tooltip,
        )
        page.evaluate("() => document.activeElement && document.activeElement.blur()")
        page.wait_for_timeout(60)

        page.evaluate(
            """async () => {
              const a = await import('./components/system-accent.js');
              document.documentElement.dataset.theme = 'light';
              a.applySystemAccent(document.documentElement, '', false);
            }"""
        )
        # Settings categories are hydrated lazily so opening the page stays
        # responsive. Visit each tab once, then return to appearance for the
        # aggregate accessibility and visual audit below.
        page.evaluate(
            """() => {
              for (const button of document.querySelectorAll('.settings-nav button')) button.click();
              document.querySelector('.settings-nav button[data-cat="appearance"]').click();
            }"""
        )
        page.wait_for_timeout(240)
        audit = page.evaluate(
            """() => {
              const pageEl = document.querySelector('.page');
              const parse = (s) => (s.match(/[\\d.]+/g) || []).slice(0, 3).map(Number);
              const lum = (c) => {
                const v = c.map((x) => x / 255).map((x) => x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4);
                return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2];
              };
              const ratio = (a, b) => {
                const x = lum(parse(a)), y = lum(parse(b));
                return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
              };
              const activeButton = document.querySelector('.settings-nav button[aria-selected="true"]');
              const activeSmall = activeButton?.querySelector('small');
              const textOf = (ids) => ids.split(/\\s+/).filter(Boolean)
                .map((id) => document.getElementById(id)?.textContent || '').join(' ').trim();
              const controls = [...document.querySelectorAll(
                '.settings-cat input:not([type="hidden"]):not([type="file"]), .settings-cat select, .settings-cat textarea'
              )];
              const unnamedControls = controls.map((el) => {
                const ariaLabel = (el.getAttribute('aria-label') || '').trim();
                const labelledBy = textOf(el.getAttribute('aria-labelledby') || '');
                const labels = [...(el.labels || [])].map((x) => x.textContent || '').join(' ').trim();
                return (ariaLabel || labelledBy || labels) ? null : {
                  id: el.id,
                  cls: String(el.className || '').slice(0, 60),
                  type: el.getAttribute('type') || ''
                };
              }).filter(Boolean);
              const small = [...document.querySelectorAll('.settings-page *')].filter((el) => {
                if (!el.offsetParent || !el.textContent.trim()) return false;
                if ([...el.children].some((c) => c.textContent.trim())) return false;
                const n = parseFloat(getComputedStyle(el).fontSize);
                return n > 0 && n < 11.9;
              }).map((el) => ({
                cls: String(el.className),
                size: getComputedStyle(el).fontSize,
                text: el.textContent.trim().slice(0, 24)
              }));
              return {
                url: location.href,
                title: document.title,
                categories: [...document.querySelectorAll('.settings-nav button')].map((x) => x.dataset.cat),
                activeCategory: document.querySelector('.settings-nav button[aria-selected="true"]')?.dataset.cat,
                hasLegacyToolbar: !!document.querySelector('.settings-toolbar'),
                accentSource: document.documentElement.dataset.accentSource,
                accent: getComputedStyle(document.documentElement).getPropertyValue('--accent').trim(),
                activeSubtitleRatio: activeSmall ? ratio(getComputedStyle(activeSmall).color, getComputedStyle(activeButton).backgroundColor) : 0,
                activeSubtitleOpacity: activeSmall ? Number(getComputedStyle(activeSmall).opacity) : 0,
                hasThemeToggle: !!document.querySelector('#aTheme'),
                hasStyleToggle: !!document.querySelector('#aStyle'),
                hasAccentPicker: !!document.querySelector('#aAccent'),
                appearanceHasHint: !!document.querySelector('#set-panel-appearance .settings-group-head span'),
                appearanceHasNote: !!document.querySelector('#set-panel-appearance .settings-note'),
                hasRemovedAppearanceControls: !!document.querySelector('#aRadius, #aSheen'),
                pollMin: document.querySelector('#sPoll')?.min || '',
                pollMax: document.querySelector('#sPoll')?.max || '',
                hasRetiredOrderMode: !!document.querySelector('#sOrderMode'),
                pageOverflow: pageEl.scrollWidth - pageEl.clientWidth,
                controlCount: controls.length,
                controlIds: controls.map((el) => el.id),
                uniqueControlIds: new Set(controls.map((el) => el.id)).size,
                transparencyValue: document.querySelector('#aTransparency')?.value,
                blurValue: document.querySelector('#aBlur')?.value,
                wallPosValue: document.querySelector('#aWallPos')?.value,
                transparencyValueText: document.querySelector('#aTransparency')?.getAttribute('aria-valuetext'),
                blurValueText: document.querySelector('#aBlur')?.getAttribute('aria-valuetext'),
                hasWallVeil: !!document.querySelector('#aWallVeil'),
                unnamedControls,
                small
              };
            }"""
        )
        check(
            "settings.embedded_system_first_accessible",
            audit["url"].endswith("/index.html")
            and audit["title"].startswith("设置")
            and audit["categories"] == ["appearance", "notify", "grab", "system", "maintenance"]
            and audit["activeCategory"] == "appearance"
            and not audit["hasLegacyToolbar"]
            and audit["accentSource"] == "fixed"
            and audit["accent"] == "#007aff"
            and audit["activeSubtitleRatio"] >= 4.5
            and audit["activeSubtitleOpacity"] == 1
            and not audit["hasThemeToggle"]
            and not audit["hasStyleToggle"]
            and not audit["hasAccentPicker"]
            and not audit["appearanceHasHint"]
            and not audit["appearanceHasNote"]
            and not audit["hasRemovedAppearanceControls"]
            and audit["pollMin"] == "1"
            and audit["pollMax"] == "60"
            and not audit["hasRetiredOrderMode"]
            and audit["pageOverflow"] <= 1
            and audit["controlCount"] == 17
            and all(audit["controlIds"])
            and audit["uniqueControlIds"] == 17
            and audit["transparencyValue"] == "32"
            and audit["blurValue"] == "30"
            and audit["wallPosValue"] == "center"
            and not audit["hasWallVeil"]
            and audit["transparencyValueText"] == "32%"
            and audit["blurValueText"] == "30px"
            and len(audit["unnamedControls"]) == 0
            and len(audit["small"]) == 0,
            audit,
        )
        shot("09_settings_embedded_light.png")

        page.select_option("#aWall", "custom")
        page.wait_for_timeout(180)
        custom_picker = page.evaluate(
            """() => {
              const rows = [...document.querySelectorAll('#set-panel-appearance .settings-row')];
              const bg = rows.findIndex((row) => row.querySelector('.settings-label span')?.textContent.trim() === '背景');
              const picker = document.querySelector('#aWRow');
              const button = document.querySelector('#aWallPick');
              return {
                adjacent: rows.indexOf(picker) === bg + 1,
                visible: !picker.hidden && button.getBoundingClientRect().height > 0,
                label: button.textContent.trim(),
                accept: document.querySelector('#aWallFile').accept,
              };
            }"""
        )
        check(
            "settings.custom_wallpaper_picker_immediately_follows_background",
            custom_picker["adjacent"]
            and custom_picker["visible"]
            and custom_picker["label"] == "选择图片"
            and custom_picker["accept"] == "image/*",
            custom_picker,
        )
        with page.expect_file_chooser() as chooser_info:
            page.locator("#aWallPick").click()
        one_pixel_png = base64.b64decode(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
        )
        chooser_info.value.set_files(
            {"name": "wallpaper.png", "mimeType": "image/png", "buffer": one_pixel_png}
        )
        page.wait_for_function(
            """() => (JSON.parse(localStorage.getItem('x12306.appear') || '{}').custom || '').startsWith('data:image/jpeg;base64,')""",
            timeout=10000,
        )
        custom_wall = page.evaluate(
            """() => {
              const a = JSON.parse(localStorage.getItem('x12306.appear') || '{}');
              return {
                wall: document.body.dataset.wall,
                storedWall: a.wall,
                prefix: String(a.custom || '').slice(0, 23),
                length: String(a.custom || '').length,
                css: document.body.style.getPropertyValue('--wall-img').slice(0, 32),
              };
            }"""
        )
        check(
            "settings.custom_wallpaper_file_preview_and_save",
            custom_wall["wall"] == "custom"
            and custom_wall["storedWall"] == "custom"
            and custom_wall["prefix"] == "data:image/jpeg;base64,"
            and custom_wall["length"] < 3_600_000
            and custom_wall["css"].startswith("url("),
            custom_wall,
        )
        page.reload(wait_until="domcontentloaded")
        page.wait_for_timeout(650)
        custom_reloaded = page.evaluate(
            """() => {
              const a = JSON.parse(localStorage.getItem('x12306.appear') || '{}');
              return {
                wall: document.body.dataset.wall,
                custom: String(a.custom || '').startsWith('data:image/jpeg;base64,'),
              };
            }"""
        )
        check(
            "settings.custom_wallpaper_persists_reload",
            custom_reloaded == {"wall": "custom", "custom": True},
            custom_reloaded,
        )
        page.evaluate("() => window.openSettingsPage()")
        page.wait_for_timeout(260)
        page.select_option("#aWall", "image")
        page.wait_for_timeout(160)

        page.locator('.settings-nav button[data-cat="system"]').click()
        page.wait_for_timeout(240)
        system_storage = page.evaluate(
            """() => {
              const row = document.querySelector('#set-panel-system .settings-row');
              const path = document.querySelector('#storagePath');
              const button = document.querySelector('#storageChoose');
              const control = document.querySelector('#set-panel-system .storage-control');
              return {
                path: path?.textContent.trim() || '',
                title: path?.title || '',
                mode: document.querySelector('#storageMode')?.textContent.trim() || '',
                button: button?.textContent.trim() || '',
                disabled: !!button?.disabled,
                controlWidth: control?.getBoundingClientRect().width || 0,
                rowOverflow: row ? row.scrollWidth - row.clientWidth : 0,
                pathFont: parseFloat(getComputedStyle(path).fontSize),
                modeFont: parseFloat(getComputedStyle(document.querySelector('#storageMode')).fontSize),
              };
            }"""
        )
        check(
            "settings.storage_location_is_live_and_actionable",
            system_storage["path"].endswith("\\backend")
            and system_storage["title"] == system_storage["path"]
            and system_storage["mode"] == "默认位置"
            and system_storage["button"] == "更改位置"
            and not system_storage["disabled"]
            and system_storage["controlWidth"] > 200
            and system_storage["rowOverflow"] <= 1
            and system_storage["pathFont"] >= 11.9
            and system_storage["modeFont"] >= 11.9,
            system_storage,
        )
        page.locator("#storageChoose").click()
        page.wait_for_timeout(320)
        storage_changed = page.evaluate(
            """() => ({
              path: document.querySelector('#storagePath')?.textContent.trim() || '',
              mode: document.querySelector('#storageMode')?.textContent.trim() || '',
              toast: document.querySelector('#toast')?.textContent.trim() || '',
              button: document.querySelector('#storageChoose')?.textContent.trim() || '',
              disabled: !!document.querySelector('#storageChoose')?.disabled,
              overflow: document.querySelector('#set-panel-system .settings-row')?.scrollWidth
                - document.querySelector('#set-panel-system .settings-row')?.clientWidth,
            })"""
        )
        check(
            "settings.storage_change_updates_location_immediately",
            storage_changed["path"].endswith("\\selected")
            and storage_changed["mode"] == "自定义位置"
            and "数据已迁移" in storage_changed["toast"]
            and storage_changed["button"] == "更改位置"
            and not storage_changed["disabled"]
            and storage_changed["overflow"] <= 1,
            storage_changed,
        )
        shot("09a_settings_storage_changed.png")
        page.locator('.settings-nav button[data-cat="appearance"]').click()
        page.wait_for_timeout(120)

        page.locator('.settings-nav button[data-cat="notify"]').click()
        page.wait_for_timeout(180)
        category_state = page.evaluate(
            """() => ({
              active: document.querySelector('.settings-nav button[aria-selected="true"]')?.dataset.cat,
              visible: !document.querySelector('#set-panel-notify')?.classList.contains('hidden')
                && document.querySelector('#set-panel-notify')?.getAttribute('aria-hidden') === 'false',
              url: location.href
            })"""
        )
        page.locator('.settings-nav button[data-cat="appearance"]').click()
        page.wait_for_timeout(120)
        check(
            "settings.categories_switch_without_navigation",
            category_state["active"] == "notify"
            and category_state["visible"]
            and category_state["url"].endswith("/index.html")
            and len(context.pages) == pages_before,
            category_state,
        )
        page.wait_for_timeout(2600)
        page.locator('.settings-nav button[data-cat="grab"]').click()
        page.wait_for_timeout(160)
        shot("09b_settings_grab_interval.png")
        page.locator('.settings-nav button[data-cat="appearance"]').click()
        page.wait_for_timeout(100)

        initial_material = page.evaluate(
            """() => {
              const read = (sel) => {
                const s = getComputedStyle(document.querySelector(sel));
                return {
                  bg: s.backgroundColor,
                  blur: s.backdropFilter || s.webkitBackdropFilter,
                  image: s.backgroundImage
                };
              };
              return {
                glassRgb: getComputedStyle(document.documentElement).getPropertyValue('--glass-rgb').trim(),
                main: read('.main'),
                top: read('.topbar'),
                side: read('.sidebar'),
                card: read('.settings-group.card'),
                logbar: read('.logbar'),
                settingsNav: read('.settings-nav')
              };
            }"""
        )
        content_surfaces = [
            initial_material["main"],
            initial_material["card"],
            initial_material["logbar"],
        ]
        floating_surfaces = [
            initial_material["top"],
            initial_material["side"],
            initial_material["settingsNav"],
        ]
        check(
            "material.all_surfaces_are_direct_transparent_and_frosted",
            initial_material["glassRgb"] == "255, 255, 255"
            and all(s["bg"].startswith("rgba(255, 255, 255,") for s in content_surfaces + floating_surfaces)
            and all("blur(" in s["blur"] for s in content_surfaces + floating_surfaces),
            initial_material,
        )

        page.evaluate(
            """async () => {
              const a = await import('./components/system-accent.js');
              document.documentElement.dataset.theme = 'dark';
              a.applySystemAccent(document.documentElement, '', false);
            }"""
        )
        page.wait_for_timeout(220)
        dark_system = page.evaluate(
            """() => {
              const main = getComputedStyle(document.querySelector('.main'));
              const label = getComputedStyle(document.documentElement).getPropertyValue('--label').trim();
              const page = getComputedStyle(document.querySelector('.settings-page'));
              return {
                theme: document.documentElement.dataset.theme,
                label,
                mainBg: main.backgroundColor,
                mainImage: main.backgroundImage,
                pageColor: page.color
              };
            }"""
        )
        check(
            "material.dark_system_keeps_light_neutral_white_glass",
            dark_system["theme"] == "dark"
            and dark_system["label"] == "#000000"
            and dark_system["mainBg"].startswith("rgba(255, 255, 255,")
            and "radial-gradient" in dark_system["mainImage"],
            dark_system,
        )
        shot("10_settings_embedded_dark_system.png")

        page.evaluate(
            """() => {
              const transparency = document.querySelector('#aTransparency');
              const blur = document.querySelector('#aBlur');
              const wallPos = document.querySelector('#aWallPos');
              transparency.value = '38';
              transparency.dispatchEvent(new Event('input', { bubbles: true }));
              blur.value = '12';
              blur.dispatchEvent(new Event('input', { bubbles: true }));
              wallPos.value = 'bottom';
              wallPos.dispatchEvent(new Event('change', { bubbles: true }));
              transparency.dispatchEvent(new Event('change', { bubbles: true }));
              blur.dispatchEvent(new Event('change', { bubbles: true }));
            }"""
        )
        page.wait_for_timeout(240)
        live_material = page.evaluate(
            """() => {
              const read = (sel) => {
                const s = getComputedStyle(document.querySelector(sel));
                return {
                  bg: s.backgroundColor,
                  blur: s.backdropFilter || s.webkitBackdropFilter,
                  radius: s.borderRadius
                };
              };
              const root = getComputedStyle(document.documentElement);
              return {
                main: read('.main'),
                top: read('.topbar'),
                card: read('.settings-group.card'),
                logbar: read('.logbar'),
                settingsNav: read('.settings-nav'),
                root: {
                  radius: root.getPropertyValue('--ui-radius').trim(),
                  panelRadius: root.getPropertyValue('--radius-panel').trim(),
                  sheenGlass: root.getPropertyValue('--sheen-glass').trim(),
                  sheenCard: root.getPropertyValue('--sheen-card').trim(),
                  wallPos: root.getPropertyValue('--wall-pos').trim()
                },
                stored: JSON.parse(localStorage.getItem('x12306.appear') || '{}')
              };
            }"""
        )
        check(
            "settings.material_controls_live_preview_main_top_and_components",
            abs(rgba_alpha(live_material["main"]["bg"]) - 0.62) < 0.02
            and abs(rgba_alpha(live_material["top"]["bg"]) - 0.62) < 0.02
            and abs(rgba_alpha(live_material["card"]["bg"]) - 0.62) < 0.02
            and abs(rgba_alpha(live_material["logbar"]["bg"]) - 0.62) < 0.02
            and abs(rgba_alpha(live_material["settingsNav"]["bg"]) - 0.62) < 0.02
            and "12px" in live_material["main"]["blur"]
            and "12px" in live_material["top"]["blur"]
            and "12px" in live_material["card"]["blur"]
            and "12px" in live_material["logbar"]["blur"]
            and "12px" in live_material["settingsNav"]["blur"]
            and live_material["main"]["radius"] == "22px"
            and live_material["top"]["radius"] == "22px"
            and live_material["card"]["radius"] == "22px"
            and live_material["root"]["radius"] == "22px"
            and live_material["root"]["panelRadius"] == "20px"
            and live_material["root"]["sheenGlass"] == "0.149"
            and live_material["root"]["sheenCard"] == "0.124"
            and live_material["root"]["wallPos"] == "center bottom"
            and live_material["stored"].get("transparency") == 38
            and live_material["stored"].get("blur") == 12
            and live_material["stored"].get("radius") == 22
            and live_material["stored"].get("sheen") == 50
            and "wallVeil" not in live_material["stored"]
            and live_material["stored"].get("wallPos") == "bottom",
            live_material,
        )

        page.reload(wait_until="domcontentloaded")
        page.wait_for_timeout(650)
        persisted = page.evaluate(
            """() => {
              const read = (sel) => {
                const s = getComputedStyle(document.querySelector(sel));
                return {bg: s.backgroundColor, blur: s.backdropFilter || s.webkitBackdropFilter, radius: s.borderRadius};
              };
              const root = getComputedStyle(document.documentElement);
              return {
                activeNav: document.querySelector('.side-nav .nav-item.active')?.dataset.page,
                main: read('.main'),
                top: read('.topbar'),
                logbar: read('.logbar'),
                root: {
                  sheenGlass: root.getPropertyValue('--sheen-glass').trim(),
                  wallPos: root.getPropertyValue('--wall-pos').trim()
                }
              };
            }"""
        )
        check(
            "settings.material_controls_persist_reload",
            persisted["activeNav"] == "grab"
            and abs(rgba_alpha(persisted["main"]["bg"]) - 0.62) < 0.02
            and abs(rgba_alpha(persisted["top"]["bg"]) - 0.62) < 0.02
            and abs(rgba_alpha(persisted["logbar"]["bg"]) - 0.62) < 0.02
            and "12px" in persisted["main"]["blur"]
            and "12px" in persisted["top"]["blur"]
            and "12px" in persisted["logbar"]["blur"]
            and persisted["main"]["radius"] == "22px"
            and persisted["top"]["radius"] == "22px"
            and persisted["root"]["sheenGlass"] == "0.149"
            and persisted["root"]["wallPos"] == "center bottom",
            persisted,
        )

        # Both the visible sidebar entry and the native compatibility bridge
        # must navigate this same renderer, never create another window.
        page.locator("#btnSettings").click()
        page.wait_for_timeout(260)
        embedded_again = page.evaluate(
            """() => ({
              url: location.href,
              visible: !!document.querySelector('.settings-page'),
              active: document.querySelector('#btnSettings')?.classList.contains('active')
            })"""
        )
        page.locator('.side-nav [data-page="grab"]').click()
        page.wait_for_timeout(220)
        page.evaluate("() => window.api.settingsOpen()")
        page.wait_for_timeout(320)
        ipc_entry = page.evaluate(
            """() => ({
              url: location.href,
              visible: !!document.querySelector('.settings-page'),
              active: document.querySelector('#btnSettings')?.classList.contains('active')
            })"""
        )
        check(
            "settings.sidebar_and_native_bridge_reuse_main_window",
            embedded_again["url"].endswith("/index.html")
            and embedded_again["visible"]
            and embedded_again["active"]
            and ipc_entry["url"].endswith("/index.html")
            and ipc_entry["visible"]
            and ipc_entry["active"]
            and len(context.pages) == pages_before,
            {
                "sidebar": embedded_again,
                "nativeBridge": ipc_entry,
                "pages": [x.url for x in context.pages],
            },
        )

        page.evaluate(
            """(saved) => {
              if (saved.appear === null) localStorage.removeItem('x12306.appear');
              else localStorage.setItem('x12306.appear', saved.appear);
              if (saved.pane === null) localStorage.removeItem('x12306.settingsPane');
              else localStorage.setItem('x12306.settingsPane', saved.pane);
            }""",
            saved_storage,
        )
        page.reload(wait_until="domcontentloaded")
        page.wait_for_timeout(500)
        check("settings.no_console_errors", len(errors) == 0, errors)
        check(
            "settings.no_additional_electron_window",
            len(context.pages) == pages_before,
            [x.url for x in context.pages],
        )
        browser.close()

    print("SUMMARY", json.dumps({"failed": failures}, ensure_ascii=False))
    return 1 if failures else 0


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    raise SystemExit(main())
