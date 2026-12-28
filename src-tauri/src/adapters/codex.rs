use super::{
    build_command, drain_stderr_capped, emit_event, kill_process_tree, resolve_cli, validate_cwd,
    ModelOption, NormalizedEvent, SubprocessManager, UsagePatch,
};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::env;
use std::fs;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant, SystemTime};

use tauri::{AppHandle, Manager};

/// Default context window fallback when `models_cache.json` is unavailable.
const DEFAULT_CONTEXT_LIMIT: u64 = 272_000;

#[cfg(windows)]
pub(super) fn npm_executable(shim: &Path) -> Option<PathBuf> {
    let (platform, target) = match env::consts::ARCH {
        "x86_64" => ("codex-win32-x64", "x86_64-pc-windows-msvc"),
        "aarch64" => ("codex-win32-arm64", "aarch64-pc-windows-msvc"),
        _ => return None,
    };
    let dir = shim.parent()?;
    let modules = if dir.ends_with(".bin") {
        dir.parent()?.to_owned()
    } else {
        dir.join("node_modules")
    };
    let package = modules.join("@openai").join("codex");
    if !package.join("bin").join("codex.js").is_file() {
        return None;
    }
    let nested = package.join("node_modules").join("@openai").join(platform);
    let hoisted = modules.join("@openai").join(platform);
    [nested, hoisted, package]
        .into_iter()
        .map(|root| {
            root.join("vendor")
                .join(target)
                .join("bin")
                .join("codex.exe")
        })
        .find(|path| path.is_file())
}

#[cfg(windows)]
pub(super) fn validate_batch_args(args: &[String]) -> Result<(), String> {
    // A non-npm batch shim can interpret these characters as shell syntax.
    if args
        .iter()
        .any(|arg| arg.contains(['&', '|', '<', '>', '^', '%', '!', '"', '(', ')', '\r', '\n']))
    {
        return Err(
            "Codex batch shim cannot safely pass these arguments. Use the native Codex executable."
                .into(),
        );
    }
    Ok(())
}

pub struct CodexParseState {
    pub default_model: String,
    pub default_cwd: String,
    pub session_id: String,
    pub init_emitted: bool,
    pub streamed_text: String,
    pub last_tool_names: HashMap<String, String>,
    pub started_tools: HashSet<String>,
    pub tool_counter: u64,
    pub saw_tool_call: bool,
    pub total_input_tokens: u64,
    pub total_output_tokens: u64,
    pub context_limit: Option<u64>,
}

impl CodexParseState {
    pub fn new(default_model: &str, default_cwd: &str) -> Self {
        let model = default_model.trim().to_string();
        let context_limit = lookup_model_context_limit(&model).or(Some(DEFAULT_CONTEXT_LIMIT));
        Self {
            default_model: model,
            default_cwd: default_cwd.to_string(),
            session_id: String::new(),
            init_emitted: false,
            streamed_text: String::new(),
            last_tool_names: HashMap::new(),
            started_tools: HashSet::new(),
            tool_counter: 0,
            saw_tool_call: false,
            total_input_tokens: 0,
            total_output_tokens: 0,
            context_limit,
        }
    }

    fn next_tool_id(&mut self) -> String {
        self.tool_counter += 1;
        format!("codex-tc-{}", self.tool_counter)
    }

    fn push_message_text(&mut self, text: &str) {
        if !self.streamed_text.is_empty() && !self.streamed_text.ends_with('\n') {
            self.streamed_text.push_str("\n\n");
        }
        self.streamed_text.push_str(text);
    }
}

/// Build safe subprocess argument array for `codex exec` or `codex exec resume`.
/// Uses `-` to read the prompt from stdin so multiline text and special characters
/// never pass through Windows `cmd.exe` escaping.
pub fn build_run_args(
    model: &str,
    session_id: Option<&str>,
    approval_mode: Option<&str>,
    effort: Option<&str>,
    project_path: &str,
    images: &[String],
) -> Result<Vec<String>, String> {
    let sid = session_id.map(str::trim).filter(|s| !s.is_empty());
    let model = model.trim();
    let effort = effort.map(str::trim).filter(|s| !s.is_empty());
    let cwd = project_path.trim();
    if !Path::new(cwd).is_absolute() {
        return Err("Codex requires an absolute project path.".into());
    }
    if [Some(model), effort, sid]
        .into_iter()
        .flatten()
        .any(|value| value.starts_with('-') || value.chars().any(char::is_control))
    {
        return Err("Invalid Codex model, effort or session ID.".into());
    }

    // Only the parent exec command accepts the working directory and sandbox flags.
    let mut args = vec!["exec".into(), "-C".into(), cwd.into()];
    match approval_mode.map(str::trim) {
        Some("bypass") => args.push("--dangerously-bypass-approvals-and-sandbox".into()),
        Some("auto" | "auto_edit") => {
            args.extend(["-s".into(), "workspace-write".into()]);
            args.extend(["--approvals-reviewer".into(), "auto-review".into()]);
        }
        _ => {
            // An existing thread may previously have enabled automatic review.
            // Noninteractive exec cannot grant user-reviewed escalations.
            args.extend(["-s".into(), "read-only".into()]);
            args.extend(["--approvals-reviewer".into(), "user".into()]);
        }
    }
    if sid.is_some() {
        args.push("resume".into());
    } else {
        args.extend(["--color".into(), "never".into()]);
    }
    args.extend(["--json".into(), "--skip-git-repo-check".into()]);
    if !model.is_empty() {
        args.extend(["--model".into(), model.into()]);
    }
    if let Some(level) = effort {
        args.extend(["--effort".into(), level.into()]);
    }
    for image in images {
        if !Path::new(image).is_absolute() || !Path::new(image).is_file() {
            return Err(format!(
                "Codex image must be an existing absolute file path: {image}"
            ));
        }
        args.extend(["--image".into(), image.clone()]);
    }
    if let Some(sid) = sid {
        args.push(sid.into());
    }
    args.push("-".into());
    Ok(args)
}

