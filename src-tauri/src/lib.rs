mod adapters;
mod files;
mod git;
mod history;
mod mobile_server;
mod themes;
mod whisper;
mod window_state;

use adapters::{
    agy, agy_acp, claude, codex, dsh_acp, opencode_acp,
    detect_harnesses as detect_harnesses_impl,
    list_harness_models as list_harness_models_impl, run_quick_command, should_use_opencode,
    spawn_stream_run, strip_foreign_session_id, HarnessStatus, ModelOption, RemoteControlManager,
    RemoteControlStatus, StartRunResult, SubprocessManager,
};
use std::collections::HashMap;
use std::env;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager, State};

static RUN_SEQ: AtomicU64 = AtomicU64::new(1);
static STATE_SEQ: AtomicU64 = AtomicU64::new(1);
static STATE_FILE_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

pub(crate) fn state_file_lock() -> &'static Mutex<()> {
    STATE_FILE_LOCK.get_or_init(|| Mutex::new(()))
}

pub(crate) fn next_run_id(tab_id: &str) -> String {
    let seq = RUN_SEQ.fetch_add(1, Ordering::Relaxed);
    format!("run-{}-{}", &tab_id[..tab_id.len().min(6)], seq)
}

/// Ensures a project directory exists (used by "New Project" in the selector).
/// Returns the normalized path string.
#[tauri::command]
fn ensure_project_dir(path: String) -> Result<String, String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err("Project path cannot be empty".to_string());
    }
    let dir = PathBuf::from(trimmed);
    if !dir.is_absolute() {
        return Err("Project path must be an absolute directory path".to_string());
    }
    if dir.exists() {
        if !dir.is_dir() {
            return Err(format!("Path exists but is not a directory: {}", trimmed));
        }
    } else {
        fs::create_dir_all(&dir)
            .map_err(|e| format!("Failed to create directory '{}': {}", trimmed, e))?;
    }
    Ok(dir.to_string_lossy().to_string())
}

#[tauri::command]
async fn detect_harnesses() -> Vec<HarnessStatus> {
    tauri::async_runtime::spawn_blocking(detect_harnesses_impl)
        .await
        .unwrap_or_default()
}

#[tauri::command]
async fn list_harness_models(harness: String) -> Result<Vec<ModelOption>, String> {
    tauri::async_runtime::spawn_blocking(move || list_harness_models_impl(&harness))
        .await
        .map_err(|e| format!("Failed to list models: {}", e))?
}

#[tauri::command]
async fn get_harness_usage(harness: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || match harness.as_str() {
        "agy" => run_quick_command("agy", &["usage".to_string()]),
        "claude" => run_quick_command(
            "claude",
            &[
                "-p".to_string(),
                "/usage".to_string(),
                "--output-format".to_string(),
                "text".to_string(),
            ],
        ),
        "codex" => adapters::codex::fetch_usage(),
        _ => Err(format!("Account usage summary is not exposed by '{}'.", harness)),
    })
    .await
    .map_err(|e| format!("Failed to check usage: {}", e))?
}

#[tauri::command]
fn start_cli_run(
    app: AppHandle,
    tab_id: String,
    harness: String,
    model: String,
    project_path: String,
    prompt: String,
    session_id: Option<String>,
    approval_mode: Option<String>,
    allowed_tools: Option<String>,
    effort: Option<String>,
) -> Result<StartRunResult, String> {
    if harness == "agy" {
        let run_id = next_run_id(&tab_id);
        agy_acp::spawn_acp_run(
            app,
            tab_id,
            run_id.clone(),
            model,
            project_path,
            prompt,
            session_id,
            approval_mode,
        )?;
        return Ok(StartRunResult { run_id });
    }

    if harness == "dsh" || harness == "opencode" {
        let run_id = next_run_id(&tab_id);
        let dsh_manager = app.state::<dsh_acp::DshAcpManager>();
        let oc_manager = app.state::<opencode_acp::OpencodeAcpManager>();
        let use_oc = should_use_opencode(&harness, &model);
        let routed_sid = strip_foreign_session_id(session_id, use_oc);

        if use_oc {
            let _ = dsh_manager.cancel_tab(&tab_id);
            oc_manager.start_run(
                app.clone(),
                tab_id,
                run_id.clone(),
                model,
                project_path,
                prompt,
                routed_sid,
                approval_mode,
                effort,
            )?;
        } else {
            let _ = oc_manager.cancel_tab(&tab_id);
            dsh_manager.start_run(
                app.clone(),
                tab_id,
                run_id.clone(),
                model,
                project_path,
                prompt,
                routed_sid,
                approval_mode,
                effort,
            )?;
        }
        return Ok(StartRunResult { run_id });
    }

    let (args, initial_stdin_line) = match harness.as_str() {
        "claude" => (
            claude::build_run_args(
                &prompt,
                &model,
                session_id.as_deref(),
                approval_mode.as_deref(),
                allowed_tools.as_deref(),
                effort.as_deref(),
            ),
            Some(claude::build_interactive_user_message(&prompt)),
        ),
        "codex" => (
            codex::build_run_args(
                &model,
                session_id.as_deref(),
                approval_mode.as_deref(),
                effort.as_deref(),
            ),
            Some(prompt),
        ),
        other => {
            return Err(format!(
                "Real CLI adapter for '{}' is not implemented yet.",
                other
            ))
        }
    };

    let run_id = next_run_id(&tab_id);
    spawn_stream_run(
        app,
        tab_id,
        run_id.clone(),
        harness,
        model,
        project_path,
        args,
        initial_stdin_line,
    )?;
    Ok(StartRunResult { run_id })
}

