use super::{
    build_command, emit_event, kill_process_tree, resolve_cli, validate_cwd, NormalizedEvent,
    SubprocessManager, UsagePatch,
};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use tauri::AppHandle;

const RPC_ID_INIT: u64 = 1;
const RPC_ID_LOAD_SESSION: u64 = 2;
const RPC_ID_NEW_SESSION: u64 = 3;
const RPC_ID_SET_MODEL: u64 = 10;
const RPC_ID_SET_MODE: u64 = 11;
const RPC_ID_PROMPT: u64 = 20;

#[derive(Debug, Clone)]
pub struct AcpPermissionOption {
    pub option_id: String,
    pub kind: String,
    #[allow(dead_code)]
    pub name: String,
}

#[derive(Debug, Clone)]
pub struct AcpPendingPermission {
    pub rpc_id: Value,
    pub options: Vec<AcpPermissionOption>,
}

pub fn build_acp_args(approval_mode: Option<&str>) -> Vec<String> {
    let mut args = vec!["acp".to_string(), "--stdio".to_string()];
    if approval_mode.unwrap_or("ask").trim() == "bypass" {
        args.push("--dangerously-skip-permissions".to_string());
    }
    args
}

pub fn build_permission_response(
    pending: &AcpPendingPermission,
    decision: &str,
) -> String {
    permission_response_value(pending, decision).to_string()
}

fn permission_response_value(pending: &AcpPendingPermission, decision: &str) -> Value {
    let preferred_kinds: &[&str] = match decision {
        "deny" => &["reject_once", "reject_always"],
        "always_allow" => &["allow_always", "allow_once"],
        _ => &["allow_once", "allow_always"],
    };

    let selected = preferred_kinds.iter().find_map(|target| {
        pending
            .options
            .iter()
            .find(|opt| opt.kind.eq_ignore_ascii_case(target))
    });

    let selected = selected.or_else(|| {
        if decision == "deny" {
            pending
                .options
                .iter()
                .find(|opt| opt.kind.to_ascii_lowercase().contains("reject"))
        } else {
            pending
                .options
                .iter()
                .find(|opt| !opt.kind.to_ascii_lowercase().contains("reject"))
        }
    });

    let outcome = match selected {
        Some(opt) => json!({
            "outcome": "selected",
            "optionId": opt.option_id
        }),
        None => json!({
            "outcome": "cancelled"
        }),
    };

    json!({
        "jsonrpc": "2.0",
        "id": pending.rpc_id,
        "result": {
            "outcome": outcome
        }
    })
}

fn confirms_plan(response: &Value) -> bool {
    response.get("error").is_none()
        && response.get("result").is_some_and(Value::is_object)
        && response.pointer("/result/modeId").map_or(true, |id| id == "plan")
}

fn find_matching_mode_id(session_result: &Value, approval_mode: Option<&str>) -> Option<String> {
    let desired = approval_mode.unwrap_or("ask").trim();
    if desired == "bypass" {
        return None;
    }

    let targets: &[&str] = match desired {
        "plan" => &["plan"],
        "auto_edit" => &["accept-edits", "acceptedits", "accept_edits", "auto_edit", "edit"],
        "auto" => &["auto"],
        "ask" => &["ask", "default", "code", "manual"],
        _ => return None,
    };

    let modes = session_result
        .get("modes")
        .and_then(|m| m.get("availableModes"))
        .and_then(Value::as_array)?;

    for target in targets {
        for mode in modes {
            let id = mode.get("id").and_then(Value::as_str).unwrap_or("");
            if !id.is_empty() && id.eq_ignore_ascii_case(target) {
                return Some(id.to_string());
            }
        }
    }
    None
}

fn extract_tool_content_text(v: &Value) -> String {
    if let Some(s) = v.as_str() {
        return s.to_string();
    }
    if let Some(arr) = v.as_array() {
        let mut parts = Vec::new();
        for item in arr {
            if let Some(t) = item
                .get("content")
                .and_then(|c| c.get("text"))
                .and_then(Value::as_str)
            {
                parts.push(t.to_string());
            } else if let Some(t) = item.get("text").and_then(Value::as_str) {
                parts.push(t.to_string());
            } else if let Some(path) = item.get("path").and_then(Value::as_str) {
                parts.push(format!("File: {}", path));
            }
        }
        return parts.join("\n");
    }
    if v.is_null() {
        return String::new();
    }
    serde_json::to_string_pretty(v).unwrap_or_else(|_| v.to_string())
}

