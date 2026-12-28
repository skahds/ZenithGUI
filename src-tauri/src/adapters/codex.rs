use super::{build_command, resolve_cli, ModelOption, NormalizedEvent, UsagePatch};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::env;
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::mpsc;
use std::sync::{Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant, SystemTime};

/// Prompt used when compacting/summarizing an active Codex session.
pub const COMPACT_PROMPT: &str = "Provide a concise handoff summary of our progress so far: key decisions, files changed, current state, and remaining next steps. Do not modify any files.";

/// Default context window fallback when `models_cache.json` is unavailable.
const DEFAULT_CONTEXT_LIMIT: u64 = 272_000;

pub struct CodexParseState {
    pub default_model: String,
    pub default_cwd: String,
    pub session_id: String,
    pub init_emitted: bool,
    pub streamed_text: String,
    pub last_tool_names: HashMap<String, String>,
    pub started_tools: HashSet<String>,
    pub tool_counter: u64,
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
) -> Vec<String> {
    let trimmed_sid = session_id.map(str::trim).filter(|s| !s.is_empty());
    let mode = approval_mode.unwrap_or("ask").trim();

    let mut args = if trimmed_sid.is_some() {
        vec![
            "exec".to_string(),
            "resume".to_string(),
            "--json".to_string(),
            "--skip-git-repo-check".to_string(),
        ]
    } else {
        vec![
            "exec".to_string(),
            "--json".to_string(),
            "--skip-git-repo-check".to_string(),
            "--color".to_string(),
            "never".to_string(),
        ]
    };

    if !model.trim().is_empty() {
        args.push("--model".to_string());
        args.push(model.trim().to_string());
    }
    if let Some(level) = effort.map(str::trim).filter(|s| !s.is_empty()) {
        args.push("--effort".to_string());
        args.push(level.to_string());
    }

    if trimmed_sid.is_some() {
        // `codex exec resume` does not accept `-s` or `--approve-for-me`.
        match mode {
            "bypass" => {
                args.push("--dangerously-bypass-approvals-and-sandbox".to_string());
            }
            _ => {
                args.push("--approvals-reviewer".to_string());
                args.push("auto-review".to_string());
            }
        }
    } else {
        match mode {
            "plan" => {
                args.push("-s".to_string());
                args.push("read-only".to_string());
            }
            "bypass" => {
                args.push("--dangerously-bypass-approvals-and-sandbox".to_string());
            }
            // In non-interactive `codex exec`, human approval requests are rejected
            // immediately, so route them through automatic review inside workspace-write.
            _ => {
                args.push("-s".to_string());
                args.push("workspace-write".to_string());
                args.push("--approvals-reviewer".to_string());
                args.push("auto-review".to_string());
            }
        }
    }

    if let Some(sid) = trimmed_sid {
        args.push(sid.to_string());
    }
    args.push("-".to_string());
    args
}

pub fn build_compact_args(model: &str, session_id: Option<&str>) -> Result<Vec<String>, String> {
    let sid = session_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "No active Codex session to compact yet.".to_string())?;
    Ok(build_run_args(model, Some(sid), Some("plan"), None))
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

    let init_req = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "clientInfo": { "name": "zenithgui", "version": "0.1.0" },
            "capabilities": {}
        }
    });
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
                // Codex `input_tokens` already includes `cached_input_tokens`.
                let context_used = match (input_tokens, output_tokens) {
                    (Some(i), Some(o)) => Some(i + o),
                    (Some(i), None) => Some(i),
                    _ => None,
                };
                if input_tokens.is_some() || output_tokens.is_some() {
                    events.push(NormalizedEvent::Usage {
                        stats: UsagePatch {
                            input_tokens: Some(state.total_input_tokens),
                            output_tokens: Some(state.total_output_tokens),
                            context_used,
                            context_limit: state.context_limit,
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
    fn builds_codex_exec_args_for_new_session() {
        let args = build_run_args("gpt-6.1-sol", None, Some("plan"), Some("high"));
        assert_eq!(
            args,
            vec![
                "exec",
                "--json",
                "--skip-git-repo-check",
                "--color",
                "never",
                "--model",
                "gpt-6.1-sol",
                "--effort",
                "high",
                "-s",
                "read-only",
                "-"
            ]
        );

        let ask_args = build_run_args("gpt-6-luna", None, Some("ask"), None);
        assert!(ask_args.windows(2).any(|w| w == ["-s", "workspace-write"]));
        assert!(ask_args
            .windows(2)
            .any(|w| w == ["--approvals-reviewer", "auto-review"]));

        let bypass_args = build_run_args("gpt-6-luna", None, Some("bypass"), None);
        assert!(bypass_args
            .iter()
            .any(|a| a == "--dangerously-bypass-approvals-and-sandbox"));
    }

    #[test]
    fn builds_codex_resume_args_without_exec_only_flags() {
        let args = build_run_args("gpt-6.1-sol", Some("tid-123"), Some("ask"), Some("medium"));
        assert_eq!(
            args,
            vec![
                "exec",
                "resume",
                "--json",
                "--skip-git-repo-check",
                "--model",
                "gpt-6.1-sol",
                "--effort",
                "medium",
                "--approvals-reviewer",
                "auto-review",
                "tid-123",
                "-"
            ]
        );
        assert!(!args.iter().any(|a| a == "-s" || a == "--color" || a == "--approve-for-me"));
    }

    #[test]
    fn compact_requires_existing_session_id() {
        assert!(build_compact_args("gpt-6.1-sol", None).is_err());
        let args = build_compact_args("gpt-6.1-sol", Some("tid-123")).unwrap();
        assert!(args.windows(2).any(|w| w == ["exec", "resume"]));
        assert!(args.iter().any(|a| a == "tid-123"));
        assert_eq!(args.last().map(String::as_str), Some("-"));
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
                    && stats.context_used == Some(11976)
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