#[tauri::command]
fn start_cli_compact(
    app: AppHandle,
    tab_id: String,
    harness: String,
    model: String,
    project_path: String,
    session_id: Option<String>,
) -> Result<StartRunResult, String> {
    if (harness == "dsh" || harness == "opencode") && should_use_opencode(&harness, &model) {
        let run_id = next_run_id(&tab_id);
        let oc_manager = app.state::<opencode_acp::OpencodeAcpManager>();
        let routed_sid = strip_foreign_session_id(session_id, true);
        oc_manager.start_run(
            app.clone(),
            tab_id,
            run_id.clone(),
            model,
            project_path,
            "/compact".to_string(),
            routed_sid,
            Some("ask".to_string()),
            None,
        )?;
        return Ok(StartRunResult { run_id });
    }

    let (args, initial_stdin_line) = match harness.as_str() {
        "agy" => (agy::build_compact_args(&model, session_id.as_deref()), None),
        "claude" => (claude::build_compact_args(&model, session_id.as_deref()), None),
        "codex" => (
            codex::build_compact_args(&model, session_id.as_deref())?,
            Some(codex::COMPACT_PROMPT.to_string()),
        ),
        other => {
            return Err(format!(
                "Compaction for '{}' is not implemented yet.",
                other
            ))
        }
    };

    let run_id = next_run_id(&tab_id);
    spawn_stream_run(
        app,
        tab_id,
        run_id.clone(),
        harness,
        model,
        project_path,
        args,
        initial_stdin_line,
    )?;
    Ok(StartRunResult { run_id })
}

#[tauri::command]
fn respond_permission(
    app: AppHandle,
    manager: State<'_, SubprocessManager>,
    dsh_manager: State<'_, dsh_acp::DshAcpManager>,
    oc_manager: State<'_, opencode_acp::OpencodeAcpManager>,
    tab_id: String,
    harness: String,
    request_id: String,
    decision: String,
    input: serde_json::Value,
    tool_name: Option<String>,
) -> Result<(), String> {
    let res = match harness.as_str() {
        "claude" => {
            let payload = claude::build_control_response(&request_id, &decision, &input);
            manager.send_stdin_line(&tab_id, &payload)
        }
        "agy" => manager.respond_acp_permission(&tab_id, &request_id, &decision),
        "opencode" => oc_manager.respond_permission(&tab_id, &request_id, &decision),
        "dsh" => {
            if request_id.starts_with("opencode-acp-perm-") {
                oc_manager.respond_permission(&tab_id, &request_id, &decision)
            } else {
                dsh_manager.respond_permission(&tab_id, &request_id, &decision)
            }
        }
        other => Err(format!(
            "Permission responses are not supported for '{}'.",
            other
        )),
    };
    if res.is_ok() {
        let mapped_status = match decision.as_str() {
            "deny" => "denied",
            "always_allow" => "always_allowed",
            _ => "allowed",
        };
        if let Some(ms) = app.try_state::<mobile_server::MobileServerManager>() {
            ms.patch_live_state_permission(
                &tab_id,
                &request_id,
                &decision,
                mapped_status,
                tool_name.as_deref(),
            );
            ms.broadcast_event(
                "permission-resolved",
                &serde_json::json!({
                    "tabId": tab_id,
                    "requestId": request_id,
                    "decision": decision,
                    "status": mapped_status,
                    "toolName": tool_name,
                }),
            );
        }
    }
    res
}

#[tauri::command]
fn cancel_cli_run(
    manager: State<'_, SubprocessManager>,
    dsh_manager: State<'_, dsh_acp::DshAcpManager>,
    oc_manager: State<'_, opencode_acp::OpencodeAcpManager>,
    tab_id: String,
) -> bool {
    let cancelled_oc = oc_manager.cancel_tab(&tab_id);
    let cancelled_dsh = dsh_manager.cancel_tab(&tab_id);
    let cancelled_sub = manager.cancel(&tab_id);
    cancelled_oc || cancelled_dsh || cancelled_sub
}