fn codex_home_dir() -> Option<PathBuf> {
    if let Ok(home) = env::var("CODEX_HOME") {
        let trimmed = home.trim();
        if !trimmed.is_empty() {
            return Some(PathBuf::from(trimmed));
        }
    }
    env::var_os("USERPROFILE")
        .or_else(|| env::var_os("HOME"))
        .map(|h| PathBuf::from(h).join(".codex"))
}

struct ParsedModelsCache {
    path: PathBuf,
    mtime: SystemTime,
    models: Vec<ModelOption>,
    context_limits: HashMap<String, u64>,
}

fn parsed_models_cache() -> &'static Mutex<Option<ParsedModelsCache>> {
    static CACHE: OnceLock<Mutex<Option<ParsedModelsCache>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(None))
}

fn load_models_cache_parsed() -> Option<(Vec<ModelOption>, HashMap<String, u64>)> {
    let path = codex_home_dir()?.join("models_cache.json");
    let mtime = fs::metadata(&path).ok()?.modified().ok()?;

    if let Ok(guard) = parsed_models_cache().lock() {
        if let Some(ref entry) = *guard {
            if entry.path == path && entry.mtime == mtime {
                return Some((entry.models.clone(), entry.context_limits.clone()));
            }
        }
    }

    let raw = fs::read_to_string(&path).ok()?;
    let models = parse_models_cache(&raw);
    let mut context_limits = HashMap::new();
    if let Ok(val) = serde_json::from_str::<Value>(&raw) {
        if let Some(arr) = val.get("models").and_then(Value::as_array) {
            for entry in arr {
                if let (Some(slug), Some(limit)) = (
                    entry.get("slug").and_then(Value::as_str).map(str::trim),
                    entry.get("context_window").and_then(Value::as_u64),
                ) {
                    if !slug.is_empty() {
                        context_limits.insert(slug.to_ascii_lowercase(), limit);
                    }
                }
            }
        }
    }

    if let Ok(mut guard) = parsed_models_cache().lock() {
        *guard = Some(ParsedModelsCache {
            path,
            mtime,
            models: models.clone(),
            context_limits: context_limits.clone(),
        });
    }
    Some((models, context_limits))
}

pub fn parse_models_cache(raw: &str) -> Vec<ModelOption> {
    let Ok(val) = serde_json::from_str::<Value>(raw) else {
        return Vec::new();
    };
    let Some(models) = val.get("models").and_then(Value::as_array) else {
        return Vec::new();
    };

    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for entry in models {
        let visibility = entry
            .get("visibility")
            .and_then(Value::as_str)
            .unwrap_or("list");
        if visibility.eq_ignore_ascii_case("hide") {
            continue;
        }
        let Some(slug) = entry.get("slug").and_then(Value::as_str).map(str::trim) else {
            continue;
        };
        if slug.is_empty() || !seen.insert(slug.to_string()) {
            continue;
        }
        let label = entry
            .get("display_name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(slug)
            .to_string();
        let efforts = entry
            .get("supported_reasoning_levels")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|lvl| lvl.get("effort").and_then(Value::as_str))
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .collect::<Vec<_>>()
            })
            .filter(|v| !v.is_empty());

        out.push(ModelOption {
            id: slug.to_string(),
            label,
            efforts,
        });
    }
    out
}

#[cfg(test)]
pub fn parse_model_context_limit(raw: &str, model_slug: &str) -> Option<u64> {
    let target = model_slug.trim();
    if target.is_empty() {
        return None;
    }
    let val = serde_json::from_str::<Value>(raw).ok()?;
    let models = val.get("models")?.as_array()?;
    for entry in models {
        let slug = entry.get("slug").and_then(Value::as_str).map(str::trim)?;
        if slug.eq_ignore_ascii_case(target) {
            return entry.get("context_window").and_then(Value::as_u64);
        }
    }
    None
}

fn lookup_model_context_limit(model_slug: &str) -> Option<u64> {
    let target = model_slug.trim().to_ascii_lowercase();
    if target.is_empty() {
        return None;
    }
    let (_, limits) = load_models_cache_parsed()?;
    limits.get(&target).copied()
}

pub fn list_models() -> Result<Vec<ModelOption>, String> {
    let (models, _) = load_models_cache_parsed()
        .ok_or_else(|| "Codex models cache not found. Run 'codex login' first.".to_string())?;
    if models.is_empty() {
        Err("No models found in Codex models_cache.json.".to_string())
    } else {
        Ok(models)
    }
}

fn initialize_request() -> Value {
    json!({
        "id": 1,
        "method": "initialize",
        "params": {
            "clientInfo": { "name": "zenithgui", "version": "0.1.0" },
            "capabilities": {}
        }
    })
}

