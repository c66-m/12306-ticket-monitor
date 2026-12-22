use crate::storage::{prepare_runtime_dirs, resolve_storage, StorageContext};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, Runtime};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{ChildStdin, Command};
use tokio::sync::oneshot;

#[derive(Clone, Debug, Serialize)]
pub struct RpcFailure {
    pub message: String,
    pub code: Option<String>,
    pub evidence: Option<Value>,
}

impl RpcFailure {
    fn message(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            code: None,
            evidence: None,
        }
    }
}

#[derive(Debug)]
struct ProcessInfo {
    pid: u32,
    generation: u64,
}

struct PendingCall {
    generation: u64,
    sender: oneshot::Sender<Result<Value, RpcFailure>>,
}

fn backend_command(
    packaged: bool,
    python_env: Option<&str>,
    app_dir: &Path,
) -> (PathBuf, Vec<String>) {
    // 打包版以随包后端为唯一可信入口。外部 PYTHON 可能指向任意版本，
    // 且打包根目录没有 api.py，误用后会让后端反复启动失败。
    if packaged {
        return (app_dir.join("api.exe"), Vec::new());
    }
    if let Some(python) = python_env.filter(|value| !value.trim().is_empty()) {
        return (
            PathBuf::from(python),
            vec!["-X".to_string(), "utf8".to_string(), "api.py".to_string()],
        );
    }
    (
        PathBuf::from("python"),
        vec!["-X".to_string(), "utf8".to_string(), "api.py".to_string()],
    )
}

#[derive(Default)]
struct BackendState {
    stdin: Option<Arc<tokio::sync::Mutex<ChildStdin>>>,
    process: Option<ProcessInfo>,
    ready_generation: Option<u64>,
    pending: HashMap<u64, PendingCall>,
    next_id: u64,
    next_generation: u64,
}

struct BackendShared {
    state: Mutex<BackendState>,
    lifecycle: Mutex<()>,
    restart_delay_ms: AtomicU64,
    restart_token: AtomicU64,
    restart_scheduled: AtomicBool,
    restart_suppressed: AtomicBool,
    shutting_down: AtomicBool,
}

#[derive(Clone)]
pub struct Backend {
    shared: Arc<BackendShared>,
}

impl Backend {
    pub fn new() -> Self {
        Self {
            shared: Arc::new(BackendShared {
                state: Mutex::new(BackendState {
                    next_id: 1,
                    next_generation: 1,
                    ..BackendState::default()
                }),
                lifecycle: Mutex::new(()),
                restart_delay_ms: AtomicU64::new(500),
                restart_token: AtomicU64::new(0),
                restart_scheduled: AtomicBool::new(false),
                restart_suppressed: AtomicBool::new(false),
                shutting_down: AtomicBool::new(false),
            }),
        }
    }

    pub fn is_shutting_down(&self) -> bool {
        self.shared.shutting_down.load(Ordering::SeqCst)
    }

    pub fn storage_context(&self, app: &AppHandle) -> StorageContext {
        let user_data = user_data_dir();
        let resource_api = app
            .path()
            .resource_dir()
            .ok()
            .map(|dir| dir.join("backend").join("api.exe"));
        let portable_api = std::env::current_exe()
            .ok()
            .and_then(|exe| exe.parent().map(Path::to_path_buf))
            .map(|dir| dir.join("backend").join("api.exe"));
        // 安装包资源目录与便携版 `<程序目录>/backend/api.exe` 都可用；前者
        // 供 MSI/NSIS，后者允许解压即运行。只认可真实存在的后端文件。
        let packaged_api = [resource_api, portable_api]
            .into_iter()
            .flatten()
            .find(|path| path.is_file());
        let packaged = packaged_api.is_some();
        let app_dir = packaged_api
            .and_then(|path| path.parent().map(Path::to_path_buf))
            .unwrap_or_else(project_root);
        StorageContext {
            packaged,
            user_data,
            app_dir,
        }
    }

