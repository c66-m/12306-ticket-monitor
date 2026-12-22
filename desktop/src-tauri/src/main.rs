#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod backend;
mod storage;
mod system;

use backend::{Backend, RpcFailure};
use serde_json::{json, Value};
use std::path::PathBuf;
use tauri::webview::PageLoadEvent;
use tauri::{
    AppHandle, Emitter, Manager, RunEvent, State, Theme, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent,
};

#[tauri::command]
async fn rpc_call(
    app: AppHandle,
    backend: State<'_, Backend>,
    method: String,
    params: Option<Value>,
) -> Result<Value, RpcFailure> {
    backend
        .call(&app, method, params.unwrap_or_else(|| json!({})))
        .await
}

#[tauri::command]
fn system_appearance(window: WebviewWindow) -> system::SystemAppearance {
    let dark = window
        .theme()
        .map(|theme| theme == Theme::Dark)
        .unwrap_or(false);
    system::SystemAppearance::current(dark)
}

#[tauri::command]
fn window_action(window: WebviewWindow, action: String) -> Result<(), String> {
    match action.as_str() {
        "min" => window.minimize(),
        "max" => {
            if window.is_maximized().map_err(|e| e.to_string())? {
                window.unmaximize()
            } else {
                window.maximize()
            }
        }
        "full" => {
            let full = window.is_fullscreen().map_err(|e| e.to_string())?;
            window.set_fullscreen(!full)
        }
        "close" => window.close(),
        _ => return Err("无效的窗口操作".to_string()),
    }
    .map_err(|error| error.to_string())
}

#[tauri::command]
fn toggle_pin(window: WebviewWindow) -> Result<bool, String> {
    let on = !window.is_always_on_top().map_err(|e| e.to_string())?;
    window.set_always_on_top(on).map_err(|e| e.to_string())?;
    let event = if window.label() == "mini" {
        "mini-pin"
    } else {
        "win-pin"
    };
    window.emit(event, on).map_err(|e| e.to_string())?;
    Ok(on)
}

#[tauri::command]
fn mini_action(window: WebviewWindow, action: String) -> Result<(), String> {
    match action.as_str() {
        "min" => window.minimize().map_err(|e| e.to_string()),
        "top" => {
            let on = !window.is_always_on_top().map_err(|e| e.to_string())?;
            window.set_always_on_top(on).map_err(|e| e.to_string())?;
            window.emit("mini-pin", on).map_err(|e| e.to_string())
        }
        "close" => window.close().map_err(|e| e.to_string()),
        _ => Err("无效的小窗操作".to_string()),
    }
}

#[tauri::command]
async fn open_mini(app: AppHandle, _appear: Option<String>) -> Result<bool, String> {
    if let Some(mini) = app.get_webview_window("mini") {
        if mini.is_minimized().unwrap_or(false) {
            let _ = mini.unminimize();
        }
        let _ = mini.show();
        let _ = mini.set_focus();
        return Ok(true);
    }
    let mini = WebviewWindowBuilder::new(
        &app,
        "mini",
        // 两个 WebView 共用同一自定义协议原点与 Local Storage。外观数据直接
        // 共享，避免把数 MiB 壁纸塞进 URL 后触发 WebView2 地址长度限制。
        WebviewUrl::App(PathBuf::from("mini.html")),
    )
    .title("12306 抢票小窗")
    .inner_size(460.0, 420.0)
    .min_inner_size(340.0, 260.0)
    .decorations(false)
    .transparent(true)
    .shadow(false)
    .build()
    .map_err(|error| error.to_string())?;
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.hide();
    }
    let _ = mini.show();
    Ok(true)
}

fn restore_main(app: &AppHandle) {
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.show();
        let _ = main.unminimize();
        let _ = main.set_focus();
        let _ = main.eval("window.refreshAll && window.refreshAll()");
    }
}

#[tauri::command]
fn close_mini(app: AppHandle) -> Result<bool, String> {
    if let Some(mini) = app.get_webview_window("mini") {
        mini.close().map_err(|error| error.to_string())?;
    }
    restore_main(&app);
    Ok(true)
}

#[tauri::command]
fn settings_open(app: AppHandle) -> Result<bool, String> {
    let Some(main) = app.get_webview_window("main") else {
        return Err("主窗口不存在".to_string());
    };
    let _ = main.show();
    let _ = main.unminimize();
    let _ = main.set_focus();
    main.eval("window.openSettingsPage && window.openSettingsPage()")
        .map_err(|error| error.to_string())?;
    Ok(true)
}

#[tauri::command]
fn storage_info(app: AppHandle, backend: State<'_, Backend>) -> storage::StorageInfo {
    let context = backend.storage_context(&app);
    storage::resolve_storage(&context).info()
}