#[tauri::command]
async fn close_cli_tab(app: AppHandle, tab_id: String) {
    let _ = tauri::async_runtime::spawn_blocking(move || {
        let manager = app.state::<SubprocessManager>();
        let dsh_manager = app.state::<dsh_acp::DshAcpManager>();
        let oc_manager = app.state::<opencode_acp::OpencodeAcpManager>();
        manager.cancel(&tab_id);
        dsh_manager.close_tab(&tab_id);
        oc_manager.close_tab(&tab_id);
    })
    .await;
}

#[tauri::command]
fn get_remote_control_status(rc: State<'_, RemoteControlManager>) -> Vec<RemoteControlStatus> {
    rc.statuses()
}

#[tauri::command]
async fn start_remote_control(
    app: AppHandle,
    harness: String,
    project_path: Option<String>,
) -> Result<RemoteControlStatus, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let rc = app.state::<RemoteControlManager>();
        rc.start(&harness, project_path.as_deref())
    })
    .await
    .map_err(|e| format!("Failed to start remote control: {}", e))?
}

#[tauri::command]
async fn stop_remote_control(harness: String, app: AppHandle) -> bool {
    tauri::async_runtime::spawn_blocking(move || {
        let rc = app.state::<RemoteControlManager>();
        rc.stop(&harness)
    })
    .await
    .unwrap_or(false)
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct DiscoveredProject {
    name: String,
    path: String,
    last_used_at: u64,
    source: String,
}

fn system_time_to_ms(t: SystemTime) -> u64 {
    t.duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn normalize_project_path_display(raw: &str) -> String {
    let trimmed = raw.trim().trim_end_matches(['\\', '/']);
    if cfg!(windows) {
        let mut s = trimmed.replace('/', "\\");
        // Uppercase drive letter for consistent display & dedup
        let bytes = s.as_bytes();
        if bytes.len() >= 2 && bytes[1] == b':' && bytes[0].is_ascii_lowercase() {
            let up = (bytes[0] as char).to_ascii_uppercase();
            s.replace_range(0..1, &up.to_string());
        }
        s
    } else {
        trimmed.to_string()
    }
}

fn claude_project_slug(path: &str) -> String {
    path.chars()
        .map(|c| {
            if c == ':' || c == '\\' || c == '/' || c == '.' {
                '-'
            } else {
                c
            }
        })
        .collect::<String>()
        .to_ascii_lowercase()
}

fn is_ignored_discovered_path(path: &Path, home: Option<&Path>) -> bool {
    if !path.is_dir() {
        return true;
    }
    let lower = path.to_string_lossy().to_ascii_lowercase().replace('/', "\\");
    if let Some(h) = home {
        let home_lower = h
            .to_string_lossy()
            .to_ascii_lowercase()
            .replace('/', "\\")
            .trim_end_matches('\\')
            .to_string();
        if lower.trim_end_matches('\\') == home_lower {
            return true;
        }
    }
    if lower.contains("\\appdata\\local\\temp\\")
        || lower.contains("\\.gemini\\antigravity\\brain\\")
        || lower.ends_with("\\scratch")
        || lower.contains("/tmp/")
    {
        return true;
    }
    false
}

fn user_home_dir() -> Option<PathBuf> {
    env::var_os("USERPROFILE")
        .or_else(|| env::var_os("HOME"))
        .map(PathBuf::from)
}

pub(crate) fn discover_local_projects_impl() -> Vec<DiscoveredProject> {
    let Some(home) = user_home_dir() else {
        return Vec::new();
    };

    // Map lowercased Claude project directory slugs to their last session mtime.
    let mut claude_mtimes: HashMap<String, u64> = HashMap::new();
    let claude_sessions_dir = home.join(".claude").join("projects");
    if let Ok(entries) = fs::read_dir(&claude_sessions_dir) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
            let mut latest = entry
                .metadata()
                .ok()
                .and_then(|m| m.modified().ok())
                .map(system_time_to_ms)
                .unwrap_or(0);
            if let Ok(inner_entries) = fs::read_dir(entry.path()) {
                for inner in inner_entries.flatten() {
                    if let Ok(m) = inner.metadata().and_then(|m| m.modified()) {
                        latest = latest.max(system_time_to_ms(m));
                    }
                }
            }
            if latest > 0 {
                claude_mtimes.insert(name, latest);
            }
        }
    }

    let mut by_key: HashMap<String, DiscoveredProject> = HashMap::new();
    let mut add_candidate = |raw_path: &str, source: &str| {
        let display = normalize_project_path_display(raw_path);
        let p = PathBuf::from(&display);
        if is_ignored_discovered_path(&p, Some(&home)) {
            return;
        }
        let name = p
            .file_name()
            .and_then(|n| n.to_str())
            .filter(|s| !s.is_empty())
            .unwrap_or(&display)
            .to_string();
        let slug = claude_project_slug(&display);
        let session_ts = claude_mtimes.get(&slug).copied().unwrap_or(0);
        let dir_ts = fs::metadata(&p)
            .ok()
            .and_then(|m| m.modified().ok())
            .map(system_time_to_ms)
            .unwrap_or(0);
        let last_used_at = if session_ts > 0 { session_ts } else { dir_ts };

        let key = if cfg!(windows) {
            display.to_ascii_lowercase()
        } else {
            display.clone()
        };

        by_key
            .entry(key)
            .and_modify(|existing| {
                if last_used_at > existing.last_used_at {
                    existing.last_used_at = last_used_at;
                }
                if !existing.source.contains(source) {
                    existing.source = format!("{}+{}", existing.source, source);
                }
            })
            .or_insert(DiscoveredProject {
                name,
                path: display,
                last_used_at,
                source: source.to_string(),
            });
    };

    // Minimal structs avoid building full DOM trees for large JSON files (e.g. ~/.claude.json).
    #[derive(serde::Deserialize)]
    struct ProjectsKeyMap {
        projects: Option<HashMap<String, serde::de::IgnoredAny>>,
    }

    // 1. Plain-JSON Gemini CLI project list (~/.gemini/projects.json)
    let gemini_projects = home.join(".gemini").join("projects.json");
    if let Ok(file) = fs::File::open(&gemini_projects) {
        let reader = std::io::BufReader::new(file);
        if let Ok(parsed) = serde_json::from_reader::<_, ProjectsKeyMap>(reader) {
            if let Some(map) = parsed.projects {
                for key in map.keys() {
                    add_candidate(key, "gemini");
                }
            }
        }
    }

    // 2. Plain-JSON Claude Code project keys (~/.claude.json -> .projects keys only)
    let claude_json = home.join(".claude.json");
    if let Ok(file) = fs::File::open(&claude_json) {
        let reader = std::io::BufReader::new(file);
        if let Ok(parsed) = serde_json::from_reader::<_, ProjectsKeyMap>(reader) {
            if let Some(map) = parsed.projects {
                for key in map.keys() {
                    add_candidate(key, "claude");
                }
            }
        }
    }

    let mut list: Vec<DiscoveredProject> = by_key.into_values().collect();
    list.sort_by(|a, b| b.last_used_at.cmp(&a.last_used_at));
    list
}