    pub fn start(&self, app: &AppHandle) -> bool {
        let _lifecycle = self.shared.lifecycle.lock().unwrap();
        self.start_locked(app)
    }

    /// 调用方必须持有 `lifecycle` 锁，保证迁移数据与定时重启不会同时拉起两个
    /// Python。返回 true 表示已有或新进程已经进入运行态。
    fn start_locked(&self, app: &AppHandle) -> bool {
        if self.shared.shutting_down.load(Ordering::SeqCst) {
            return false;
        }
        if self.shared.state.lock().unwrap().process.is_some() {
            return true;
        }
        let context = self.storage_context(app);
        let storage = resolve_storage(&context);
        if let Err(error) = prepare_runtime_dirs(&storage) {
            emit_log(app, format!("[系统] 无法准备应用目录：{error}"), "err");
            self.schedule_restart(app.clone());
            return false;
        }

        let python_env = std::env::var("PYTHON").ok();
        let (program, args) =
            backend_command(context.packaged, python_env.as_deref(), &context.app_dir);

        let mut command = Command::new(&program);
        command
            .args(&args)
            .current_dir(&context.app_dir)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .env("PYTHONIOENCODING", "utf-8")
            .env("PYTHONUTF8", "1")
            .kill_on_drop(true);
        if context.packaged || storage.custom {
            command
                .env("T12306_DATA_DIR", &storage.data)
                .env("T12306_CONFIG_DIR", &storage.config)
                .env("T12306_LOG_DIR", &storage.logs);
        }
        #[cfg(windows)]
        {
            command.creation_flags(0x0800_0000);
        }

        let mut child = match command.spawn() {
            Ok(child) => child,
            Err(error) => {
                emit_log(app, format!("[系统] Python 后端启动失败：{error}"), "err");
                self.schedule_restart(app.clone());
                return false;
            }
        };
        let Some(pid) = child.id() else {
            emit_log(app, "[系统] Python 后端启动失败：未取得进程号", "err");
            self.schedule_restart(app.clone());
            return false;
        };
        let Some(stdin) = child.stdin.take() else {
            emit_log(app, "[系统] Python 后端启动失败：stdin 管道不可用", "err");
            let _ = child.start_kill();
            self.schedule_restart(app.clone());
            return false;
        };
        let Some(stdout) = child.stdout.take() else {
            emit_log(app, "[系统] Python 后端启动失败：stdout 管道不可用", "err");
            let _ = child.start_kill();
            self.schedule_restart(app.clone());
            return false;
        };
        let Some(stderr) = child.stderr.take() else {
            emit_log(app, "[系统] Python 后端启动失败：stderr 管道不可用", "err");
            let _ = child.start_kill();
            self.schedule_restart(app.clone());
            return false;
        };

        let stdin = Arc::new(tokio::sync::Mutex::new(stdin));
        let generation = {
            let mut state = self.shared.state.lock().unwrap();
            let generation = state.next_generation;
            state.next_generation = state.next_generation.saturating_add(1);
            state.stdin = Some(stdin);
            state.process = Some(ProcessInfo { pid, generation });
            state.ready_generation = None;
            generation
        };

        let stdout_app = app.clone();
        let stdout_backend = self.clone();
        tauri::async_runtime::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                if line.trim().is_empty() {
                    continue;
                }
                match serde_json::from_str::<Value>(&line) {
                    Ok(message) => stdout_backend.route_message(&stdout_app, generation, message),
                    Err(_) => emit_log(&stdout_app, line, "info"),
                }
            }
        });

        let stderr_app = app.clone();
        tauri::async_runtime::spawn(async move {
            let mut lines = BufReader::new(stderr).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                emit_stderr(&stderr_app, line);
            }
        });

        let wait_app = app.clone();
        let wait_backend = self.clone();
        tauri::async_runtime::spawn(async move {
            let status = child.wait().await;
            let code = status.ok().and_then(|value| value.code());
            wait_backend.process_ended(&wait_app, generation, code);
        });
        true
    }

    fn route_message(&self, app: &AppHandle, generation: u64, message: Value) {
        if let Some(id) = message.get("id").and_then(Value::as_u64) {
            let response = match message.get("error") {
                Some(error) => Err(RpcFailure {
                    message: error
                        .get("message")
                        .and_then(Value::as_str)
                        .map(str::to_owned)
                        .unwrap_or_else(|| error.to_string()),
                    code: error.get("code").and_then(Value::as_str).map(str::to_owned),
                    evidence: error.get("evidence").cloned(),
                }),
                None => Ok(message.get("result").cloned().unwrap_or(Value::Null)),
            };
            let pending = {
                let mut state = self.shared.state.lock().unwrap();
                match state.pending.get(&id) {
                    Some(call) if call.generation == generation => state.pending.remove(&id),
                    _ => None,
                }
            };
            if let Some(pending) = pending {
                let _ = pending.sender.send(response);
            }
            return;
        }
        if let Some(method) = message.get("method").and_then(Value::as_str) {
            let active = {
                let mut state = self.shared.state.lock().unwrap();
                let active = state
                    .process
                    .as_ref()
                    .is_some_and(|process| process.generation == generation);
                if active && method == "ready" {
                    state.ready_generation = Some(generation);
                }
                active
            };
            if !active {
                return;
            }
            // 只有 Python 明确发出 ready 才算真正初始化完成。放在这里还能保证
            // 连续启动失败继续使用指数退避，而不会被“进程能创建”误判为稳定。
            if method == "ready" {
                self.shared.restart_delay_ms.store(500, Ordering::Relaxed);
            }
            emit_push(
                app,
                method,
                message.get("params").cloned().unwrap_or_else(|| json!({})),
            );
        }
    }

    fn process_ended(&self, app: &AppHandle, generation: u64, code: Option<i32>) {
        let ended = {
            let mut state = self.shared.state.lock().unwrap();
            match &state.process {
                Some(process) if process.generation == generation => {
                    state.process = None;
                    state.stdin = None;
                    state.ready_generation = None;
                    let pending = take_pending(&mut state.pending, Some(generation));
                    Some(pending)
                }
                _ => None,
            }
        };
        let Some(pending) = ended else {
            return;
        };
        let message = format!(
            "Python 后端已退出（code {}）",
            code.map(|v| v.to_string())
                .unwrap_or_else(|| "null".to_string())
        );
        fail_pending(pending, &message);
        emit_push(app, "backendDead", json!({ "code": code }));
        self.schedule_restart(app.clone());
    }

    fn cancel_scheduled_restart(&self) {
        self.shared.restart_token.fetch_add(1, Ordering::SeqCst);
        self.shared.restart_scheduled.store(false, Ordering::SeqCst);
    }

    fn schedule_restart(&self, app: AppHandle) {
        if self.shared.restart_suppressed.load(Ordering::SeqCst)
            || self.shared.shutting_down.load(Ordering::SeqCst)
        {
            return;
        }
        if self
            .shared
            .restart_scheduled
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return;
        }
        let token = self.shared.restart_token.fetch_add(1, Ordering::SeqCst) + 1;
        let delay = self
            .shared
            .restart_delay_ms
            .try_update(Ordering::Relaxed, Ordering::Relaxed, |value| {
                Some((value * 2).min(30_000))
            })
            .unwrap_or(30_000);
        emit_push(&app, "backendRestart", json!({}));
        let backend = self.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_millis(delay)).await;
            let _lifecycle = backend.shared.lifecycle.lock().unwrap();
            if backend.shared.restart_token.load(Ordering::SeqCst) != token
                || backend.shared.restart_suppressed.load(Ordering::SeqCst)
                || backend.shared.shutting_down.load(Ordering::SeqCst)
            {
                return;
            }
            backend
                .shared
                .restart_scheduled
                .store(false, Ordering::SeqCst);
            if backend.start_locked(&app) {
                emit_push(&app, "backendRestarted", json!({}));
            }
        });
    }

    /// 页面加载完成时补发当前就绪状态，关闭“Python 已 ready，但页面尚未
    /// 注册监听”的丢失窗口。未就绪时不伪造事件，等待 Python 真正发出 ready。
    pub fn resend_ready_if_ready(&self, app: &AppHandle) {
        let pid = {
            let state = self.shared.state.lock().unwrap();
            match (state.process.as_ref(), state.ready_generation) {
                (Some(process), Some(ready)) if process.generation == ready => Some(process.pid),
                _ => None,
            }
        };
        if let Some(pid) = pid {
            emit_push(app, "ready", json!({ "pid": pid, "resend": true }));
        }
    }

    pub async fn call(
        &self,
        app: &AppHandle,
        method: String,
        params: Value,
    ) -> Result<Value, RpcFailure> {
        if method.trim().is_empty() {
            return Err(RpcFailure::message("无效的后端方法名"));
        }
        let (sender, receiver) = oneshot::channel();
        let (id, generation, stdin) = {
            let mut state = self.shared.state.lock().unwrap();
            let id = state.next_id;
            state.next_id = state.next_id.saturating_add(1);
            let (Some(stdin), Some(process)) =
                (state.stdin.as_ref().cloned(), state.process.as_ref())
            else {
                return Err(RpcFailure::message("Python 后端正在重启，请稍后重试"));
            };
            let generation = process.generation;
            state.pending.insert(id, PendingCall { generation, sender });
            (id, generation, stdin)
        };
        let line = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        });
        let mut payload = line.to_string();
        payload.push('\n');
        let write_error = {
            let mut stdin = stdin.lock().await;
            stdin.write_all(payload.as_bytes()).await.err()
        };
        if let Some(error) = write_error {
            let mut state = self.shared.state.lock().unwrap();
            if state
                .pending
                .get(&id)
                .is_some_and(|call| call.generation == generation)
            {
                state.pending.remove(&id);
            }
            return Err(RpcFailure::message(format!("Python 后端已退出（{error}）")));
        }

        let timeout = if slow_method(&method) { 120 } else { 60 };
        match tokio::time::timeout(Duration::from_secs(timeout), receiver).await {
            Ok(Ok(value)) => value,
            Ok(Err(_)) => Err(RpcFailure::message("Python 后端响应通道已关闭")),
            Err(_) => {
                let mut state = self.shared.state.lock().unwrap();
                if state
                    .pending
                    .get(&id)
                    .is_some_and(|call| call.generation == generation)
                {
                    state.pending.remove(&id);
                }
                emit_backend_message(
                    app,
                    json!({
                        "method": "log",
                        "params": {
                            "line": format!("[RPC] {method} 超时，后端仍在执行；请勿立即重复操作"),
                            "tag": "warn",
                        }
                    }),
                );
                Err(RpcFailure::message(format!(
                    "{method} 超时（后端仍在执行，本次结果将被丢弃；请稍后再试，勿立即重复操作）"
                )))
            }
        }
    }

    pub async fn stop_for_storage_change(&self, app: &AppHandle) {
        {
            let _lifecycle = self.shared.lifecycle.lock().unwrap();
            self.shared.restart_suppressed.store(true, Ordering::SeqCst);
            self.cancel_scheduled_restart();
        }
        let pid = self
            .shared
            .state
            .lock()
            .unwrap()
            .process
            .as_ref()
            .map(|p| p.pid);
        if pid.is_none() {
            return;
        }
        let _ = tokio::time::timeout(
            Duration::from_secs(8),
            self.call(app, "shutdown".to_string(), json!({})),
        )
        .await;
        let _lifecycle = self.shared.lifecycle.lock().unwrap();
        self.kill_current_process("应用数据位置正在切换，后端请求已取消");
    }

    pub fn restart_after_storage_change(&self, app: &AppHandle) {
        let _lifecycle = self.shared.lifecycle.lock().unwrap();
        self.cancel_scheduled_restart();
        self.shared
            .restart_suppressed
            .store(false, Ordering::SeqCst);
        if self.start_locked(app) {
            emit_push(app, "backendRestarted", json!({ "storage": true }));
        }
    }

    pub async fn shutdown(&self, app: &AppHandle) -> bool {
        if self.shared.shutting_down.swap(true, Ordering::SeqCst) {
            return false;
        }
        {
            let _lifecycle = self.shared.lifecycle.lock().unwrap();
            self.shared.restart_suppressed.store(true, Ordering::SeqCst);
            self.cancel_scheduled_restart();
        }
        if self.shared.state.lock().unwrap().process.is_some() {
            let _ = tokio::time::timeout(
                Duration::from_secs(5),
                self.call(app, "shutdown".to_string(), json!({})),
            )
            .await;
        }
        let _lifecycle = self.shared.lifecycle.lock().unwrap();
        self.kill_current_process("应用正在退出，后端请求已取消");
        true
    }

    fn kill_current_process(&self, reason: &str) {
        let (process, pending) = {
            let mut state = self.shared.state.lock().unwrap();
            let process = state.process.take();
            state.stdin = None;
            state.ready_generation = None;
            let pending = take_pending(&mut state.pending, None);
            (process, pending)
        };
        fail_pending(pending, reason);
        let Some(process) = process else {
            return;
        };
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            let _ = std::process::Command::new("taskkill")
                .args(["/PID", &process.pid.to_string(), "/T", "/F"])
                .creation_flags(0x0800_0000)
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
        }
        #[cfg(not(windows))]
        {
            let _ = std::process::Command::new("kill")
                .args(["-TERM", &process.pid.to_string()])
                .status();
        }
    }
}

