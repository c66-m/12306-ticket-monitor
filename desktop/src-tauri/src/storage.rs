use serde::Serialize;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

const PREF_FILE: &str = "storage.json";
const CONFIG_FILES: [&str; 2] = ["config.json", "launcher_config.json"];
const LEGACY_APPEARANCE_KEY: &[u8] = b"\x01x12306.appear";
const LEGACY_APPEARANCE_LIMIT: usize = 4 * 1024 * 1024;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageInfo {
    pub root: String,
    pub data: String,
    pub config: String,
    pub logs: String,
    pub custom: bool,
    pub default_root: String,
    pub packaged: bool,
    pub can_change: bool,
}

#[derive(Clone, Debug)]
pub struct StoragePaths {
    pub root: PathBuf,
    pub data: PathBuf,
    pub config: PathBuf,
    pub logs: PathBuf,
    pub custom: bool,
    pub default_root: PathBuf,
    pub preference_file: PathBuf,
    pub packaged: bool,
}

#[derive(Clone, Debug)]
pub struct StorageContext {
    pub packaged: bool,
    pub user_data: PathBuf,
    pub app_dir: PathBuf,
}

impl StoragePaths {
    pub fn info(&self) -> StorageInfo {
        StorageInfo {
            root: display_path(&self.root),
            data: display_path(&self.data),
            config: display_path(&self.config),
            logs: display_path(&self.logs),
            custom: self.custom,
            default_root: display_path(&self.default_root),
            packaged: self.packaged,
            can_change: true,
        }
    }
}

fn display_path(path: &Path) -> String {
    let text = path.to_string_lossy();
    #[cfg(windows)]
    {
        // 内部保留 canonicalize 生成的 verbatim 路径，以便 Windows API 和
        // 长路径操作正常工作；设置页与日志面向用户，不应出现 `\\?\`。
        if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
            return format!(r"\\{rest}");
        }
        if let Some(rest) = text.strip_prefix(r"\\?\") {
            return rest.to_string();
        }
    }
    text.into_owned()
}

fn normalized(path: &Path) -> PathBuf {
    let absolute = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join(path)
    };
    let mut cursor = absolute.as_path();
    let mut tail = Vec::new();
    while !cursor.exists() {
        let Some(name) = cursor.file_name() else {
            break;
        };
        tail.push(name.to_os_string());
        let Some(parent) = cursor.parent() else {
            break;
        };
        cursor = parent;
    }
    // 已存在的父目录走 canonicalize，未创建的末级目录再补回去。这样目标
    // 存在与不存在时都使用同一种 verbatim 前缀，Windows 的 strip_prefix
    // 才能正确判断“目标位于当前储存目录内部”。
    let mut out = fs::canonicalize(cursor).unwrap_or_else(|_| cursor.to_path_buf());
    for part in tail.into_iter().rev() {
        out.push(part);
    }
    out
}

fn same_path(left: &Path, right: &Path) -> bool {
    let a = normalized(left);
    let b = normalized(right);
    if cfg!(windows) {
        a.to_string_lossy().to_lowercase() == b.to_string_lossy().to_lowercase()
    } else {
        a == b
    }
}

fn is_inside(child: &Path, parent: &Path) -> bool {
    let child = normalized(child);
    let parent = normalized(parent);
    match child.strip_prefix(&parent) {
        Ok(rest) => !rest.as_os_str().is_empty(),
        Err(_) => false,
    }
}

fn root_dirs(root: PathBuf) -> StoragePaths {
    let root = normalized(&root);
    StoragePaths {
        data: root.join("data"),
        config: root.clone(),
        logs: root.join("logs"),
        root,
        custom: false,
        default_root: PathBuf::new(),
        preference_file: PathBuf::new(),
        packaged: false,
    }
}

fn read_preference(user_data: &Path) -> Option<PathBuf> {
    let raw = fs::read_to_string(user_data.join(PREF_FILE)).ok()?;
    let value: serde_json::Value = serde_json::from_str(&raw).ok()?;
    let text = value.get("root")?.as_str()?.trim();
    if text.is_empty() {
        return None;
    }
    let root = PathBuf::from(text);
    if !root.is_absolute() || root.parent().is_none() {
        return None;
    }
    Some(normalized(&root))
}