fn extract_usage_patch(val: &Value) -> Option<UsagePatch> {
    let u = val
        .get("_meta")
        .and_then(|m| m.get("antigravity"))
        .and_then(|a| a.get("turnUsage"))
        .or_else(|| val.get("usage"))
        .filter(|v| v.is_object())?;

    let input_tokens = u
        .get("inputTokens")
        .or_else(|| u.get("input_tokens"))
        .and_then(Value::as_u64);
    let output_tokens = u
        .get("outputTokens")
        .or_else(|| u.get("output_tokens"))
        .and_then(Value::as_u64);
    let context_used = u
        .get("used")
        .or_else(|| u.get("contextUsed"))
        .or_else(|| u.get("context_used"))
        .or_else(|| u.get("totalTokens"))
        .or_else(|| u.get("total_tokens"))
        .and_then(Value::as_u64);
    let context_limit = u
        .get("size")
        .or_else(|| u.get("contextLimit"))
        .or_else(|| u.get("context_limit"))
        .and_then(Value::as_u64);
    let cost_usd = u
        .get("cost")
        .and_then(|c| c.get("amount"))
        .or_else(|| u.get("costUsd"))
        .or_else(|| u.get("cost_usd"))
        .and_then(Value::as_f64);

    if input_tokens.is_none()
        && output_tokens.is_none()
        && context_used.is_none()
        && context_limit.is_none()
        && cost_usd.is_none()
    {
        return None;
    }

    Some(UsagePatch {
        input_tokens,
        output_tokens,
        context_used,
        context_limit,
        cost_usd,
    })
}

fn has_explicit_context_used(val: &Value) -> bool {
    let Some(u) = val
        .get("_meta")
        .and_then(|m| m.get("antigravity"))
        .and_then(|a| a.get("turnUsage"))
        .or_else(|| val.get("usage"))
        .filter(|v| v.is_object())
    else {
        return false;
    };
    u.get("used")
        .or_else(|| u.get("contextUsed"))
        .or_else(|| u.get("context_used"))
        .and_then(Value::as_u64)
        .is_some()
}

fn rpc_error_message(val: &Value, fallback: &str) -> String {
    val.get("error")
        .and_then(|e| e.get("message"))
        .and_then(Value::as_str)
        .unwrap_or(fallback)
        .to_string()
}

fn send_json_rpc(stdin: &Arc<Mutex<std::process::ChildStdin>>, payload: &Value) -> Result<(), String> {
    let line = serde_json::to_string(payload).map_err(|e| format!("JSON serialize error: {}", e))?;
    let mut guard = stdin.lock().unwrap_or_else(|e| e.into_inner());
    guard
        .write_all(line.as_bytes())
        .and_then(|_| guard.write_all(b"\n"))
        .and_then(|_| guard.flush())
        .map_err(|e| format!("Failed to write to agy acp stdin: {}", e))
}

#[derive(Default)]
pub struct AcpParseState {
    pub tool_names: HashMap<String, String>,
    pub started_tools: HashMap<String, bool>,
    pub perm_counter: u64,
    pub last_context_used: Option<u64>,
}

impl AcpParseState {
    pub fn next_perm_id(&mut self) -> String {
        self.perm_counter += 1;
        format!("agy-acp-perm-{}", self.perm_counter)
    }