fn take_pending(
    pending: &mut HashMap<u64, PendingCall>,
    generation: Option<u64>,
) -> Vec<PendingCall> {
    let ids: Vec<u64> = pending
        .iter()
        .filter(|(_, call)| generation.is_none_or(|wanted| call.generation == wanted))
        .map(|(id, _)| *id)
        .collect();
    ids.into_iter()
        .filter_map(|id| pending.remove(&id))
        .collect()
}

fn fail_pending(pending: Vec<PendingCall>, message: &str) {
    for call in pending {
        let _ = call
            .sender
            .send(Err(RpcFailure::message(message.to_owned())));
    }
}

fn project_root() -> PathBuf {
    if let Ok(explicit) = std::env::var("T12306_APP_DIR") {
        let path = PathBuf::from(explicit);
        if path.join("api.py").is_file() {
            return path;
        }
    }
    let compiled = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(Path::parent)
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("."));
    if compiled.join("api.py").is_file() {
        return compiled;
    }
    if let Ok(exe) = std::env::current_exe() {
        for ancestor in exe.ancestors().skip(1).take(5) {
            if ancestor.join("api.py").is_file() {
                return ancestor.to_path_buf();
            }
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        if cwd.join("api.py").is_file() {
            return cwd;
        }
    }
    compiled
}