pub fn start_compact(
    app: AppHandle,
    tab_id: String,
    run_id: String,
    model: String,
    project_path: String,
    session_id: Option<String>,
) -> Result<(), String> {
    let session_id = session_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .ok_or("No active Codex session to compact yet.")?
        .to_owned();
    let cwd = validate_cwd(&project_path)?;
    let exe = resolve_cli("codex").ok_or("CLI 'codex' not found.")?;
    let manager = app.state::<SubprocessManager>();
    manager.cancel(&tab_id);
    let args = ["app-server".into(), "--stdio".into()];
    let mut child = build_command(&exe, &args, &cwd)
        .stdin(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Failed to start Codex app-server: {e}"))?;
    let pid = child.id();
    let cancelled = Arc::new(AtomicBool::new(false));
    manager.register(&tab_id, run_id.clone(), pid, Arc::clone(&cancelled), None);

    thread::spawn(move || {
        let stderr = child
            .stderr
            .take()
            .map(|pipe| thread::spawn(move || drain_stderr_capped(pipe)));
        let (tx, rx) = mpsc::sync_channel(16);
        if let Some(stdout) = child.stdout.take() {
            thread::spawn(move || {
                for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                    if let Ok(message) = serde_json::from_str::<Value>(&line) {
                        if tx.send(message).is_err() {
                            break;
                        }
                    }
                }
            });
        }
        let result = match child.stdin.take() {
            Some(mut stdin) => compact_thread(&mut stdin, &rx, &session_id, &model, &cwd),
            None => Err("Could not open Codex app-server stdin.".into()),
        };
        drop(rx);
        if !cancelled.load(Ordering::SeqCst) {
            kill_process_tree(pid);
        }
        let _ = child.wait();
        let manager = app.state::<SubprocessManager>();
        manager.unregister_if_match(&tab_id, &run_id);
        if cancelled.load(Ordering::SeqCst) {
            return;
        }
        let emit = |event| emit_event(&app, &tab_id, &run_id, event);
        match result {
            Ok(stats) => {
                emit(NormalizedEvent::Init {
                    session_id,
                    harness: "codex".into(),
                    model,
                    cwd: cwd.to_string_lossy().into_owned(),
                });
                if let Some(stats) = stats {
                    emit(NormalizedEvent::Usage { stats });
                }
                emit(NormalizedEvent::MessageDone {
                    text: "Codex context compacted.".into(),
                });
            }
            Err(mut message) => {
                if let Some(handle) = stderr.filter(|h| h.is_finished()) {
                    if let Ok(details) = handle.join() {
                        if !details.trim().is_empty() {
                            message.push_str(&format!("\n{}", details.trim()));
                        }
                    }
                }
                emit(NormalizedEvent::Error { message });
            }
        }
        emit(NormalizedEvent::Done);
    });
    Ok(())
}

fn compact_thread(
    stdin: &mut impl Write,
    rx: &mpsc::Receiver<Value>,
    session_id: &str,
    model: &str,
    cwd: &Path,
) -> Result<Option<UsagePatch>, String> {
    let mut send = |request: Value| {
        writeln!(stdin, "{request}")
            .and_then(|_| stdin.flush())
            .map_err(|e| format!("Failed to write to Codex app-server: {e}"))
    };
    let receive = |deadline: Instant| {
        rx.recv_timeout(deadline.saturating_duration_since(Instant::now()))
            .map_err(|error| match error {
                mpsc::RecvTimeoutError::Timeout => "Timed out waiting for Codex compaction.",
                mpsc::RecvTimeoutError::Disconnected => {
                    "Codex app-server closed before compaction finished."
                }
            })
    };
    let startup_deadline = Instant::now() + Duration::from_secs(30);
    let response = |id: u64| -> Result<Value, String> {
        loop {
            let message = receive(startup_deadline)?;
            if message["id"] != id || message.get("method").is_some() {
                continue;
            }
            if let Some(result) = message.get("result").filter(|value| value.is_object()) {
                return Ok(result.clone());
            }
            return Err(extract_error_message(
                &message,
                "Codex app-server request failed.",
            ));
        }
    };
    send(initialize_request())?;
    response(1)?;
    send(json!({"method": "initialized"}))?;
    // Check the stored directory before resume can override it with the requested cwd.
    send(json!({"id": 2, "method": "thread/read", "params": {"threadId": session_id}}))?;
    let stored = response(2)?;
    let thread = &stored["thread"];
    if thread["id"].as_str() != Some(session_id) {
        return Err("Codex returned a different thread.".into());
    }
    let stored_cwd = thread["cwd"]
        .as_str()
        .ok_or("Codex thread has no project directory.")?;
    let project = cwd.canonicalize().map_err(|e| e.to_string())?;
    if Path::new(stored_cwd).canonicalize().ok().as_ref() != Some(&project) {
        return Err("Codex thread belongs to a different project.".into());
    }
    let mut params = json!({
        "threadId": session_id,
        "cwd": cwd,
        "sandbox": "read-only",
        "approvalPolicy": "never",
        "excludeTurns": true
    });
    if !model.trim().is_empty() {
        params["model"] = json!(model.trim());
    }
    send(json!({"id": 3, "method": "thread/resume", "params": params}))?;
    if response(3)?["thread"]["id"].as_str() != Some(session_id) {
        return Err("Codex resumed a different thread.".into());
    }
    send(json!({
        "id": 4, "method": "thread/compact/start",
        "params": {"threadId": session_id}
    }))?;
    let deadline = Instant::now() + Duration::from_secs(300);
    let mut acknowledged = false;
    let mut turn_id = None;
    let mut completed = false;
    let mut stats = None;
    loop {
        let message = receive(deadline)?;
        if message["id"] == 4 && message.get("method").is_none() {
            if message.get("error").is_some() || !message["result"].is_object() {
                return Err(extract_error_message(
                    &message,
                    "Codex app-server request failed.",
                ));
            }
            acknowledged = true;
        } else {
            let params = &message["params"];
            if params["threadId"].as_str() != Some(session_id) {
                continue;
            }
            match message["method"].as_str() {
                Some("item/completed") if params["item"]["type"] == "contextCompaction" => {
                    turn_id = params["turnId"].as_str().map(str::to_owned);
                }
                Some("thread/tokenUsage/updated") => {
                    let usage = &params["tokenUsage"];
                    stats = Some(UsagePatch {
                        context_used: usage["last"]["totalTokens"].as_u64(),
                        context_limit: usage["modelContextWindow"].as_u64(),
                        input_tokens: None,
                        output_tokens: None,
                        cost_usd: None,
                    });
                }
                Some("error") if params["willRetry"] != true => {
                    return Err(extract_error_message(params, "Codex compaction failed."));
                }
                Some("turn/completed") => {
                    let turn = &params["turn"];
                    if let Some(id) = turn_id.as_deref() {
                        if turn["id"].as_str() != Some(id) {
                            continue;
                        }
                    }
                    if turn["status"] != "completed" {
                        return Err(extract_error_message(turn, "Codex compaction interrupted."));
                    }
                    if turn_id.is_none() {
                        return Err("Codex turn ended without compacting the context.".into());
                    }
                    completed = true;
                }
                _ => {}
            }
        }
        // The start response acknowledges the request. Wait for the actual turn as well.
        if acknowledged && completed {
            return Ok(stats);
        }
    }
}