    pub fn parse_session_update(&mut self, update: &Value) -> Vec<NormalizedEvent> {
        let kind = update
            .get("sessionUpdate")
            .or_else(|| update.get("type"))
            .and_then(Value::as_str)
            .unwrap_or("");

        match kind {
            "agent_message_chunk" => {
                let text = update
                    .get("content")
                    .and_then(|c| c.get("text"))
                    .or_else(|| update.get("text"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if text.is_empty() {
                    Vec::new()
                } else {
                    vec![NormalizedEvent::MessageDelta {
                        text: text.to_string(),
                    }]
                }
            }
            "agent_thought_chunk" => {
                let text = update
                    .get("content")
                    .and_then(|c| c.get("text"))
                    .or_else(|| update.get("text"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if text.is_empty() {
                    Vec::new()
                } else {
                    vec![NormalizedEvent::ThinkingDelta {
                        text: text.to_string(),
                    }]
                }
            }
            "tool_call" => {
                let id = update
                    .get("toolCallId")
                    .and_then(Value::as_str)
                    .unwrap_or("agy-tc")
                    .to_string();
                let name = update
                    .get("title")
                    .or_else(|| update.get("kind"))
                    .and_then(Value::as_str)
                    .unwrap_or("tool")
                    .to_string();
                let input = update
                    .get("rawInput")
                    .cloned()
                    .unwrap_or_else(|| json!({}));
                self.tool_names.insert(id.clone(), name.clone());
                self.started_tools.insert(id.clone(), true);
                vec![NormalizedEvent::ToolUse { id, name, input }]
            }
            "tool_call_update" => {
                let id = update
                    .get("toolCallId")
                    .and_then(Value::as_str)
                    .unwrap_or("agy-tc")
                    .to_string();
                let name = update
                    .get("title")
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .or_else(|| self.tool_names.get(&id).cloned())
                    .unwrap_or_else(|| {
                        update
                            .get("kind")
                            .and_then(Value::as_str)
                            .unwrap_or("tool")
                            .to_string()
                    });
                self.tool_names.insert(id.clone(), name.clone());

                let mut events = Vec::new();
                let status = update.get("status").and_then(Value::as_str).unwrap_or("");
                if !self.started_tools.contains_key(&id) {
                    let input = update
                        .get("rawInput")
                        .cloned()
                        .unwrap_or_else(|| json!({}));
                    self.started_tools.insert(id.clone(), true);
                    events.push(NormalizedEvent::ToolUse {
                        id: id.clone(),
                        name: name.clone(),
                        input,
                    });
                }

                if status == "completed" || status == "failed" {
                    let output = update
                        .get("content")
                        .map(extract_tool_content_text)
                        .filter(|s| !s.is_empty())
                        .or_else(|| {
                            update
                                .get("rawOutput")
                                .map(extract_tool_content_text)
                                .filter(|s| !s.is_empty())
                        })
                        .unwrap_or_default();
                    self.tool_names.remove(&id);
                    self.started_tools.remove(&id);
                    events.push(NormalizedEvent::ToolResult {
                        id,
                        name,
                        output,
                        is_error: if status == "failed" { Some(true) } else { None },
                    });
                }
                events
            }
            "usage_update" => extract_usage_patch(update)
                .map(|stats| {
                    if let Some(ctx) = stats.context_used {
                        self.last_context_used = Some(ctx);
                    }
                    vec![NormalizedEvent::Usage { stats }]
                })
                .unwrap_or_default(),
            _ => Vec::new(),
        }
    }

    pub fn parse_permission_request(
        &mut self,
        rpc_id: Value,
        params: &Value,
    ) -> (String, AcpPendingPermission, NormalizedEvent) {
        let request_id = self.next_perm_id();
        let tool_call = params.get("toolCall").filter(|v| v.is_object());
        let tool_call_id = tool_call
            .and_then(|tc| tc.get("toolCallId"))
            .or_else(|| params.get("toolCallId"))
            .and_then(Value::as_str);

        let tool_name = tool_call
            .and_then(|tc| tc.get("title").or_else(|| tc.get("kind")))
            .or_else(|| params.get("title"))
            .or_else(|| params.get("kind"))
            .and_then(Value::as_str)
            .map(str::to_string)
            .or_else(|| {
                tool_call_id.and_then(|id| self.tool_names.get(id).cloned())
            })
            .unwrap_or_else(|| "tool".to_string());

        let input = tool_call
            .and_then(|tc| tc.get("rawInput"))
            .or_else(|| params.get("rawInput"))
            .cloned()
            .unwrap_or_else(|| json!({}));

        let reason = tool_call
            .and_then(|tc| tc.get("title"))
            .or_else(|| params.get("title"))
            .and_then(Value::as_str)
            .filter(|s| *s != tool_name)
            .map(str::to_string);

        let options = params
            .get("options")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|opt| {
                        let option_id = opt.get("optionId")?.as_str()?.to_string();
                        let kind = opt
                            .get("kind")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string();
                        let name = opt
                            .get("name")
                            .and_then(Value::as_str)
                            .unwrap_or(&option_id)
                            .to_string();
                        Some(AcpPermissionOption {
                            option_id,
                            kind,
                            name,
                        })
                    })
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();

        let pending = AcpPendingPermission { rpc_id, options };
        let event = NormalizedEvent::PermissionRequest {
            request_id: request_id.clone(),
            tool_name,
            input,
            reason,
        };
        (request_id, pending, event)
    }
}

pub fn spawn_acp_run(
    app: AppHandle,
    tab_id: String,
    run_id: String,
    model: String,
    project_path: String,
    prompt: String,
    session_id: Option<String>,
    approval_mode: Option<String>,
) -> Result<(), String> {
    let cwd = validate_cwd(&project_path)?;
    let exe = resolve_cli("agy")
        .ok_or_else(|| "CLI 'agy' not found on PATH or standard install locations.".to_string())?;

    let manager: tauri::State<'_, SubprocessManager> = tauri::Manager::state(&app);
    manager.cancel(&tab_id);

    let args = build_acp_args(approval_mode.as_deref());
    let mut cmd = build_command(&exe, &args, &cwd);
    cmd.stdin(Stdio::piped());

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to spawn '{} acp --stdio': {}", exe.display(), e))?;

    let stdin_arc = Arc::new(Mutex::new(
        child
            .stdin
            .take()
            .ok_or_else(|| "Failed to capture stdin for agy acp.".to_string())?,
    ));
    let acp_permissions = Arc::new(Mutex::new(HashMap::new()));

    let pid = child.id();
    let cancelled = Arc::new(AtomicBool::new(false));
    manager.register_acp(
        &tab_id,
        run_id.clone(),
        pid,
        Arc::clone(&cancelled),
        Some(Arc::clone(&stdin_arc)),
        Arc::clone(&acp_permissions),
    );

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    let app_clone = app.clone();
    let tab_clone = tab_id.clone();
    let run_clone = run_id.clone();
    let cwd_str = cwd.to_string_lossy().to_string();
    let cancelled_clone = Arc::clone(&cancelled);
    let resume_sid = session_id.filter(|s| !s.trim().is_empty());
    let read_only = approval_mode.as_deref().map(str::trim) == Some("plan");

    thread::spawn(move || {
        // Drain stderr so agy acp never deadlocks on a full pipe.
        let stderr_handle = stderr.map(|err_pipe| {
            thread::spawn(move || super::drain_stderr_capped(err_pipe))
        });

        let init_req = json!({
            "jsonrpc": "2.0",
            "id": RPC_ID_INIT,
            "method": "initialize",
            "params": {
                "protocolVersion": 1,
                "clientCapabilities": {
                    "fs": {
                        "readTextFile": false,
                        "writeTextFile": false
                    }
                },
                "clientInfo": {
                    "name": "zenithgui",
                    "version": "0.1.0"
                }
            }
        });

        let mut emitted_error = false;
        let mut received_prompt_response = false;
        if let Err(e) = send_json_rpc(&stdin_arc, &init_req) {
            emitted_error = true;
            emit_event(
                &app_clone,
                &tab_clone,
                &run_clone,
                NormalizedEvent::Error { message: e },
            );
        } else if let Some(out_pipe) = stdout {
            let mut parse_state = AcpParseState::default();
            let mut active_session_id = resume_sid.clone();
            let mut loading_history = false;
            let mut prompt_sent = false;
            let mut pending_mode_id: Option<String> = None;
            let mut plan_requested = false;

            let send_prompt = |sid: &str,
                               prompt_sent: &mut bool,
                               stdin_arc: &Arc<Mutex<std::process::ChildStdin>>,
                               plan_confirmed: bool|
             -> Result<(), String> {
                if *prompt_sent {
                    return Ok(());
                }
                if read_only && !plan_confirmed {
                    return Err("Antigravity did not confirm read-only plan mode.".into());
                }
                *prompt_sent = true;
                send_json_rpc(
                    stdin_arc,
                    &json!({
                        "jsonrpc": "2.0",
                        "id": RPC_ID_PROMPT,
                        "method": "session/prompt",
                        "params": {
                            "sessionId": sid,
                            "prompt": [
                                {
                                    "type": "text",
                                    "text": prompt
                                }
                            ]
                        }
                    }),
                )
            };

            let reader = BufReader::new(out_pipe);
            for line_res in reader.lines() {
                if cancelled_clone.load(Ordering::SeqCst) {
                    break;
                }
                let line = match line_res {
                    Ok(l) => l,
                    Err(_) => break,
                };
                let trimmed = line.trim();
                if trimmed.is_empty() || !trimmed.starts_with('{') {
                    continue;
                }
                let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
                    continue;
                };

                // 1. Server -> client notification (no id) or request (has method + id)
                if let Some(method) = val.get("method").and_then(Value::as_str) {
                    match method {
                        "session/update" => {
                            // Ignore replayed history chunks during session/load.
                            if loading_history {
                                continue;
                            }
                            if let Some(update) =
                                val.get("params").and_then(|p| p.get("update"))
                            {
                                for ev in parse_state.parse_session_update(update) {
                                    emit_event(&app_clone, &tab_clone, &run_clone, ev);
                                }
                            }
                        }
                        "session/request_permission" => {
                            if let (Some(rpc_id), Some(params)) =
                                (val.get("id").cloned(), val.get("params"))
                            {
                                let (request_id, pending, ev) =
                                    parse_state.parse_permission_request(rpc_id, params);
                                if read_only {
                                    let reply = permission_response_value(&pending, "deny");
                                    let _ = send_json_rpc(&stdin_arc, &reply);
                                    continue;
                                }
                                {
                                    let mut guard = acp_permissions
                                        .lock()
                                        .unwrap_or_else(|e| e.into_inner());
                                    guard.insert(request_id, pending);
                                }
                                emit_event(&app_clone, &tab_clone, &run_clone, ev);
                            }
                        }
                        _ => {
                            // Reply method-not-found to unknown server requests so agy never hangs.
                            if let Some(rpc_id) = val.get("id") {
                                let _ = send_json_rpc(
                                    &stdin_arc,
                                    &json!({
                                        "jsonrpc": "2.0",
                                        "id": rpc_id,
                                        "error": {
                                            "code": -32601,
                                            "message": format!("Method not implemented by client: {}", method)
                                        }
                                    }),
                                );
                            }
                        }
                    }
                    continue;
                }

                // 2. JSON-RPC response matched by id
                let Some(id_num) = val.get("id").and_then(Value::as_u64) else {
                    continue;
                };

                match id_num {
                    RPC_ID_INIT => {
                        if val.get("error").is_some() {
                            emitted_error = true;
                            emit_event(
                                &app_clone,
                                &tab_clone,
                                &run_clone,
                                NormalizedEvent::Error {
                                    message: rpc_error_message(
                                        &val,
                                        "agy acp initialize failed",
                                    ),
                                },
                            );
                            break;
                        }
                        let req = if let Some(ref sid) = resume_sid {
                            loading_history = true;
                            json!({
                                "jsonrpc": "2.0",
                                "id": RPC_ID_LOAD_SESSION,
                                "method": "session/load",
                                "params": {
                                    "sessionId": sid,
                                    "cwd": cwd_str,
                                    "mcpServers": []
                                }
                            })
                        } else {
                            json!({
                                "jsonrpc": "2.0",
                                "id": RPC_ID_NEW_SESSION,
                                "method": "session/new",
                                "params": {
                                    "cwd": cwd_str,
                                    "mcpServers": []
                                }
                            })
                        };
                        if let Err(e) = send_json_rpc(&stdin_arc, &req) {
                            emitted_error = true;
                            emit_event(
                                &app_clone,
                                &tab_clone,
                                &run_clone,
                                NormalizedEvent::Error { message: e },
                            );
                            break;
                        }
                    }
                    RPC_ID_LOAD_SESSION => {
                        loading_history = false;
                        if val.get("error").is_some() {
                            // Resume failed (e.g., stale session ID); start a new session instead.
                            active_session_id = None;
                            let new_req = json!({
                                "jsonrpc": "2.0",
                                "id": RPC_ID_NEW_SESSION,
                                "method": "session/new",
                                "params": {
                                    "cwd": cwd_str,
                                    "mcpServers": []
                                }
                            });
                            if let Err(e) = send_json_rpc(&stdin_arc, &new_req) {
                                emitted_error = true;
                                emit_event(
                                    &app_clone,
                                    &tab_clone,
                                    &run_clone,
                                    NormalizedEvent::Error { message: e },
                                );
                                break;
                            }
                            continue;
                        }
                        let sid = active_session_id.clone().unwrap_or_default();
                        if let Some(res) = val.get("result") {
                            pending_mode_id =
                                find_matching_mode_id(res, approval_mode.as_deref());
                        }
                        emit_event(
                            &app_clone,
                            &tab_clone,
                            &run_clone,
                            NormalizedEvent::Init {
                                session_id: sid.clone(),
                                harness: "agy".to_string(),
                                model: model.clone(),
                                cwd: cwd_str.clone(),
                            },
                        );
                        if !model.trim().is_empty() {
                            let _ = send_json_rpc(
                                &stdin_arc,
                                &json!({
                                    "jsonrpc": "2.0",
                                    "id": RPC_ID_SET_MODEL,
                                    "method": "session/set_model",
                                    "params": {
                                        "sessionId": sid,
                                        "modelId": model.trim()
                                    }
                                }),
                            );
                        } else if let Some(mode_id) = pending_mode_id.take() {
                            plan_requested = read_only;
                            let _ = send_json_rpc(
                                &stdin_arc,
                                &json!({
                                    "jsonrpc": "2.0",
                                    "id": RPC_ID_SET_MODE,
                                    "method": "session/set_mode",
                                    "params": {
                                        "sessionId": sid,
                                        "modeId": mode_id
                                    }
                                }),
                            );
                        } else if let Err(e) = send_prompt(&sid, &mut prompt_sent, &stdin_arc, false) {
                            emitted_error = true;
                            emit_event(
                                &app_clone,
                                &tab_clone,
                                &run_clone,
                                NormalizedEvent::Error { message: e },
                            );
                            break;
                        }
                    }
                    RPC_ID_NEW_SESSION => {
                        if val.get("error").is_some() {
                            emitted_error = true;
                            emit_event(
                                &app_clone,
                                &tab_clone,
                                &run_clone,
                                NormalizedEvent::Error {
                                    message: rpc_error_message(
                                        &val,
                                        "Failed to create agy acp session",
                                    ),
                                },
                            );
                            break;
                        }
                        let res = val.get("result").unwrap_or(&Value::Null);
                        let sid = res
                            .get("sessionId")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string();
                        if sid.is_empty() {
                            emitted_error = true;
                            emit_event(
                                &app_clone,
                                &tab_clone,
                                &run_clone,
                                NormalizedEvent::Error {
                                    message: "agy acp returned an empty sessionId.".to_string(),
                                },
                            );
                            break;
                        }
                        active_session_id = Some(sid.clone());
                        pending_mode_id = find_matching_mode_id(res, approval_mode.as_deref());
                        emit_event(
                            &app_clone,
                            &tab_clone,
                            &run_clone,
                            NormalizedEvent::Init {
                                session_id: sid.clone(),
                                harness: "agy".to_string(),
                                model: model.clone(),
                                cwd: cwd_str.clone(),
                            },
                        );
                        if !model.trim().is_empty() {
                            let _ = send_json_rpc(
                                &stdin_arc,
                                &json!({
                                    "jsonrpc": "2.0",
                                    "id": RPC_ID_SET_MODEL,
                                    "method": "session/set_model",
                                    "params": {
                                        "sessionId": sid,
                                        "modelId": model.trim()
                                    }
                                }),
                            );
                        } else if let Some(mode_id) = pending_mode_id.take() {
                            plan_requested = read_only;
                            let _ = send_json_rpc(
                                &stdin_arc,
                                &json!({
                                    "jsonrpc": "2.0",
                                    "id": RPC_ID_SET_MODE,
                                    "method": "session/set_mode",
                                    "params": {
                                        "sessionId": sid,
                                        "modeId": mode_id
                                    }
                                }),
                            );
                        } else if let Err(e) = send_prompt(&sid, &mut prompt_sent, &stdin_arc, false) {
                            emitted_error = true;
                            emit_event(
                                &app_clone,
                                &tab_clone,
                                &run_clone,
                                NormalizedEvent::Error { message: e },
                            );
                            break;
                        }
                    }
                    RPC_ID_SET_MODEL => {
                        if let Some(ref sid) = active_session_id {
                            if let Some(mode_id) = pending_mode_id.take() {
                                plan_requested = read_only;
                                let _ = send_json_rpc(
                                    &stdin_arc,
                                    &json!({
                                        "jsonrpc": "2.0",
                                        "id": RPC_ID_SET_MODE,
                                        "method": "session/set_mode",
                                        "params": {
                                            "sessionId": sid,
                                            "modeId": mode_id
                                        }
                                    }),
                                );
                            } else if let Err(e) = send_prompt(sid, &mut prompt_sent, &stdin_arc, false) {
                                emitted_error = true;
                                emit_event(
                                    &app_clone,
                                    &tab_clone,
                                    &run_clone,
                                    NormalizedEvent::Error { message: e },
                                );
                                break;
                            }
                        }
                    }
                    RPC_ID_SET_MODE => {
                        let plan_confirmed = plan_requested && confirms_plan(&val);
                        if let Some(ref sid) = active_session_id {
                            if let Err(e) = send_prompt(sid, &mut prompt_sent, &stdin_arc, plan_confirmed) {
                                emitted_error = true;
                                emit_event(
                                    &app_clone,
                                    &tab_clone,
                                    &run_clone,
                                    NormalizedEvent::Error { message: e },
                                );
                                break;
                            }
                        }
                    }
                    RPC_ID_PROMPT => {
                        received_prompt_response = true;
                        if val.get("error").is_some() {
                            emitted_error = true;
                            emit_event(
                                &app_clone,
                                &tab_clone,
                                &run_clone,
                                NormalizedEvent::Error {
                                    message: rpc_error_message(&val, "agy acp prompt failed"),
                                },
                            );
                        } else if let Some(res) = val.get("result") {
                            if let Some(mut stats) = extract_usage_patch(res) {
                                // Preserve the live context window from usage_update if result
                                // only provides cumulative totalTokens.
                                if !has_explicit_context_used(res)
                                    && parse_state.last_context_used.is_some()
                                {
                                    stats.context_used = parse_state.last_context_used;
                                }
                                emit_event(
                                    &app_clone,
                                    &tab_clone,
                                    &run_clone,
                                    NormalizedEvent::Usage { stats },
                                );
                            }
                        }
                        break;
                    }
                    _ => {}
                }
            }
        }

        // Close stdin & stop the per-turn ACP server cleanly.
        let manager: tauri::State<'_, SubprocessManager> = tauri::Manager::state(&app_clone);
        manager.close_stdin(&tab_clone, &run_clone);
        if !cancelled_clone.load(Ordering::SeqCst) {
            kill_process_tree(pid);
        }
        let status = child.wait();
        let stderr_text = stderr_handle
            .and_then(|h| h.join().ok())
            .unwrap_or_default();

        let was_cancelled = cancelled_clone.load(Ordering::SeqCst);
        manager.unregister_if_match(&tab_clone, &run_clone);

        if !was_cancelled {
            if !emitted_error && !received_prompt_response {
                let detail = stderr_text.trim();
                let msg = if let Ok(exit) = status {
                    if !detail.is_empty() {
                        format!("agy acp exited ({}):\n{}", exit, detail)
                    } else {
                        format!("agy acp exited before completing the prompt ({})", exit)
                    }
                } else if !detail.is_empty() {
                    format!("agy acp stopped unexpectedly:\n{}", detail)
                } else {
                    "agy acp stopped before completing the prompt.".to_string()
                };
                emit_event(
                    &app_clone,
                    &tab_clone,
                    &run_clone,
                    NormalizedEvent::Error { message: msg },
                );
            }
            emit_event(&app_clone, &tab_clone, &run_clone, NormalizedEvent::Done);
        }
    });

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_acp_args_with_optional_bypass() {
        assert_eq!(build_acp_args(Some("ask")), vec!["acp", "--stdio"]);
        assert_eq!(
            build_acp_args(Some("bypass")),
            vec!["acp", "--stdio", "--dangerously-skip-permissions"]
        );
    }

    #[test]
    fn builds_acp_permission_responses() {
        let pending = AcpPendingPermission {
            rpc_id: json!(42),
            options: vec![
                AcpPermissionOption {
                    option_id: "proceed_once".into(),
                    kind: "allow_once".into(),
                    name: "Allow".into(),
                },
                AcpPermissionOption {
                    option_id: "proceed_always".into(),
                    kind: "allow_always".into(),
                    name: "Always Allow".into(),
                },
                AcpPermissionOption {
                    option_id: "cancel".into(),
                    kind: "reject_once".into(),
                    name: "Reject".into(),
                },
            ],
        };

        let allow: Value =
            serde_json::from_str(&build_permission_response(&pending, "allow")).unwrap();
        assert_eq!(allow["id"], 42);
        assert_eq!(allow["result"]["outcome"]["outcome"], "selected");
        assert_eq!(allow["result"]["outcome"]["optionId"], "proceed_once");

        let always: Value =
            serde_json::from_str(&build_permission_response(&pending, "always_allow")).unwrap();
        assert_eq!(always["result"]["outcome"]["optionId"], "proceed_always");

        let deny: Value =
            serde_json::from_str(&build_permission_response(&pending, "deny")).unwrap();
        assert_eq!(deny["result"]["outcome"]["optionId"], "cancel");
    }

    #[test]
    fn parses_session_updates_and_permission_request() {
        let mut st = AcpParseState::default();

        let msg_ev = st.parse_session_update(&json!({
            "sessionUpdate": "agent_message_chunk",
            "content": { "type": "text", "text": "Hello " }
        }));
        assert!(matches!(msg_ev.first(), Some(NormalizedEvent::MessageDelta { text }) if text == "Hello "));

        let thought_ev = st.parse_session_update(&json!({
            "sessionUpdate": "agent_thought_chunk",
            "content": { "type": "text", "text": "Thinking..." }
        }));
        assert!(matches!(thought_ev.first(), Some(NormalizedEvent::ThinkingDelta { text }) if text == "Thinking..."));

        let tc_ev = st.parse_session_update(&json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "tc-1",
            "title": "Run shell command",
            "kind": "execute",
            "rawInput": { "command": "git status" }
        }));
        assert!(matches!(tc_ev.first(), Some(NormalizedEvent::ToolUse { id, name, .. }) if id == "tc-1" && name == "Run shell command"));

        let (req_id, pending, perm_ev) = st.parse_permission_request(
            json!(9),
            &json!({
                "sessionId": "s1",
                "toolCall": {
                    "toolCallId": "tc-1",
                    "title": "Run git status",
                    "rawInput": { "command": "git status" }
                },
                "options": [
                    { "optionId": "allow_1", "kind": "allow_once", "name": "Allow" },
                    { "optionId": "deny_1", "kind": "reject_once", "name": "Deny" }
                ]
            }),
        );
        assert!(req_id.starts_with("agy-acp-perm-"));
        assert_eq!(pending.options.len(), 2);
        assert!(matches!(perm_ev, NormalizedEvent::PermissionRequest { tool_name, .. } if tool_name == "Run git status"));

        let tr_ev = st.parse_session_update(&json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "tc-1",
            "status": "completed",
            "content": [{ "type": "content", "content": { "type": "text", "text": "clean" } }]
        }));
        assert!(matches!(tr_ev.first(), Some(NormalizedEvent::ToolResult { id, output, is_error, .. }) if id == "tc-1" && output == "clean" && is_error.is_none()));
    }

    #[test]
    fn rejects_failed_or_conflicting_plan_responses() {
        assert!(confirms_plan(&json!({"result": {}})));
        assert!(!confirms_plan(&json!({"error": {"message": "Unsupported mode"}})));
        assert!(!confirms_plan(&json!({"result": {"modeId": "default"}})));
        assert!(!confirms_plan(&json!({"id": RPC_ID_SET_MODE})));
    }

    #[test]
    fn matches_available_modes_safely() {
        let session = json!({
            "sessionId": "s1",
            "modes": {
                "availableModes": [
                    { "id": "default", "name": "Default" },
                    { "id": "plan", "name": "Plan" },
                    { "id": "accept-edits", "name": "Accept Edits" }
                ]
            }
        });
        assert_eq!(find_matching_mode_id(&session, Some("plan")).as_deref(), Some("plan"));
        assert_eq!(
            find_matching_mode_id(&session, Some("auto_edit")).as_deref(),
            Some("accept-edits")
        );
        assert_eq!(
            find_matching_mode_id(&session, Some("ask")).as_deref(),
            Some("default")
        );
        assert_eq!(find_matching_mode_id(&session, Some("bypass")), None);
    }

    #[test]
    fn tracks_latest_context_used_across_compaction() {
        let mut state = AcpParseState::default();
        let e1 = state.parse_session_update(&json!({
            "sessionUpdate": "usage_update",
            "usage": { "used": 240_000, "size": 500_000 }
        }));
        assert!(matches!(
            e1.first(),
            Some(NormalizedEvent::Usage { stats }) if stats.context_used == Some(240_000)
        ));
        assert_eq!(state.last_context_used, Some(240_000));

        // After auto-compaction, usage_update drops to the smaller context size.
        let e2 = state.parse_session_update(&json!({
            "sessionUpdate": "usage_update",
            "usage": { "used": 38_000, "size": 500_000 }
        }));
        assert!(matches!(
            e2.first(),
            Some(NormalizedEvent::Usage { stats }) if stats.context_used == Some(38_000)
        ));
        assert_eq!(state.last_context_used, Some(38_000));

        let res_cumulative = json!({ "usage": { "totalTokens": 1_200_000 } });
        assert!(!has_explicit_context_used(&res_cumulative));

        let res_explicit = json!({ "usage": { "used": 41_000 } });
        assert!(has_explicit_context_used(&res_explicit));
    }
}