pub fn resolve_storage(context: &StorageContext) -> StoragePaths {
    let fallback_root = if context.packaged {
        context.user_data.join("backend")
    } else {
        context.app_dir.clone()
    };
    let preference_file = context.user_data.join(PREF_FILE);
    if let Some(saved) = read_preference(&context.user_data) {
        let mut paths = root_dirs(saved);
        paths.custom = true;
        paths.default_root = normalized(&fallback_root);
        paths.preference_file = preference_file;
        paths.packaged = context.packaged;
        return paths;
    }
    let mut paths = root_dirs(fallback_root.clone());
    paths.default_root = normalized(&fallback_root);
    paths.preference_file = preference_file;
    paths.packaged = context.packaged;
    paths
}

pub fn prepare_runtime_dirs(paths: &StoragePaths) -> io::Result<()> {
    if paths.packaged || paths.custom {
        fs::create_dir_all(&paths.data)?;
        fs::create_dir_all(&paths.config)?;
        fs::create_dir_all(&paths.logs)?;
    }
    Ok(())
}

pub fn validate_target(target: &Path, current: &StoragePaths) -> Result<PathBuf, String> {
    let resolved = normalized(target);
    if !target.is_absolute() || resolved.parent().is_none() {
        return Err("不能把应用数据直接保存到磁盘根目录".to_string());
    }
    if same_path(&resolved, &current.root) {
        return Err("这里已经是当前储存位置".to_string());
    }
    for source in [&current.root, &current.data, &current.config, &current.logs] {
        if is_inside(&resolved, source) || is_inside(source, &resolved) {
            return Err("请选择当前储存目录之外的一个空文件夹".to_string());
        }
    }
    fs::create_dir_all(&resolved).map_err(|error| format!("无法创建目标文件夹：{error}"))?;
    let mut entries =
        fs::read_dir(&resolved).map_err(|error| format!("无法读取目标文件夹：{error}"))?;
    if entries.next().is_some() {
        return Err("目标文件夹必须为空，避免覆盖其中已有的文件".to_string());
    }
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let probe = resolved.join(format!(".12306-write-test-{}-{stamp}", std::process::id()));
    fs::write(&probe, b"ok").map_err(|error| format!("目标文件夹不可写：{error}"))?;
    let _ = fs::remove_file(probe);
    Ok(resolved)
}

fn copy_dir_new(source: &Path, target: &Path) -> io::Result<()> {
    fs::create_dir_all(target)?;
    for entry in fs::read_dir(source)? {
        let entry = entry?;
        let kind = entry.file_type()?;
        let destination = target.join(entry.file_name());
        if kind.is_dir() {
            copy_dir_new(&entry.path(), &destination)?;
        } else {
            fs::copy(entry.path(), destination)?;
        }
    }
    Ok(())
}

fn copy_known_data(source: &StoragePaths, target: &Path) -> io::Result<()> {
    for name in CONFIG_FILES {
        let from = source.config.join(name);
        if from.is_file() {
            fs::copy(from, target.join(name))?;
        }
    }
    if !same_path(&source.data, &source.config) && source.data.is_dir() {
        copy_dir_new(&source.data, &target.join("data"))?;
    }
    if !same_path(&source.logs, &source.config) && source.logs.is_dir() {
        copy_dir_new(&source.logs, &target.join("logs"))?;
    }
    Ok(())
}

pub fn rollback_target(target: &Path) {
    for name in [CONFIG_FILES[0], CONFIG_FILES[1], "data", "logs"] {
        let candidate = target.join(name);
        if is_inside(&candidate, target) {
            let _ = if candidate.is_dir() {
                fs::remove_dir_all(candidate)
            } else {
                fs::remove_file(candidate)
            };
        }
    }
}

pub fn migrate_storage(current: &StoragePaths, target: &Path) -> Result<PathBuf, String> {
    let resolved = validate_target(target, current)?;
    let result = copy_known_data(current, &resolved).and_then(|_| {
        fs::create_dir_all(resolved.join("data"))?;
        fs::create_dir_all(resolved.join("logs"))
    });
    if let Err(error) = result {
        rollback_target(&resolved);
        return Err(format!("迁移应用数据失败：{error}"));
    }
    Ok(resolved)
}