/// Query ChatGPT/Codex account rate limits via `codex app-server --stdio`.
/// Uses safe subprocess argument arrays and does not touch credentials directly.
pub fn fetch_usage() -> Result<String, String> {
    let exe = resolve_cli("codex").ok_or_else(|| "CLI 'codex' not found.".to_string())?;
    let cwd = env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let args = vec!["app-server".to_string(), "--stdio".to_string()];

    let mut child = build_command(&exe, &args, &cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("Failed to start 'codex app-server': {}", e))?;

    let mut stdin = child
        .stdin
        .take()
        .ok_or_else(|| "Failed to open stdin for codex app-server.".to_string())?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "Failed to open stdout for codex app-server.".to_string())?;

    let (tx, rx) = mpsc::channel::<String>();
    thread::spawn(move || {
        let reader = BufReader::new(stdout);
        for line in reader.lines() {
            match line {
                Ok(l) => {
                    if tx.send(l).is_err() {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
    });

    let init_req = initialize_request();
    let deadline = Instant::now() + Duration::from_secs(15);

    let send_err = (|| -> Result<(), String> {
        writeln!(stdin, "{}", init_req).map_err(|e| e.to_string())?;
        stdin.flush().map_err(|e| e.to_string())
    })();
    if let Err(e) = send_err {
        let _ = child.kill();
        let _ = child.wait();
        return Err(format!("Failed to initialize codex app-server: {}", e));
    }

    let mut result: Result<String, String> = Err("Timed out waiting for codex rate limits.".into());
    let mut initialized_sent = false;

    while let Some(remaining) = deadline.checked_duration_since(Instant::now()) {
        let Ok(line) = rx.recv_timeout(remaining) else {
            break;
        };
        let Ok(val) = serde_json::from_str::<Value>(line.trim()) else {
            continue;
        };
        let Some(id) = val.get("id").and_then(Value::as_i64) else {
            continue;
        };
        if id == 1 && !initialized_sent {
            if let Some(err) = val.get("error") {
                result = Err(format!("codex initialize error: {}", err));
                break;
            }
            let initialized = json!({ "jsonrpc": "2.0", "method": "initialized" });
            let read_req = json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "account/rateLimits/read",
                "params": { "excludeResetCreditDetails": true }
            });
            let write_res = (|| -> Result<(), String> {
                writeln!(stdin, "{}", initialized).map_err(|e| e.to_string())?;
                writeln!(stdin, "{}", read_req).map_err(|e| e.to_string())?;
                stdin.flush().map_err(|e| e.to_string())
            })();
            if let Err(e) = write_res {
                result = Err(format!("Failed to request codex rate limits: {}", e));
                break;
            }
            initialized_sent = true;
        } else if id == 2 {
            if let Some(err) = val.get("error") {
                result = Err(format!("codex rateLimits error: {}", err));
            } else if let Some(res) = val.get("result") {
                result = Ok(res.to_string());
            } else {
                result = Err("codex rateLimits returned empty result.".into());
            }
            break;
        }
    }

    drop(stdin);
    let _ = child.kill();
    let _ = child.wait();
    result
}

fn value_to_output_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Null => String::new(),
        other => serde_json::to_string_pretty(other).unwrap_or_else(|_| other.to_string()),
    }
}

fn format_file_changes(item: &Value) -> String {
    let Some(changes) = item.get("changes").and_then(Value::as_array) else {
        return String::new();
    };
    let mut lines = Vec::new();
    for ch in changes {
        let kind = ch.get("kind").and_then(Value::as_str).unwrap_or("update");
        let path = ch.get("path").and_then(Value::as_str).unwrap_or("");
        if !path.is_empty() {
            lines.push(format!("{kind}: {path}"));
        }
    }
    lines.join("\n")
}

fn extract_reasoning_text(item: &Value) -> Option<String> {
    if let Some(t) = item.get("text").and_then(Value::as_str) {
        if !t.is_empty() {
            return Some(t.to_string());
        }
    }
    if let Some(summary) = item.get("summary").and_then(Value::as_array) {
        let joined: Vec<&str> = summary
            .iter()
            .filter_map(Value::as_str)
            .filter(|s| !s.is_empty())
            .collect();
        if !joined.is_empty() {
            return Some(joined.join("\n"));
        }
    }
    None
}

fn extract_error_message(val: &Value, fallback: &str) -> String {
    val.get("error")
        .and_then(|e| {
            e.get("message")
                .and_then(Value::as_str)
                .or_else(|| e.as_str())
        })
        .or_else(|| val.get("message").and_then(Value::as_str))
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(fallback)
        .to_string()
}

fn is_valid_session_id(session_id: &str) -> bool {
    !session_id.is_empty()
        && !session_id.contains("..")
        && session_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn find_rollout_file_in(dir: &Path, suffix: &str, depth: usize) -> Option<PathBuf> {
    let entries = fs::read_dir(dir).ok()?;
    let mut subdirs = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let file_name = entry.file_name();
        let name = file_name.to_string_lossy();
        if path.is_file() {
            if name.ends_with(suffix) {
                return Some(path);
            }
        } else if depth > 0 && path.is_dir() {
            subdirs.push((name.into_owned(), path));
        }
    }
    // Codex stores sessions under YYYY/MM/DD, so scan newest folders first.
    subdirs.sort_by(|a, b| b.0.cmp(&a.0));
    for (_, sub) in subdirs {
        if let Some(found) = find_rollout_file_in(&sub, suffix, depth - 1) {
            return Some(found);
        }
    }
    None
}

fn read_tail_text(path: &Path, max_bytes: u64) -> Option<(String, bool)> {
    let mut file = fs::File::open(path).ok()?;
    let len = file.metadata().ok()?.len();
    let truncated = len > max_bytes;
    let start = len.saturating_sub(max_bytes);
    file.seek(SeekFrom::Start(start)).ok()?;
    let mut buf = Vec::new();
    file.read_to_end(&mut buf).ok()?;
    Some((String::from_utf8_lossy(&buf).into_owned(), truncated))
}