#[tauri::command]
async fn discover_local_projects() -> Vec<DiscoveredProject> {
    tauri::async_runtime::spawn_blocking(discover_local_projects_impl)
        .await
        .unwrap_or_default()
}

fn state_file_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Failed to resolve app data dir: {}", e))?;
    if !dir.exists() {
        fs::create_dir_all(&dir)
            .map_err(|e| format!("Failed to create app data dir '{}': {}", dir.display(), e))?;
    }
    Ok(dir.join("state.json"))
}

pub(crate) fn load_app_state_unlocked(app: &AppHandle) -> Result<Option<String>, String> {
    let path = state_file_path(app)?;
    if !path.is_file() {
        return Ok(None);
    }
    let content = fs::read_to_string(&path)
        .map_err(|e| format!("Failed to read state file '{}': {}", path.display(), e))?;
    Ok(Some(content))
}

pub(crate) fn write_state_file_only_unlocked(app: &AppHandle, json: &str) -> Result<(), String> {
    let path = state_file_path(app)?;
    let seq = STATE_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_path = path.with_extension(format!("json.{}.{}.tmp", std::process::id(), seq));
    fs::write(&tmp_path, json.as_bytes())
        .map_err(|e| format!("Failed to write temp state '{}': {}", tmp_path.display(), e))?;
    if let Err(e) = fs::rename(&tmp_path, &path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("Failed to persist state '{}': {}", path.display(), e));
    }
    Ok(())
}

pub(crate) fn save_app_state_with_value_unlocked(
    app: &AppHandle,
    json: &str,
    value: Arc<serde_json::Value>,
) -> Result<(), String> {
    write_state_file_only_unlocked(app, json)?;
    if let Some(ms) = app.try_state::<mobile_server::MobileServerManager>() {
        if ms.is_running() {
            ms.set_live_state_arc(Some(value), true);
        }
    }
    Ok(())
}