pub fn write_preference(user_data: &Path, root: &Path) -> Result<(), String> {
    fs::create_dir_all(user_data).map_err(|error| format!("无法创建配置目录：{error}"))?;
    let target = user_data.join(PREF_FILE);
    let temp = target.with_extension(format!("json.tmp-{}", std::process::id()));
    let body = serde_json::json!({
        "version": 1,
        "root": root.to_string_lossy(),
    });
    let text = serde_json::to_string_pretty(&body)
        .map_err(|error| format!("无法编码储存位置：{error}"))?;
    fs::write(&temp, text).map_err(|error| format!("无法写入储存位置：{error}"))?;
    if let Err(error) = replace_file(&temp, &target) {
        let _ = fs::remove_file(&temp);
        return Err(format!("无法保存储存位置：{error}"));
    }
    Ok(())
}

/// 从 Electron 的 Chromium Local Storage 日志中找回用户之前保存的外观。
///
/// Chromium 会把字符串写成 `varint(长度) + 编码字节 + 数据`。这里只接受
/// Latin-1 与 UTF-16LE 两种原生编码，并完整校验 JSON 对象；既避免迁移损坏
/// 配置，也能在 WebView2 使用另一处 Local Storage 时保留透明、磨砂和壁纸。
pub fn read_legacy_appearance(user_data: &Path) -> Option<String> {
    let directory = user_data.join("Local Storage").join("leveldb");
    let mut files: Vec<(SystemTime, PathBuf)> = fs::read_dir(directory)
        .ok()?
        .filter_map(Result::ok)
        .filter(|entry| {
            entry
                .path()
                .extension()
                .and_then(|value| value.to_str())
                .is_some_and(|ext| {
                    ext.eq_ignore_ascii_case("log") || ext.eq_ignore_ascii_case("ldb")
                })
        })
        .filter_map(|entry| {
            let modified = entry.metadata().ok()?.modified().ok()?;
            Some((modified, entry.path()))
        })
        .collect();
    files.sort_by(|left, right| left.0.cmp(&right.0).then_with(|| left.1.cmp(&right.1)));

    let mut latest = None;
    for (_, path) in files {
        let Ok(bytes) = fs::read(path) else {
            continue;
        };
        if let Some(value) = legacy_appearance_in_log(&bytes) {
            latest = Some(value);
        }
    }
    latest
}

fn legacy_appearance_in_log(bytes: &[u8]) -> Option<String> {
    let mut cursor = 0usize;
    let mut latest = None;
    while cursor + LEGACY_APPEARANCE_KEY.len() <= bytes.len() {
        let Some(relative) = bytes[cursor..]
            .windows(LEGACY_APPEARANCE_KEY.len())
            .position(|window| window == LEGACY_APPEARANCE_KEY)
        else {
            break;
        };
        let key_end = cursor + relative + LEGACY_APPEARANCE_KEY.len();
        if let Some(value) = legacy_appearance_value(bytes, key_end) {
            latest = Some(value);
        }
        cursor = key_end;
    }
    latest
}

fn legacy_appearance_value(bytes: &[u8], mut cursor: usize) -> Option<String> {
    let mut length = 0usize;
    let mut shift = 0u32;
    loop {
        let byte = *bytes.get(cursor)?;
        cursor += 1;
        if shift >= 28 {
            return None;
        }
        length = length.checked_add(((byte & 0x7f) as usize) << shift)?;
        if byte & 0x80 == 0 {
            break;
        }
        shift += 7;
    }
    if length == 0 || length > LEGACY_APPEARANCE_LIMIT + 1 {
        return None;
    }
    let encoding = *bytes.get(cursor)?;
    cursor += 1;
    let payload_length = length.checked_sub(1)?;
    let end = cursor.checked_add(payload_length)?;
    let payload = bytes.get(cursor..end)?;
    let text = match encoding {
        1 => payload
            .iter()
            .map(|byte| char::from(*byte))
            .collect::<String>(),
        0 if payload.len() % 2 == 0 => {
            let units: Vec<u16> = payload
                .chunks_exact(2)
                .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
                .collect();
            String::from_utf16(&units).ok()?
        }
        _ => return None,
    };
    let parsed: serde_json::Value = serde_json::from_str(&text).ok()?;
    let object = parsed.as_object()?;
    if !object.contains_key("wall")
        && !object.contains_key("transparency")
        && !object.contains_key("blur")
    {
        return None;
    }
    Some(text)
}

#[cfg(windows)]
fn replace_file(source: &Path, target: &Path) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{
        MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
    };

    let source: Vec<u16> = source.as_os_str().encode_wide().chain(Some(0)).collect();
    let target: Vec<u16> = target.as_os_str().encode_wide().chain(Some(0)).collect();
    let flags = MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH;
    let changed = unsafe { MoveFileExW(source.as_ptr(), target.as_ptr(), flags) };
    if changed == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