/// Extract the latest per-request `last_token_usage` and `model_context_window`
/// from a Codex session rollout JSONL snippet.
pub fn parse_rollout_context_usage(content: &str) -> Option<(Option<u64>, Option<u64>)> {
    for line in content.lines().rev() {
        let trimmed = line.trim();
        if trimmed.is_empty() || !trimmed.contains("\"token_count\"") {
            continue;
        }
        let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        if val.get("type").and_then(Value::as_str) != Some("event_msg") {
            continue;
        }
        let Some(payload) = val.get("payload") else {
            continue;
        };
        if payload.get("type").and_then(Value::as_str) != Some("token_count") {
            continue;
        }
        let Some(info) = payload.get("info").filter(|v| v.is_object()) else {
            continue;
        };
        let last_usage = info.get("last_token_usage");
        let context_used = last_usage
            .and_then(|u| {
                u.get("total_tokens")
                    .and_then(Value::as_u64)
                    .or_else(|| {
                        let i = u.get("input_tokens").and_then(Value::as_u64);
                        let o = u.get("output_tokens").and_then(Value::as_u64);
                        match (i, o) {
                            (Some(i), Some(o)) => Some(i + o),
                            (Some(i), None) => Some(i),
                            _ => None,
                        }
                    })
            })
            .filter(|&v| v > 0);
        let context_limit = info
            .get("model_context_window")
            .and_then(Value::as_u64)
            .filter(|&v| v > 0);
        if context_used.is_some() || context_limit.is_some() {
            return Some((context_used, context_limit));
        }
    }
    None
}

fn lookup_session_context_usage_in(
    sessions_root: &Path,
    session_id: &str,
) -> Option<(Option<u64>, Option<u64>)> {
    if !is_valid_session_id(session_id) {
        return None;
    }
    let suffix = format!("-{session_id}.jsonl");
    let path = find_rollout_file_in(sessions_root, &suffix, 4)?;
    let (tail, truncated) = read_tail_text(&path, 512 * 1024)?;
    if let Some(usage) = parse_rollout_context_usage(&tail) {
        return Some(usage);
    }
    if truncated {
        let (larger_tail, _) = read_tail_text(&path, 4 * 1024 * 1024)?;
        return parse_rollout_context_usage(&larger_tail);
    }
    None
}

fn lookup_session_context_usage(session_id: &str) -> Option<(Option<u64>, Option<u64>)> {
    if !is_valid_session_id(session_id) {
        return None;
    }
    let home = codex_home_dir()?;
    lookup_session_context_usage_in(&home.join("sessions"), session_id)
        .or_else(|| lookup_session_context_usage_in(&home.join("archived_sessions"), session_id))
}

fn resolve_turn_context_usage(
    state: &CodexParseState,
    input_tokens: Option<u64>,
    output_tokens: Option<u64>,
    rollout_usage: Option<(Option<u64>, Option<u64>)>,
) -> (Option<u64>, Option<u64>) {
    let single_call_fallback = || {
        if state.saw_tool_call {
            // `codex exec --json` sums `turn.completed.usage` across all model calls
            // in the turn; without `last_token_usage`, avoid overwriting contextUsed
            // with cumulative totals (e.g. 1.4M on a 272k window).
            None
        } else {
            // Codex `input_tokens` already includes `cached_input_tokens`.
            match (input_tokens, output_tokens) {
                (Some(i), Some(o)) => Some(i + o),
                (Some(i), None) => Some(i),
                _ => None,
            }
        }
    };
    match rollout_usage {
        Some((used, limit)) => (used.or_else(single_call_fallback), limit.or(state.context_limit)),
        None => (single_call_fallback(), state.context_limit),
    }
}