pub(crate) fn save_app_state_unlocked(app: &AppHandle, json: &str) -> Result<(), String> {
    write_state_file_only_unlocked(app, json)?;
    if let Some(ms) = app.try_state::<mobile_server::MobileServerManager>() {
        if ms.is_running() {
            if let Ok(val) = serde_json::from_str::<serde_json::Value>(json) {
                ms.set_live_state(Some(val), true);
            }
        }
    }
    Ok(())
}

#[tauri::command]
async fn load_app_state(app: AppHandle) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = state_file_lock().lock().unwrap_or_else(|e| e.into_inner());
        load_app_state_unlocked(&app)
    })
    .await
    .map_err(|e| format!("Failed to load app state: {}", e))?
}

#[tauri::command]
async fn save_app_state(app: AppHandle, json: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = state_file_lock().lock().unwrap_or_else(|e| e.into_inner());
        save_app_state_unlocked(&app, &json)
    })
    .await
    .map_err(|e| format!("Failed to save app state: {}", e))?
}

fn decode_base64(input: &str) -> Result<Vec<u8>, String> {
    let mut out = Vec::with_capacity(input.len() * 3 / 4);
    let mut buf: u32 = 0;
    let mut bits: u8 = 0;
    for b in input.bytes() {
        if b.is_ascii_whitespace() {
            continue;
        }
        if b == b'=' {
            break;
        }
        let val = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => return Err("Invalid base64 character in attachment".to_string()),
        };
        buf = (buf << 6) | (val as u32);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((buf >> bits) & 0xff) as u8);
        }
    }
    Ok(out)
}

#[tauri::command]
fn save_clipboard_attachment(
    app: AppHandle,
    filename: String,
    data_base64: String,
) -> Result<String, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Failed to resolve app data dir: {}", e))?
        .join("attachments");
    if !dir.exists() {
        fs::create_dir_all(&dir)
            .map_err(|e| format!("Failed to create attachments dir '{}': {}", dir.display(), e))?;
    }

    let safe_name: String = filename
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let safe_name = if safe_name.is_empty() {
        "pasted-file.bin".to_string()
    } else {
        safe_name
    };

    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let dest = dir.join(format!("{}-{}", ts, safe_name));
    let bytes = decode_base64(&data_base64)?;
    fs::write(&dest, &bytes)
        .map_err(|e| format!("Failed to write attachment '{}': {}", dest.display(), e))?;
    Ok(dest.to_string_lossy().to_string())
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct LocalUpdateInfo {
    repo_available: bool,
    current_version: String,
    repo_version: Option<String>,
    has_newer_version: bool,
    has_newer_sources: bool,
    has_newer_installer: bool,
    script_path: Option<String>,
    summary: String,
}

pub(crate) fn compile_time_repo_root() -> Option<PathBuf> {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .map(Path::to_path_buf)
}

fn latest_mtime(path: &Path) -> Option<SystemTime> {
    let meta = fs::metadata(path).ok()?;
    if meta.is_file() {
        return meta.modified().ok();
    }
    if !meta.is_dir() {
        return None;
    }
    let mut latest: Option<SystemTime> = None;
    let entries = fs::read_dir(path).ok()?;
    for entry in entries.flatten() {
        let p = entry.path();
        if let Some(name) = p.file_name().and_then(|n| n.to_str()) {
            if matches!(name, "node_modules" | "target" | "dist" | ".git") {
                continue;
            }
        }
        if let Some(t) = latest_mtime(&p) {
            latest = Some(match latest {
                Some(prev) if prev >= t => prev,
                _ => t,
            });
        }
    }
    latest
}

fn files_equal(a: &Path, b: &Path) -> bool {
    let (Ok(meta_a), Ok(meta_b)) = (fs::metadata(a), fs::metadata(b)) else {
        return false;
    };
    if meta_a.len() != meta_b.len() {
        return false;
    }
    if let (Ok(mt_a), Ok(mt_b)) = (meta_a.modified(), meta_b.modified()) {
        if mt_a == mt_b {
            return true;
        }
    }
    let (Ok(mut file_a), Ok(mut file_b)) = (fs::File::open(a), fs::File::open(b)) else {
        return false;
    };
    let mut buf_a = [0u8; 64 * 1024];
    let mut buf_b = [0u8; 64 * 1024];
    loop {
        let Ok(n_a) = file_a.read(&mut buf_a) else {
            return false;
        };
        if n_a == 0 {
            return true;
        }
        let mut filled = 0;
        while filled < n_a {
            match file_b.read(&mut buf_b[filled..n_a]) {
                Ok(0) => return false,
                Ok(n_b) => filled += n_b,
                Err(_) => return false,
            }
        }
        if buf_a[..n_a] != buf_b[..n_a] {
            return false;
        }
    }
}