fn user_data_dir() -> PathBuf {
    if cfg!(windows) {
        if let Ok(app_data) = std::env::var("APPDATA") {
            return PathBuf::from(app_data).join("12306-ticket-monitor");
        }
    }
    if let Ok(home) = std::env::var("HOME") {
        return PathBuf::from(home)
            .join(".local")
            .join("share")
            .join("12306-ticket-monitor");
    }
    project_root().join(".desktop-data")
}

fn slow_method(method: &str) -> bool {
    matches!(
        method,
        "tickets.query"
            | "queryTickets"
            | "tickets.transfer"
            | "queryTransfer"
            | "sales.query_dates"
            | "querySaleDates"
            | "sales.create_reminder"
            | "createSaleReminder"
            | "sales.save_stored"
            | "saveStoredTask"
            | "session.check"
            | "checkSession"
            | "session.relogin"
            | "relogin"
            | "session.logout"
            | "logout"
            | "passengers.sync_12306"
            | "sync12306Passengers"
            | "history.reconcile"
            | "reconcileHistory"
            | "settings.test_email"
            | "testEmail"
            | "network.ip_loc"
            | "ipLocate"
            | "session.account"
            | "getAccount"
            | "engines.start"
            | "startEngine"
            | "engines.stop"
            | "stopEngine"
            | "system.shutdown"
            | "shutdown"
    )
}