#[cfg(not(windows))]
fn replace_file(source: &Path, target: &Path) -> io::Result<()> {
    fs::rename(source, target)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn scratch_dir(label: &str) -> PathBuf {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        std::env::temp_dir().join(format!(
            "t12306-storage-{label}-{}-{stamp}",
            std::process::id()
        ))
    }

    #[test]
    fn migrates_profile_and_replaces_existing_preference() {
        let base = scratch_dir("migrate");
        let app = base.join("app");
        let user_data = base.join("user-data");
        fs::create_dir_all(app.join("data").join(".browser_profile")).unwrap();
        fs::create_dir_all(app.join("logs")).unwrap();
        fs::write(app.join("config.json"), "{\"auto_start_engine\":true}").unwrap();
        fs::write(app.join("data").join("passengers.json"), "encrypted").unwrap();
        fs::write(
            app.join("data").join(".browser_profile").join("Cookies"),
            "login-state",
        )
        .unwrap();
        fs::write(app.join("logs").join("app.log"), "log").unwrap();

        let context = StorageContext {
            packaged: false,
            user_data: user_data.clone(),
            app_dir: app.clone(),
        };
        let current = resolve_storage(&context);
        let target = base.join("target");
        let target_root = migrate_storage(&current, &target).unwrap();
        assert_eq!(
            fs::read_to_string(target.join("data").join("passengers.json")).unwrap(),
            "encrypted"
        );
        assert_eq!(
            fs::read_to_string(target.join("data").join(".browser_profile").join("Cookies"))
                .unwrap(),
            "login-state"
        );

        write_preference(&user_data, &target_root).unwrap();
        write_preference(&user_data, &target_root).unwrap();
        let next = resolve_storage(&context);
        assert!(next.custom);
        assert_eq!(next.root, normalized(&target));
        let _ = fs::remove_dir_all(base);
    }

    #[test]
    fn rejects_non_empty_or_nested_targets() {
        let base = scratch_dir("guards");
        let app = base.join("app");
        fs::create_dir_all(&app).unwrap();
        let current = resolve_storage(&StorageContext {
            packaged: false,
            user_data: base.join("user-data"),
            app_dir: app.clone(),
        });
        assert!(validate_target(&app.join("nested"), &current)
            .unwrap_err()
            .contains("当前储存目录之外"));
        let occupied = base.join("occupied");
        fs::create_dir_all(&occupied).unwrap();
        fs::write(occupied.join("keep.txt"), "keep").unwrap();
        assert!(validate_target(&occupied, &current)
            .unwrap_err()
            .contains("必须为空"));
        assert!(fs::read_to_string(occupied.join("keep.txt")).is_ok());
        let _ = fs::remove_dir_all(base);
    }

    #[test]
    fn reads_latest_legacy_electron_appearance() {
        let base = scratch_dir("appearance");
        let leveldb = base.join("Local Storage").join("leveldb");
        fs::create_dir_all(&leveldb).unwrap();
        let first = r#"{"wall":"image","transparency":20}"#;
        let second = r#"{"wall":"custom","custom":"data:image/jpeg;base64,AA==","transparency":65,"blur":10}"#;
        let mut log = Vec::new();
        for text in [first, second] {
            log.extend_from_slice(b"\x01x12306.appear");
            let mut length = text.len() + 1;
            loop {
                let mut byte = (length & 0x7f) as u8;
                length >>= 7;
                if length != 0 {
                    byte |= 0x80;
                }
                log.push(byte);
                if length == 0 {
                    break;
                }
            }
            log.push(1);
            log.extend_from_slice(text.as_bytes());
        }
        fs::write(leveldb.join("000003.log"), log).unwrap();
        assert_eq!(read_legacy_appearance(&base).as_deref(), Some(second));
        let _ = fs::remove_dir_all(base);
    }

    #[test]
    fn storage_info_hides_windows_verbatim_prefix() {
        let base = scratch_dir("display-path");
        fs::create_dir_all(&base).unwrap();
        let root = normalized(&base);
        let paths = root_dirs(root);
        let info = paths.info();
        assert!(!info.root.starts_with(r"\\?\"));
        assert_eq!(PathBuf::from(&info.root), base);
        let _ = fs::remove_dir_all(base);
    }
}