fn find_newest_installer(repo_root: &Path) -> Option<(PathBuf, SystemTime)> {
    let nsis_dir = repo_root
        .join("src-tauri")
        .join("target")
        .join("release")
        .join("bundle")
        .join("nsis");
    let entries = fs::read_dir(nsis_dir).ok()?;
    let mut best: Option<(PathBuf, SystemTime)> = None;
    for entry in entries.flatten() {
        let p = entry.path();
        let is_setup = p
            .file_name()
            .and_then(|n| n.to_str())
            .map(|s| s.ends_with("-setup.exe"))
            .unwrap_or(false);
        if !is_setup {
            continue;
        }
        if let Ok(mtime) = fs::metadata(&p).and_then(|m| m.modified()) {
            best = match best {
                Some((_, prev)) if prev >= mtime => best,
                _ => Some((p, mtime)),
            };
        }
    }
    best
}

#[tauri::command]
async fn check_local_update() -> LocalUpdateInfo {
    tauri::async_runtime::spawn_blocking(check_local_update_impl)
        .await
        .unwrap_or_else(|_| LocalUpdateInfo {
            repo_available: false,
            current_version: env!("CARGO_PKG_VERSION").to_string(),
            repo_version: None,
            has_newer_version: false,
            has_newer_sources: false,
            has_newer_installer: false,
            script_path: None,
            summary: "Update check failed.".to_string(),
        })
}

fn check_local_update_impl() -> LocalUpdateInfo {
    let current_version = env!("CARGO_PKG_VERSION").to_string();
    let Some(repo_root) = compile_time_repo_root() else {
        return LocalUpdateInfo {
            repo_available: false,
            current_version,
            repo_version: None,
            has_newer_version: false,
            has_newer_sources: false,
            has_newer_installer: false,
            script_path: None,
            summary: "Local source repository not configured.".to_string(),
        };
    };

    let script = repo_root.join("scripts").join("update.bat");
    if !repo_root.is_dir() || !script.is_file() {
        return LocalUpdateInfo {
            repo_available: false,
            current_version,
            repo_version: None,
            has_newer_version: false,
            has_newer_sources: false,
            has_newer_installer: false,
            script_path: None,
            summary: "Update script not found in local repo.".to_string(),
        };
    }

    let repo_version = fs::read_to_string(repo_root.join("package.json"))
        .ok()
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
        .and_then(|v| v.get("version").and_then(|s| s.as_str()).map(str::to_string));

    let running_exe = std::env::current_exe().ok();
    let exe_mtime = running_exe
        .as_deref()
        .and_then(|p| fs::metadata(p).ok())
        .and_then(|m| m.modified().ok());

    let src_paths = [
        repo_root.join("src"),
        repo_root.join("src-tauri").join("src"),
        repo_root.join("src-tauri").join("Cargo.toml"),
        repo_root.join("src-tauri").join("tauri.conf.json"),
        repo_root.join("package.json"),
    ];
    let mut newest_src: Option<SystemTime> = None;
    for p in &src_paths {
        if let Some(t) = latest_mtime(p) {
            newest_src = Some(match newest_src {
                Some(prev) if prev >= t => prev,
                _ => t,
            });
        }
    }

    let has_newer_version = repo_version
        .as_deref()
        .map(|rv| rv != current_version.as_str())
        .unwrap_or(false);

    let has_newer_sources = match (newest_src, exe_mtime) {
        (Some(src_t), Some(exe_t)) => {
            src_t
                .duration_since(exe_t)
                .map(|d| d.as_secs() > 5)
                .unwrap_or(false)
        }
        _ => false,
    };

    let release_exe = repo_root
        .join("src-tauri")
        .join("target")
        .join("release")
        .join(if cfg!(windows) {
            "local-gui-harness.exe"
        } else {
            "local-gui-harness"
        });
    let same_as_release = running_exe
        .as_deref()
        .map(|cur| release_exe.is_file() && files_equal(cur, &release_exe))
        .unwrap_or(false);

    let has_newer_installer = if same_as_release {
        false
    } else {
        match (find_newest_installer(&repo_root), exe_mtime) {
            (Some((_, inst_t)), Some(exe_t)) => {
                inst_t
                    .duration_since(exe_t)
                    .map(|d| d.as_secs() > 120)
                    .unwrap_or(false)
            }
            _ => false,
        }
    };

    let summary = if has_newer_version {
        format!(
            "Local v{} available (running v{}).",
            repo_version.as_deref().unwrap_or("?"),
            current_version
        )
    } else if has_newer_sources {
        "Local source files are newer than this build.".to_string()
    } else if has_newer_installer {
        "A newer installer is built locally and ready to install.".to_string()
    } else {
        format!("Up to date (v{}).", current_version)
    };

    LocalUpdateInfo {
        repo_available: true,
        current_version,
        repo_version,
        has_newer_version,
        has_newer_sources,
        has_newer_installer,
        script_path: Some(script.to_string_lossy().to_string()),
        summary,
    }
}