fn emit_push<R: Runtime>(app: &AppHandle<R>, method: &str, params: Value) {
    emit_backend_message(
        app,
        json!({
            "method": method,
            "params": params,
        }),
    );
}

fn emit_backend_message<R: Runtime>(app: &AppHandle<R>, payload: Value) {
    let _ = app.emit("py-push", payload);
}

fn emit_log<R: Runtime>(app: &AppHandle<R>, line: impl Into<String>, tag: &str) {
    emit_push(
        app,
        "log",
        json!({
            "line": line.into(),
            "tag": tag,
        }),
    );
}

fn emit_stderr<R: Runtime>(app: &AppHandle<R>, line: String) {
    if line.is_empty() {
        return;
    }
    let tag = if line.contains("[ERROR]") || line.contains("Traceback (most recent call last)") {
        "err"
    } else if line.contains("[WARNING]") || line.contains("[WARN]") {
        "warn"
    } else {
        "info"
    };
    emit_log(app, line, tag);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pending_calls_are_failed_only_for_their_own_generation() {
        let (first_tx, mut first_rx) = oneshot::channel();
        let (second_tx, _second_rx) = oneshot::channel();
        let mut pending = HashMap::new();
        pending.insert(
            1,
            PendingCall {
                generation: 10,
                sender: first_tx,
            },
        );
        pending.insert(
            2,
            PendingCall {
                generation: 11,
                sender: second_tx,
            },
        );

        let ended = take_pending(&mut pending, Some(10));
        fail_pending(ended, "进程已退出");
        assert!(first_rx.try_recv().unwrap().is_err());
        assert!(pending.contains_key(&2), "新代次的请求不能被旧进程退出清掉");
    }

    #[test]
    fn slow_method_table_covers_aliases_and_namespaces() {
        for method in [
            "queryTransfer",
            "tickets.transfer",
            "querySaleDates",
            "sales.query_dates",
            "saveStoredTask",
            "sales.save_stored",
            "createSaleReminder",
            "sales.create_reminder",
            "logout",
            "session.logout",
        ] {
            assert!(slow_method(method), "{method} 必须使用长超时");
        }
    }

    #[test]
    fn packaged_backend_ignores_external_python_override() {
        let app_dir = Path::new(r"C:\app\backend");
        let (program, args) = backend_command(true, Some(r"C:\Users\someone\python.exe"), app_dir);
        assert_eq!(program, app_dir.join("api.exe"));
        assert!(args.is_empty());
    }

    #[test]
    fn development_backend_accepts_only_non_empty_python_override() {
        let app_dir = Path::new(r"C:\app");
        let (program, args) = backend_command(false, Some(r"C:\Python\python.exe"), app_dir);
        assert_eq!(program, PathBuf::from(r"C:\Python\python.exe"));
        assert_eq!(args, ["-X", "utf8", "api.py"]);

        let (program, args) = backend_command(false, Some("   "), app_dir);
        assert_eq!(program, PathBuf::from("python"));
        assert_eq!(args, ["-X", "utf8", "api.py"]);
    }
}