#[tauri::command]
fn legacy_appearance(app: AppHandle, backend: State<'_, Backend>) -> Option<String> {
    let context = backend.storage_context(&app);
    storage::read_legacy_appearance(&context.user_data)
}

#[tauri::command]
async fn storage_choose(app: AppHandle, backend: State<'_, Backend>) -> Result<Value, String> {
    use tauri_plugin_dialog::DialogExt;

    let context = backend.storage_context(&app);
    let current = storage::resolve_storage(&context);
    let picked = app
        .dialog()
        .file()
        .set_title("选择应用数据储存位置")
        .set_directory(current.root.clone())
        .blocking_pick_folder();
    let Some(picked) = picked else {
        return Ok(json!({
            "ok": true,
            "cancelled": true,
            "info": current.info(),
        }));
    };
    let chosen = picked
        .into_path()
        .map_err(|error| format!("无法解析所选文件夹：{error}"))?;

    let target = match storage::validate_target(&chosen, &current) {
        Ok(path) => path,
        Err(error) => {
            return Ok(json!({
                "ok": false,
                "error": error,
                "info": current.info(),
            }));
        }
    };
    backend.stop_for_storage_change(&app).await;
    let migration = storage::migrate_storage(&current, &target);
    let target_root = match migration {
        Ok(root) => root,
        Err(error) => {
            backend.restart_after_storage_change(&app);
            return Ok(json!({
                "ok": false,
                "error": error,
                "info": current.info(),
            }));
        }
    };
    if let Err(error) = storage::write_preference(&context.user_data, &target_root) {
        storage::rollback_target(&target_root);
        backend.restart_after_storage_change(&app);
        return Ok(json!({
            "ok": false,
            "error": error,
            "info": current.info(),
        }));
    }
    backend.restart_after_storage_change(&app);
    let next = storage::resolve_storage(&context).info();
    Ok(json!({ "ok": true, "info": next }))
}

fn broadcast_appearance(app: &AppHandle) {
    let Some(main) = app.get_webview_window("main") else {
        return;
    };
    let dark = main
        .theme()
        .map(|theme| theme == Theme::Dark)
        .unwrap_or(false);
    let info = system::SystemAppearance::current(dark);
    let _ = app.emit("sys-appearance", info);
    let _ = app.emit("sys-theme", dark);
}

fn main() {
    #[cfg(windows)]
    if std::env::var_os("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS").is_none() {
        // WebView2 由系统提供，不再打包 Chromium，但仍可能常驻后台联网、
        // 同步、崩溃上报与无上限缓存。关闭桌面界面用不到的能力，保留 GPU
        // 合成，避免毛玻璃和动效退化为软件绘制。
        std::env::set_var(
            "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
            "--disable-background-networking --disable-component-update \
             --disable-sync --disable-extensions --disable-default-apps \
             --disable-breakpad --no-first-run --disable-spell-check \
             --disk-cache-size=67108864 --media-cache-size=33554432 \
             --disable-features=Translate,MediaRouter,OptimizationHints",
        );
    }

    let application = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            restore_main(app);
        }))
        .plugin(tauri_plugin_dialog::init())
        .manage(Backend::new())
        .setup(|app| {
            let backend = app.state::<Backend>().inner().clone();
            backend.start(&app.handle());
            Ok(())
        })
        .on_page_load(|webview, payload| {
            if matches!(payload.event(), PageLoadEvent::Finished) {
                let app = webview.app_handle();
                app.state::<Backend>().inner().resend_ready_if_ready(app);
            }
        })
        .on_window_event(|window, event| match event {
            WindowEvent::CloseRequested { api, .. } if window.label() == "main" => {
                api.prevent_close();
                let app = window.app_handle().clone();
                let backend = app.state::<Backend>().inner().clone();
                tauri::async_runtime::spawn(async move {
                    if backend.shutdown(&app).await {
                        app.exit(0);
                    }
                });
            }
            WindowEvent::Destroyed if window.label() == "mini" => {
                restore_main(window.app_handle());
            }
            WindowEvent::ThemeChanged(_) => broadcast_appearance(window.app_handle()),
            _ => {}
        })
        .invoke_handler(tauri::generate_handler![
            rpc_call,
            system_appearance,
            window_action,
            toggle_pin,
            mini_action,
            open_mini,
            close_mini,
            settings_open,
            storage_info,
            legacy_appearance,
            storage_choose,
        ])
        .build(tauri::generate_context!())
        .expect("无法启动 12306 车票监控桌面外壳");

    application.run(|app, event| {
        if let RunEvent::ExitRequested { api, .. } = event {
            let backend = app.state::<Backend>().inner().clone();
            if !backend.is_shutting_down() {
                api.prevent_exit();
                let handle = app.clone();
                tauri::async_runtime::spawn(async move {
                    if backend.shutdown(&handle).await {
                        handle.exit(0);
                    }
                });
            }
        }
    });
}