#[tauri::command]
fn run_local_update() -> Result<(), String> {
    let repo_root = compile_time_repo_root()
        .ok_or_else(|| "Local source repository is not available.".to_string())?;
    let script = repo_root.join("scripts").join("update.bat");
    if !script.is_file() {
        return Err(format!("Update script not found at '{}'.", script.display()));
    }

    #[cfg(windows)]
    {
        Command::new("cmd.exe")
            .args([
                "/C",
                "start",
                "ZenithGUI Update",
                &script.to_string_lossy(),
                "--relaunch",
            ])
            .current_dir(&repo_root)
            .spawn()
            .map_err(|e| format!("Failed to launch update script: {}", e))?;
        Ok(())
    }

    #[cfg(not(windows))]
    {
        Err("Local .bat updater is only supported on Windows.".to_string())
    }
}

fn clean_generated_session_title(raw: &str) -> String {
    let first_line = raw
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty() && !l.starts_with("```"))
        .unwrap_or("");
    let without_label = first_line
        .strip_prefix("Title:")
        .or_else(|| first_line.strip_prefix("title:"))
        .unwrap_or(first_line)
        .trim();
    let cleaned = without_label
        .trim_matches(|c: char| c == '"' || c == '\'' || c == '`' || c == '*' || c == '#' || c == '-')
        .trim_end_matches('.')
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if cleaned.chars().count() > 40 {
        let mut s: String = cleaned.chars().take(39).collect();
        s = s.trim_end().to_string();
        s.push('…');
        s
    } else {
        cleaned
    }
}

#[tauri::command]
async fn generate_session_title(
    project_path: String,
    preferred_harness: Option<String>,
    user_prompt: String,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let trimmed = user_prompt.trim();
        if trimmed.is_empty() {
            return Err("Empty prompt.".to_string());
        }
        let snippet: String = if trimmed.chars().count() > 600 {
            trimmed.chars().take(600).collect()
        } else {
            trimmed.to_string()
        };
        let prompt = format!(
            "Write a short session title (3 to 6 words, max 40 chars) summarizing what the user wants to do. Return only the title with no quotes, markdown, or trailing period.\n\nUser request:\n{}",
            snippet
        );
        let raw = git::run_cheap_summary_prompt(
            &project_path,
            preferred_harness.as_deref(),
            prompt,
        )?;
        let title = clean_generated_session_title(&raw);
        if title.is_empty() {
            Err("CLI returned an empty title.".to_string())
        } else {
            Ok(title)
        }
    })
    .await
    .map_err(|e| format!("Session title task failed: {}", e))?
}

#[tauri::command]
async fn get_mobile_server_status(
    app: AppHandle,
) -> mobile_server::MobileServerStatus {
    let app_clone = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let ms = app_clone.state::<mobile_server::MobileServerManager>();
        ms.status(&app_clone)
    })
    .await
    .unwrap_or_else(|_| mobile_server::MobileServerStatus {
        running: false,
        port: 4177,
        token: String::new(),
        urls: Vec::new(),
        lan_ip: None,
        tailscale_ip: None,
        client_count: 0,
        error: Some("Failed to query mobile server status".to_string()),
    })
}

#[tauri::command]
fn start_mobile_server(
    app: AppHandle,
    ms: State<'_, mobile_server::MobileServerManager>,
    port: Option<u16>,
) -> Result<mobile_server::MobileServerStatus, String> {
    ms.start(app, port)
}

#[tauri::command]
fn stop_mobile_server(
    app: AppHandle,
    ms: State<'_, mobile_server::MobileServerManager>,
) -> mobile_server::MobileServerStatus {
    ms.stop();
    ms.status(&app)
}

#[tauri::command]
fn regenerate_mobile_token(
    app: AppHandle,
    ms: State<'_, mobile_server::MobileServerManager>,
) -> mobile_server::MobileServerStatus {
    ms.regenerate_token(&app)
}

#[tauri::command]
fn sync_mobile_theme(
    ms: State<'_, mobile_server::MobileServerManager>,
    palette: Option<serde_json::Value>,
) {
    ms.set_active_theme(palette);
}

#[tauri::command]
async fn sync_mobile_live_state(
    app: AppHandle,
    json: String,
    broadcast: Option<bool>,
) -> Result<(), String> {
    {
        let ms = app.state::<mobile_server::MobileServerManager>();
        if !ms.is_running() {
            return Ok(());
        }
    }
    let do_broadcast = broadcast.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || {
        let ms = app.state::<mobile_server::MobileServerManager>();
        if !ms.is_running() {
            return Ok(());
        }
        let val = serde_json::from_str::<serde_json::Value>(&json)
            .map_err(|e| format!("Invalid live state JSON: {}", e))?;
        ms.set_live_state(Some(val), do_broadcast);
        Ok(())
    })
    .await
    .map_err(|e| format!("Failed to sync mobile live state: {}", e))?
}