pub fn parse_line(line: &str, state: &mut CodexParseState) -> Vec<NormalizedEvent> {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }

    let val: Value = match serde_json::from_str(trimmed) {
        Ok(v) => v,
        Err(_) => return Vec::new(),
    };

    let mut events = Vec::new();
    let ev_type = val.get("type").and_then(Value::as_str).unwrap_or("");

    match ev_type {
        "thread.started" => {
            if let Some(tid) = val.get("thread_id").and_then(Value::as_str) {
                if !tid.is_empty() {
                    state.session_id = tid.to_string();
                }
            }
            if !state.init_emitted && !state.session_id.is_empty() {
                state.init_emitted = true;
                events.push(NormalizedEvent::Init {
                    session_id: state.session_id.clone(),
                    harness: "codex".to_string(),
                    model: state.default_model.clone(),
                    cwd: state.default_cwd.clone(),
                });
            }
        }
        "item.started" | "item.completed" => {
            let is_completed = ev_type == "item.completed";
            let Some(item) = val.get("item") else {
                return events;
            };
            let item_type = item.get("type").and_then(Value::as_str).unwrap_or("");
            let id = item
                .get("id")
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or_else(|| state.next_tool_id());

            match item_type {
                "agent_message" => {
                    if is_completed {
                        if let Some(text) = item.get("text").and_then(Value::as_str) {
                            if !text.is_empty() {
                                let sep = if !state.streamed_text.is_empty()
                                    && !state.streamed_text.ends_with('\n')
                                {
                                    "\n\n"
                                } else {
                                    ""
                                };
                                state.push_message_text(text);
                                events.push(NormalizedEvent::MessageDelta {
                                    text: format!("{sep}{text}"),
                                });
                            }
                        }
                    }
                }
                "reasoning" => {
                    if is_completed {
                        if let Some(text) = extract_reasoning_text(item) {
                            events.push(NormalizedEvent::ThinkingDelta { text });
                        }
                    }
                }
                "command_execution" => {
                    state.saw_tool_call = true;
                    let name = "Command".to_string();
                    let command = item
                        .get("command")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    let input = json!({ "command": command });

                    if !is_completed {
                        state.started_tools.insert(id.clone());
                        state.last_tool_names.insert(id.clone(), name.clone());
                        events.push(NormalizedEvent::ToolUse { id, name, input });
                    } else {
                        if !state.started_tools.contains(&id) {
                            state.last_tool_names.insert(id.clone(), name.clone());
                            events.push(NormalizedEvent::ToolUse {
                                id: id.clone(),
                                name: name.clone(),
                                input,
                            });
                        }
                        let exit_code = item.get("exit_code").and_then(Value::as_i64);
                        let status = item.get("status").and_then(Value::as_str).unwrap_or("");
                        let is_error = status == "failed" || exit_code.is_some_and(|c| c != 0);
                        let output = item
                            .get("aggregated_output")
                            .map(value_to_output_string)
                            .unwrap_or_default();
                        state.started_tools.remove(&id);
                        state.last_tool_names.remove(&id);
                        events.push(NormalizedEvent::ToolResult {
                            id,
                            name,
                            output,
                            is_error: if is_error { Some(true) } else { None },
                        });
                    }
                }
                "file_change" => {
                    state.saw_tool_call = true;
                    let name = "FileChange".to_string();
                    let changes = item.get("changes").cloned().unwrap_or_else(|| json!([]));
                    let input = json!({ "changes": changes });

                    if !is_completed {
                        state.started_tools.insert(id.clone());
                        state.last_tool_names.insert(id.clone(), name.clone());
                        events.push(NormalizedEvent::ToolUse { id, name, input });
                    } else {
                        if !state.started_tools.contains(&id) {
                            state.last_tool_names.insert(id.clone(), name.clone());
                            events.push(NormalizedEvent::ToolUse {
                                id: id.clone(),
                                name: name.clone(),
                                input,
                            });
                        }
                        let status = item.get("status").and_then(Value::as_str).unwrap_or("");
                        let output = format_file_changes(item);
                        state.started_tools.remove(&id);
                        state.last_tool_names.remove(&id);
                        events.push(NormalizedEvent::ToolResult {
                            id,
                            name,
                            output,
                            is_error: if status == "failed" { Some(true) } else { None },
                        });
                    }
                }
                "mcp_tool_call" => {
                    state.saw_tool_call = true;
                    let server = item.get("server").and_then(Value::as_str).unwrap_or("");
                    let tool = item.get("tool").and_then(Value::as_str).unwrap_or("mcp_tool");
                    let name = if server.is_empty() {
                        tool.to_string()
                    } else {
                        format!("{server}:{tool}")
                    };
                    let input = item.get("arguments").cloned().unwrap_or_else(|| json!({}));

                    if !is_completed {
                        state.started_tools.insert(id.clone());
                        state.last_tool_names.insert(id.clone(), name.clone());
                        events.push(NormalizedEvent::ToolUse { id, name, input });
                    } else {
                        if !state.started_tools.contains(&id) {
                            state.last_tool_names.insert(id.clone(), name.clone());
                            events.push(NormalizedEvent::ToolUse {
                                id: id.clone(),
                                name: name.clone(),
                                input,
                            });
                        }
                        let status = item.get("status").and_then(Value::as_str).unwrap_or("");
                        let has_err = item.get("error").is_some_and(|e| !e.is_null());
                        let is_error = status == "failed" || has_err;
                        let output = if has_err {
                            item.get("error")
                                .map(value_to_output_string)
                                .unwrap_or_default()
                        } else {
                            item.get("result")
                                .map(value_to_output_string)
                                .unwrap_or_default()
                        };
                        state.started_tools.remove(&id);
                        state.last_tool_names.remove(&id);
                        events.push(NormalizedEvent::ToolResult {
                            id,
                            name,
                            output,
                            is_error: if is_error { Some(true) } else { None },
                        });
                    }
                }
                "web_search" => {
                    state.saw_tool_call = true;
                    let name = "WebSearch".to_string();
                    let query = item
                        .get("query")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    let input = json!({ "query": query });

                    if !is_completed {
                        state.started_tools.insert(id.clone());
                        state.last_tool_names.insert(id.clone(), name.clone());
                        events.push(NormalizedEvent::ToolUse { id, name, input });
                    } else {
                        if !state.started_tools.contains(&id) {
                            state.last_tool_names.insert(id.clone(), name.clone());
                            events.push(NormalizedEvent::ToolUse {
                                id: id.clone(),
                                name: name.clone(),
                                input,
                            });
                        }
                        state.started_tools.remove(&id);
                        state.last_tool_names.remove(&id);
                        events.push(NormalizedEvent::ToolResult {
                            id,
                            name,
                            output: query,
                            is_error: None,
                        });
                    }
                }
                "error" => {
                    if is_completed {
                        let msg = item
                            .get("message")
                            .and_then(Value::as_str)
                            .unwrap_or("Codex item error")
                            .to_string();
                        events.push(NormalizedEvent::Error { message: msg });
                    }
                }
                _ => {}
            }
        }
        "turn.completed" => {
            if !state.streamed_text.is_empty() {
                events.push(NormalizedEvent::MessageDone {
                    text: state.streamed_text.clone(),
                });
            }
            if let Some(usage) = val.get("usage") {
                let input_tokens = usage.get("input_tokens").and_then(Value::as_u64);
                let output_tokens = usage.get("output_tokens").and_then(Value::as_u64);
                if let Some(i) = input_tokens {
                    state.total_input_tokens = state.total_input_tokens.saturating_add(i);
                }
                if let Some(o) = output_tokens {
                    state.total_output_tokens = state.total_output_tokens.saturating_add(o);
                }
                // `codex exec --json` reports turn-cumulative token totals in
                // `turn.completed.usage`. Prefer the latest `last_token_usage`
                // snapshot from Codex's session rollout JSONL when available.
                let rollout_usage = lookup_session_context_usage(&state.session_id);
                let (context_used, context_limit) =
                    resolve_turn_context_usage(state, input_tokens, output_tokens, rollout_usage);
                if input_tokens.is_some() || output_tokens.is_some() {
                    events.push(NormalizedEvent::Usage {
                        stats: UsagePatch {
                            input_tokens: Some(state.total_input_tokens),
                            output_tokens: Some(state.total_output_tokens),
                            context_used,
                            context_limit,
                            cost_usd: None,
                        },
                    });
                }
            }
        }
        "turn.failed" => {
            events.push(NormalizedEvent::Error {
                message: extract_error_message(&val, "Codex turn failed."),
            });
        }
        "error" => {
            events.push(NormalizedEvent::Error {
                message: extract_error_message(&val, "Codex stream error."),
            });
        }
        _ => {}
    }

    events
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codex_exec_applies_project_and_permissions_before_resume() {
        let cwd = env::current_dir().unwrap();
        let cwd = cwd.to_str().unwrap();
        for sid in [None, Some("tid-123")] {
            for mode in [
                None,
                Some("ask"),
                Some("plan"),
                Some("auto"),
                Some("auto_edit"),
                Some("bypass"),
            ] {
                let args = build_run_args("model", sid, mode, Some("high"), cwd, &[]).unwrap();
                assert_eq!(args[..3], ["exec", "-C", cwd]);
                let end = args
                    .iter()
                    .position(|a| a == "resume")
                    .unwrap_or(args.len());
                let flags = &args[..end];
                match mode {
                    Some("auto" | "auto_edit") => {
                        assert!(flags.windows(2).any(|w| w == ["-s", "workspace-write"]));
                        assert!(flags
                            .windows(2)
                            .any(|w| w == ["--approvals-reviewer", "auto-review"]));
                    }
                    Some("bypass") => {
                        assert!(flags
                            .iter()
                            .any(|a| a == "--dangerously-bypass-approvals-and-sandbox"));
                    }
                    _ => {
                        assert!(flags.windows(2).any(|w| w == ["-s", "read-only"]));
                        assert!(flags
                            .windows(2)
                            .any(|w| w == ["--approvals-reviewer", "user"]));
                    }
                }
                assert!(args.windows(2).any(|w| w == ["--effort", "high"]));
                assert!(args.windows(2).any(|w| w == ["--model", "model"]));
                if let Some(sid) = sid {
                    assert_eq!(args[args.len() - 2], sid);
                    assert!(!args.iter().any(|a| a == "--color"));
                }
                assert_eq!(args.last().unwrap(), "-");
            }
        }
    }

    #[test]
    fn codex_exec_attaches_each_image_and_rejects_invalid_args() {
        let cwd = env::current_dir().unwrap();
        let images = ["icons/icon.png", "icons/icon.ico"]
            .map(|file| cwd.join(file).to_string_lossy().into_owned());
        let cwd = cwd.to_str().unwrap();
        for sid in [None, Some("tid-123")] {
            let args = build_run_args("model", sid, None, None, cwd, &images).unwrap();
            let attached: Vec<_> = args
                .windows(2)
                .filter(|w| w[0] == "--image")
                .map(|w| &w[1])
                .collect();
            assert_eq!(attached, images.iter().collect::<Vec<_>>());
        }
        assert!(build_run_args("model", Some("--last"), None, None, cwd, &[]).is_err());
        assert!(build_run_args("model", None, None, None, cwd, &["image.png".into()]).is_err());
        assert!(build_run_args("model", None, None, None, ".", &[]).is_err());
    }

    fn simulate_compaction(
        stored_cwd: &Path,
        messages: &[Value],
    ) -> (Result<Option<UsagePatch>, String>, Vec<Value>) {
        let (tx, rx) = mpsc::channel();
        tx.send(json!({"id": 1, "result": {}})).unwrap();
        tx.send(json!({"id": 2, "result": {"thread": {"id": "tid", "cwd": stored_cwd}}}))
            .unwrap();
        tx.send(json!({"id": 3, "result": {"thread": {"id": "tid"}}}))
            .unwrap();
        for message in messages {
            tx.send(message.clone()).unwrap();
        }
        drop(tx);
        let mut output = Vec::new();
        let result = compact_thread(&mut output, &rx, "tid", "model", Path::new("."));
        let requests = output
            .as_slice()
            .lines()
            .map(|line| serde_json::from_str(&line.unwrap()).unwrap())
            .collect();
        (result, requests)
    }

    #[test]
    fn native_compaction_waits_for_matching_completed_turn() {
        let (result, requests) = simulate_compaction(
            Path::new("."),
            &[
                json!({"id": 4, "result": {}}),
                json!({"method": "turn/completed", "params": {"threadId": "other", "turn": {"status": "completed"}}}),
                json!({"method": "item/completed", "params": {"threadId": "tid", "turnId": "t", "item": {"type": "contextCompaction"}}}),
                json!({"method": "thread/tokenUsage/updated", "params": {"threadId": "tid", "tokenUsage": {"last": {"totalTokens": 512}, "modelContextWindow": 4096}}}),
                json!({"method": "turn/completed", "params": {"threadId": "tid", "turn": {"id": "t", "status": "completed"}}}),
            ],
        );
        let stats = result.unwrap().unwrap();
        assert_eq!(stats.context_used, Some(512));
        assert_eq!(stats.context_limit, Some(4096));
        assert_eq!(requests.len(), 5);
        assert_eq!(requests[0]["method"], "initialize");
        assert_eq!(requests[1]["method"], "initialized");
        assert_eq!(requests[2]["method"], "thread/read");
        assert_eq!(requests[3]["method"], "thread/resume");
        assert_eq!(requests[3]["params"]["cwd"], ".");
        assert_eq!(requests[3]["params"]["sandbox"], "read-only");
        assert_eq!(requests[4]["method"], "thread/compact/start");
        assert_eq!(requests[4]["params"]["threadId"], "tid");
    }

    #[test]
    fn native_compaction_rejects_foreign_project_before_resume() {
        let (result, requests) = simulate_compaction(Path::new(".."), &[]);
        assert!(result.unwrap_err().contains("different project"));
        assert_eq!(requests.len(), 3);
    }

    #[test]
    fn native_compaction_reports_rpc_and_turn_failures() {
        let (result, _) = simulate_compaction(
            Path::new("."),
            &[json!({"id": 4, "error": {"message": "Busy"}})],
        );
        assert_eq!(result.unwrap_err(), "Busy");
        let (result, _) = simulate_compaction(Path::new("."), &[json!({"id": 4, "result": {}})]);
        assert!(result.is_err());
        let (result, _) = simulate_compaction(
            Path::new("."),
            &[
                json!({"id": 4, "result": {}}),
                json!({"method": "turn/completed", "params": {"threadId": "tid", "turn": {"status": "failed", "error": {"message": "Quota exhausted"}}}}),
            ],
        );
        assert_eq!(result.unwrap_err(), "Quota exhausted");
    }

    #[test]
    fn parses_codex_jsonl_event_sequence() {
        let mut st = CodexParseState::new("gpt-6-luna", r"D:\proj");

        let e1 = parse_line(
            r#"{"type":"thread.started","thread_id":"01a2bc00-test"}"#,
            &mut st,
        );
        assert!(matches!(
            e1.first(),
            Some(NormalizedEvent::Init { session_id, harness, model, .. })
                if session_id == "01a2bc00-test" && harness == "codex" && model == "gpt-6-luna"
        ));

        let e2 = parse_line(
            r#"{"type":"item.completed","item":{"id":"r_1","type":"reasoning","text":"Checking repo"}}"#,
            &mut st,
        );
        assert!(matches!(
            e2.first(),
            Some(NormalizedEvent::ThinkingDelta { text }) if text == "Checking repo"
        ));

        let e3 = parse_line(
            r#"{"type":"item.started","item":{"id":"c_1","type":"command_execution","command":"git status","status":"in_progress"}}"#,
            &mut st,
        );
        assert!(matches!(
            e3.first(),
            Some(NormalizedEvent::ToolUse { id, name, .. }) if id == "c_1" && name == "Command"
        ));

        let e4 = parse_line(
            r#"{"type":"item.completed","item":{"id":"c_1","type":"command_execution","command":"git status","aggregated_output":"clean","exit_code":0,"status":"completed"}}"#,
            &mut st,
        );
        assert!(matches!(
            e4.first(),
            Some(NormalizedEvent::ToolResult { id, output, is_error, .. })
                if id == "c_1" && output == "clean" && is_error.is_none()
        ));

        let e5 = parse_line(
            r#"{"type":"item.completed","item":{"id":"f_1","type":"file_change","changes":[{"path":"src/main.rs","kind":"update"}],"status":"completed"}}"#,
            &mut st,
        );
        assert_eq!(e5.len(), 2);
        assert!(matches!(&e5[0], NormalizedEvent::ToolUse { name, .. } if name == "FileChange"));
        assert!(matches!(&e5[1], NormalizedEvent::ToolResult { output, .. } if output.contains("src/main.rs")));

        let e6 = parse_line(
            r#"{"type":"item.completed","item":{"id":"m_1","type":"agent_message","text":"All done."}}"#,
            &mut st,
        );
        assert!(matches!(
            e6.first(),
            Some(NormalizedEvent::MessageDelta { text }) if text == "All done."
        ));

        let e7 = parse_line(
            r#"{"type":"turn.completed","usage":{"input_tokens":11971,"cached_input_tokens":9216,"output_tokens":5}}"#,
            &mut st,
        );
        assert!(matches!(
            e7.first(),
            Some(NormalizedEvent::MessageDone { text }) if text == "All done."
        ));
        assert!(e7.iter().any(|ev| matches!(
            ev,
            NormalizedEvent::Usage { stats }
                if stats.input_tokens == Some(11971)
                    && stats.output_tokens == Some(5)
                    && stats.context_used.is_none()
        )));

        let e8 = parse_line(
            r#"{"type":"turn.failed","error":{"message":"Quota exceeded"}}"#,
            &mut st,
        );
        assert!(matches!(
            e8.first(),
            Some(NormalizedEvent::Error { message }) if message == "Quota exceeded"
        ));
    }

    #[test]
    fn uses_rollout_last_token_usage_instead_of_cumulative_turn_totals() {
        let rollout = [
            r#"{"type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":1400000,"output_tokens":15000,"total_tokens":1415000},"last_token_usage":{"input_tokens":201200,"cached_input_tokens":190000,"output_tokens":800,"total_tokens":202000},"model_context_window":258400}}}"#,
            r#"{"type":"event_msg","payload":{"type":"token_count","info":null,"rate_limits":{}}}"#,
        ]
        .join("\n");
        let parsed = parse_rollout_context_usage(&rollout);
        assert_eq!(parsed, Some((Some(202_000), Some(258_400))));

        let mut st = CodexParseState::new("gpt-5", ".");
        st.saw_tool_call = true;
        st.context_limit = Some(272_000);
        assert_eq!(
            resolve_turn_context_usage(&st, Some(1_400_000), Some(15_000), parsed),
            (Some(202_000), Some(258_400))
        );
        assert_eq!(
            resolve_turn_context_usage(&st, Some(1_400_000), Some(15_000), None),
            (None, Some(272_000))
        );

        let mut single_step = CodexParseState::new("gpt-5", ".");
        single_step.context_limit = Some(272_000);
        assert_eq!(
            resolve_turn_context_usage(&single_step, Some(11_971), Some(5), None),
            (Some(11_976), Some(272_000))
        );
    }

    #[test]
    fn parses_models_cache_and_filters_hidden_entries() {
        let sample = r#"{
            "models": [
                {
                    "slug": "gpt-6.1-sol",
                    "display_name": "GPT-6.1-Sol",
                    "visibility": "list",
                    "context_window": 500000,
                    "supported_reasoning_levels": [{"effort": "low"}, {"effort": "high"}]
                },
                {
                    "slug": "codex-auto-review",
                    "display_name": "Codex Auto Review",
                    "visibility": "hide",
                    "context_window": 272000
                }
            ]
        }"#;
        let models = parse_models_cache(sample);
        assert_eq!(models.len(), 1);
        assert_eq!(models[0].id, "gpt-6.1-sol");
        assert_eq!(models[0].label, "GPT-6.1-Sol");
        assert_eq!(
            models[0].efforts,
            Some(vec!["low".to_string(), "high".to_string()])
        );
        assert_eq!(parse_model_context_limit(sample, "gpt-6.1-sol"), Some(500_000));
    }
}