#[tauri::command]
fn open_external_url(url: String) -> Result<(), String> {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return Err("URL cannot be empty.".to_string());
    }
    if trimmed.chars().any(|c| c.is_control()) {
        return Err("URL contains invalid control characters.".to_string());
    }
    let lower = trimmed.to_ascii_lowercase();
    if !(lower.starts_with("https://")
        || lower.starts_with("http://")
        || lower.starts_with("mailto:"))
    {
        return Err("Only http://, https://, and mailto: links are allowed.".to_string());
    }

    #[cfg(windows)]
    {
        Command::new("rundll32")
            .args(["url.dll,FileProtocolHandler", trimmed])
            .spawn()
            .map_err(|e| format!("Failed to open link: {}", e))?;
        return Ok(());
    }

    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .arg(trimmed)
            .spawn()
            .map_err(|e| format!("Failed to open link: {}", e))?;
        return Ok(());
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        Command::new("xdg-open")
            .arg(trimmed)
            .spawn()
            .map_err(|e| format!("Failed to open link: {}", e))?;
        return Ok(());
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .manage(SubprocessManager::default())
        .manage(dsh_acp::DshAcpManager::default())
        .manage(opencode_acp::OpencodeAcpManager::default())
        .manage(RemoteControlManager::default())
        .manage(mobile_server::MobileServerManager::default())
        .manage(window_state::WindowStateManager::default())
        .setup(|app| {
            window_state::restore(app.handle());
            Ok(())
        })
        .on_window_event(|window, event| {
            window_state::handle_window_event(window, event);
        })
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            ensure_project_dir,
            detect_harnesses,
            list_harness_models,
            get_harness_usage,
            start_cli_run,
            start_cli_compact,
            respond_permission,
            cancel_cli_run,
            close_cli_tab,
            get_remote_control_status,
            start_remote_control,
            stop_remote_control,
            get_mobile_server_status,
            start_mobile_server,
            stop_mobile_server,
            regenerate_mobile_token,
            sync_mobile_theme,
            sync_mobile_live_state,
            load_app_state,
            save_app_state,
            save_clipboard_attachment,
            discover_local_projects,
            check_local_update,
            run_local_update,
            files::list_project_dir,
            files::read_file_preview,
            files::create_project_file,
            files::create_project_dir,
            files::write_project_file,
            files::rename_project_entry,
            files::move_project_entry,
            files::copy_project_entry,
            files::delete_project_entry,
            files::reveal_in_explorer,
            open_external_url,
            git::git_status_summary,
            git::git_commit_all,
            git::git_push,
            git::git_generate_commit_message,
            git::git_diff_summary,
            generate_session_title,
            whisper::get_whisper_status,
            whisper::transcribe_audio,
            themes::ensure_theme_folder,
            themes::scan_theme_folder,
            themes::open_theme_folder,
            history::list_past_conversations,
            history::load_claude_transcript
        ])
        .build(tauri::generate_context!())
        .expect("error while building ZenithGUI");

    app.run(|app_handle, event| {
        if matches!(event, tauri::RunEvent::Exit | tauri::RunEvent::ExitRequested { .. }) {
            window_state::flush(app_handle);
            let manager = app_handle.state::<SubprocessManager>();
            manager.cancel_all();
            let dsh_manager = app_handle.state::<dsh_acp::DshAcpManager>();
            dsh_manager.shutdown_all();
            let oc_manager = app_handle.state::<opencode_acp::OpencodeAcpManager>();
            oc_manager.shutdown_all();
            let rc = app_handle.state::<RemoteControlManager>();
            rc.stop_all();
            let ms = app_handle.state::<mobile_server::MobileServerManager>();
            ms.stop();
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_project_paths_and_slugs() {
        let p = normalize_project_path_display("d:/code/sample-project/");
        #[cfg(windows)]
        assert_eq!(p, r"D:\code\sample-project");
        assert_eq!(
            claude_project_slug(r"D:\code\sample-project"),
            "d--code-sample-project"
        );
    }

    #[test]
    fn ignores_temp_and_home_paths() {
        let home = PathBuf::from(r"C:\Users\tester");
        assert!(is_ignored_discovered_path(Path::new(r"C:\Users\tester\AppData\Local\Temp\abc"), Some(&home)));
        assert!(is_ignored_discovered_path(Path::new(r"C:\Users\tester\.gemini\antigravity\brain\xyz\scratch"), Some(&home)));
    }
}
