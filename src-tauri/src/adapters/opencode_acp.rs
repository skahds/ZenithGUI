use super::{
    build_command, emit_event, kill_process_tree, resolve_cli, validate_cwd, NormalizedEvent,
    UsagePatch,
};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{ChildStdin, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Instant;
use tauri::AppHandle;

const MAX_WARM_SESSIONS: usize = 4;

#[derive(Debug, Clone)]
pub struct OpencodePermissionOption {
    pub option_id: String,
    pub kind: String,
}

#[derive(Debug, Clone)]
pub struct OpencodePendingPermission {
    pub rpc_id: Value,
    pub options: Vec<OpencodePermissionOption>,
}

#[derive(Debug, Clone)]
enum PendingRpcKind {
    Init,
    ResumeSession,
    NewSession,
    SetConfig {
        config_id: String,
        value: String,
    },
    Prompt,
}

struct ActiveTurn {
    app: AppHandle,
    tab_id: String,
    run_id: String,
    prompt: String,
    requested_model: String,
    requested_effort: Option<String>,
    approval_mode: String,
    resume_sid: Option<String>,
    cancelled: Arc<AtomicBool>,
    emitted_init: bool,
    emitted_error: bool,
    loading_history: bool,
    tool_names: HashMap<String, String>,
    started_tools: HashMap<String, bool>,
    perm_counter: u64,
    pending_permissions: HashMap<String, OpencodePendingPermission>,
    config_queue: Vec<(String, String)>,
    last_context_used: Option<u64>,
    last_context_limit: Option<u64>,
    last_cost_usd: Option<f64>,
}

impl ActiveTurn {
    fn next_perm_id(&mut self) -> String {
        self.perm_counter += 1;
        format!("opencode-acp-perm-{}", self.perm_counter)
    }
}

struct OpencodeSessionShared {
    alive: bool,
    initialized: bool,
    session_id: Option<String>,
    model_options: Vec<(String, String)>, // (option_value, bare_model_id)
    effort_id: String,
    effort_options: Vec<String>,
    mode_options: Vec<String>,
    current_model_value: Option<String>,
    current_effort_value: Option<String>,
    current_mode_value: Option<String>,
    next_rpc_id: u64,
    pending_rpc: HashMap<u64, PendingRpcKind>,
    active_turn: Option<ActiveTurn>,
    last_used_at: Instant,
}

impl OpencodeSessionShared {
    fn new() -> Self {
        Self {
            alive: true,
            initialized: false,
            session_id: None,
            model_options: Vec::new(),
            effort_id: "effort".into(),
            effort_options: Vec::new(),
            mode_options: Vec::new(),
            current_model_value: None,
            current_effort_value: None,
            current_mode_value: None,
            next_rpc_id: 1,
            pending_rpc: HashMap::new(),
            active_turn: None,
            last_used_at: Instant::now(),
        }
    }

    fn alloc_rpc_id(&mut self) -> u64 {
        let id = self.next_rpc_id;
        self.next_rpc_id += 1;
        id
    }
}

pub struct OpencodeAcpSession {
    pid: u32,
    cwd: String,
    read_only: bool,
    stdin: Arc<Mutex<ChildStdin>>,
    shared: Arc<Mutex<OpencodeSessionShared>>,
}

impl OpencodeAcpSession {
    fn send_json(&self, payload: &Value) -> Result<(), String> {
        send_json_rpc(&self.stdin, payload)
    }

    fn is_alive(&self) -> bool {
        self.shared
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .alive
    }

    fn kill(&self) {
        {
            let mut st = self.shared.lock().unwrap_or_else(|e| e.into_inner());
            st.alive = false;
            if let Some(turn) = st.active_turn.take() {
                turn.cancelled.store(true, Ordering::SeqCst);
            }
        }
        kill_process_tree(self.pid);
    }
}

#[derive(Default)]
pub struct OpencodeAcpManager {
    sessions: Mutex<HashMap<String, Arc<OpencodeAcpSession>>>,
}

impl OpencodeAcpManager {
    pub fn close_tab(&self, tab_id: &str) {
        let removed = {
            let mut guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            guard.remove(tab_id)
        };
        if let Some(sess) = removed {
            sess.kill();
        }
    }

    fn prune_and_evict_sessions(&self, exclude_tab_id: &str) {
        let mut to_kill: Vec<Arc<OpencodeAcpSession>> = Vec::new();
        {
            let mut guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            let dead_keys: Vec<String> = guard
                .iter()
                .filter(|(_, s)| !s.is_alive())
                .map(|(k, _)| k.clone())
                .collect();
            for k in dead_keys {
                if let Some(s) = guard.remove(&k) {
                    to_kill.push(s);
                }
            }
            while guard.len() >= MAX_WARM_SESSIONS {
                let oldest_idle = guard
                    .iter()
                    .filter(|(k, _)| k.as_str() != exclude_tab_id)
                    .filter_map(|(k, s)| {
                        let st = s.shared.lock().unwrap_or_else(|e| e.into_inner());
                        if st.active_turn.is_none() {
                            Some((k.clone(), st.last_used_at))
                        } else {
                            None
                        }
                    })
                    .min_by_key(|(_, ts)| *ts)
                    .map(|(k, _)| k);
                if let Some(evict_key) = oldest_idle {
                    if let Some(s) = guard.remove(&evict_key) {
                        to_kill.push(s);
                    }
                } else {
                    break;
                }
            }
        }
        for sess in to_kill {
            sess.kill();
        }
    }

    pub fn cancel_tab(&self, tab_id: &str) -> bool {
        let session = {
            let guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            guard.get(tab_id).cloned()
        };
        let Some(sess) = session else {
            return false;
        };

        let (sid_opt, turn_meta) = {
            let mut st = sess.shared.lock().unwrap_or_else(|e| e.into_inner());
            st.last_used_at = Instant::now();
            if let Some(turn) = st.active_turn.take() {
                turn.cancelled.store(true, Ordering::SeqCst);
                let sid = st.session_id.clone();
                let meta = Some((turn.app.clone(), turn.tab_id.clone(), turn.run_id.clone()));
                (sid, meta)
            } else {
                (None, None)
            }
        };

        if let Some((app, t_id, r_id)) = turn_meta {
            if let Some(sid) = sid_opt {
                // Keep the warm OpenCode ACP process alive by sending session/cancel.
                let _ = sess.send_json(&json!({
                    "jsonrpc": "2.0",
                    "method": "session/cancel",
                    "params": { "sessionId": sid }
                }));
            }
            emit_event(&app, &t_id, &r_id, NormalizedEvent::Done);
            true
        } else {
            false
        }
    }

    pub fn respond_permission(
        &self,
        tab_id: &str,
        request_id: &str,
        decision: &str,
    ) -> Result<(), String> {
        let session = {
            let guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            guard.get(tab_id).cloned()
        }
        .ok_or_else(|| format!("No active opencode ACP session for tab '{}'.", tab_id))?;

        let pending = {
            let mut st = sess_lock(&session);
            let turn = st
                .active_turn
                .as_mut()
                .ok_or_else(|| format!("No active opencode turn for tab '{}'.", tab_id))?;
            turn.pending_permissions.remove(request_id)
        }
        .ok_or_else(|| {
            format!(
                "No pending opencode permission request '{}' for tab '{}'.",
                request_id, tab_id
            )
        })?;

        let payload = build_permission_response_value(&pending, decision);
        session.send_json(&payload)
    }

    pub fn shutdown_all(&self) {
        let all: Vec<Arc<OpencodeAcpSession>> = {
            let mut guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            guard.drain().map(|(_, s)| s).collect()
        };
        for sess in all {
            sess.kill();
        }
    }

    pub fn start_run(
        &self,
        app: AppHandle,
        tab_id: String,
        run_id: String,
        model: String,
        project_path: String,
        prompt: String,
        session_id: Option<String>,
        approval_mode: Option<String>,
        effort: Option<String>,
    ) -> Result<(), String> {
        let cwd = validate_cwd(&project_path)?;
        let cwd_str = cwd.to_string_lossy().to_string();
        let resume_sid = session_id
            .map(|s| s.trim().to_string())
            .filter(|s| is_opencode_session_id(s));
        let approval_mode_str = approval_mode
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "ask".to_string());
        let effort_clean = effort
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty());

        let existing = {
            let guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            guard.get(&tab_id).cloned()
        };

        if let Some(sess) = existing {
            if sess.is_alive()
                && sess.cwd == cwd_str
                && sess.read_only == (approval_mode_str == "plan")
            {
                let (cancel_prev_sid, action) = {
                    let mut st = sess_lock(&sess);
                    st.last_used_at = Instant::now();
                    let prev_sid = if st.active_turn.is_some() {
                        if let Some(prev) = st.active_turn.take() {
                            prev.cancelled.store(true, Ordering::SeqCst);
                        }
                        st.session_id.clone()
                    } else {
                        None
                    };

                    let mut turn = ActiveTurn {
                        app: app.clone(),
                        tab_id: tab_id.clone(),
                        run_id: run_id.clone(),
                        prompt,
                        requested_model: model,
                        requested_effort: effort_clean,
                        approval_mode: approval_mode_str,
                        resume_sid: resume_sid.clone(),
                        cancelled: Arc::new(AtomicBool::new(false)),
                        emitted_init: false,
                        emitted_error: false,
                        loading_history: false,
                        tool_names: HashMap::new(),
                        started_tools: HashMap::new(),
                        perm_counter: 0,
                        pending_permissions: HashMap::new(),
                        config_queue: Vec::new(),
                        last_context_used: None,
                        last_context_limit: None,
                        last_cost_usd: None,
                    };

                    let action = if !st.initialized {
                        st.active_turn = Some(turn);
                        None
                    } else if let Some(ref current_sid) = st.session_id {
                        let matches_resume = match resume_sid.as_deref() {
                            Some(rs) => rs == current_sid.as_str(),
                            None => true,
                        };
                        if matches_resume {
                            let sid = current_sid.clone();
                            turn.config_queue = compute_config_updates(
                                &st,
                                &turn.requested_model,
                                turn.requested_effort.as_deref(),
                                &turn.approval_mode,
                            );
                            st.active_turn = Some(turn);
                            next_action_after_session(&mut st, &sid, &cwd_str)
                        } else {
                            let rs = resume_sid.clone().unwrap();
                            turn.loading_history = true;
                            let id = st.alloc_rpc_id();
                            st.pending_rpc.insert(id, PendingRpcKind::ResumeSession);
                            st.active_turn = Some(turn);
                            Some(json!({
                                "jsonrpc": "2.0",
                                "id": id,
                                "method": "session/resume",
                                "params": {
                                    "sessionId": rs,
                                    "cwd": cwd_str,
                                    "mcpServers": []
                                }
                            }))
                        }
                    } else {
                        let req = if let Some(ref rs) = resume_sid {
                            turn.loading_history = true;
                            let id = st.alloc_rpc_id();
                            st.pending_rpc.insert(id, PendingRpcKind::ResumeSession);
                            json!({
                                "jsonrpc": "2.0",
                                "id": id,
                                "method": "session/resume",
                                "params": {
                                    "sessionId": rs,
                                    "cwd": cwd_str,
                                    "mcpServers": []
                                }
                            })
                        } else {
                            let id = st.alloc_rpc_id();
                            st.pending_rpc.insert(id, PendingRpcKind::NewSession);
                            json!({
                                "jsonrpc": "2.0",
                                "id": id,
                                "method": "session/new",
                                "params": {
                                    "cwd": cwd_str,
                                    "mcpServers": []
                                }
                            })
                        };
                        st.active_turn = Some(turn);
                        Some(req)
                    };

                    (prev_sid, action)
                };

                if let Some(prev_sid) = cancel_prev_sid {
                    let _ = sess.send_json(&json!({
                        "jsonrpc": "2.0",
                        "method": "session/cancel",
                        "params": { "sessionId": prev_sid }
                    }));
                }

                if let Some(payload) = action {
                    if let Err(e) = sess.send_json(&payload) {
                        sess.kill();
                        let mut guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
                        guard.remove(&tab_id);
                        return Err(e);
                    }
                }
                return Ok(());
            } else {
                sess.kill();
                let mut guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
                guard.remove(&tab_id);
            }
        }

        let turn = ActiveTurn {
            app,
            tab_id: tab_id.clone(),
            run_id,
            prompt,
            requested_model: model,
            requested_effort: effort_clean,
            approval_mode: approval_mode_str,
            resume_sid,
            cancelled: Arc::new(AtomicBool::new(false)),
            emitted_init: false,
            emitted_error: false,
            loading_history: false,
            tool_names: HashMap::new(),
            started_tools: HashMap::new(),
            perm_counter: 0,
            pending_permissions: HashMap::new(),
            config_queue: Vec::new(),
            last_context_used: None,
            last_context_limit: None,
            last_cost_usd: None,
        };

        self.spawn_and_start(tab_id, cwd, cwd_str, turn)
    }

    fn spawn_and_start(
        &self,
        tab_id: String,
        cwd: PathBuf,
        cwd_str: String,
        turn: ActiveTurn,
    ) -> Result<(), String> {
        self.prune_and_evict_sessions(&tab_id);

        let exe = resolve_cli("opencode")
            .ok_or_else(|| "CLI 'opencode' not found on PATH or standard install locations.".to_string())?;
        let args = build_acp_args();
        let mut cmd = build_command(&exe, &args, &cwd);
        let read_only = turn.approval_mode == "plan";
        if read_only {
            // OpenCode can pre-authorize tools without an ACP permission request.
            cmd.env(
                "OPENCODE_PERMISSION",
                r#"{"*":"deny","read":"allow","glob":"allow","grep":"allow","list":"allow"}"#,
            );
        }
        cmd.stdin(Stdio::piped());

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Failed to spawn '{} acp': {}", exe.display(), e))?;

        let stdin_arc = Arc::new(Mutex::new(
            child
                .stdin
                .take()
                .ok_or_else(|| "Failed to capture stdin for opencode acp.".to_string())?,
        ));
        let pid = child.id();

        let shared = Arc::new(Mutex::new(OpencodeSessionShared::new()));
        let init_id = {
            let mut st = shared.lock().unwrap_or_else(|e| e.into_inner());
            let id = st.alloc_rpc_id();
            st.pending_rpc.insert(id, PendingRpcKind::Init);
            st.active_turn = Some(turn);
            id
        };

        let session = Arc::new(OpencodeAcpSession {
            pid,
            cwd: cwd_str.clone(),
            read_only,
            stdin: Arc::clone(&stdin_arc),
            shared: Arc::clone(&shared),
        });

        let displaced = {
            let mut guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            guard.insert(tab_id.clone(), Arc::clone(&session))
        };
        if let Some(old) = displaced {
            old.kill();
        }

        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        let sess_reader = Arc::clone(&session);

        thread::spawn(move || {
            let stderr_handle = stderr.map(|err_pipe| {
                thread::spawn(move || super::drain_stderr_capped(err_pipe))
            });

            if let Some(out_pipe) = stdout {
                let reader = BufReader::new(out_pipe);
                for line_res in reader.lines() {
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
                    handle_incoming_message(&sess_reader, &cwd_str, &val);
                }
            }

            let status = child.wait();
            let stderr_text = stderr_handle
                .and_then(|h| h.join().ok())
                .unwrap_or_default();

            let pending_turn = {
                let mut st = sess_lock(&sess_reader);
                st.alive = false;
                st.active_turn.take()
            };

            if let Some(turn) = pending_turn {
                if !turn.cancelled.load(Ordering::SeqCst) {
                    if !turn.emitted_error {
                        let detail = stderr_text.trim();
                        let msg = if let Ok(exit) = status {
                            if !detail.is_empty() {
                                format!("opencode acp exited ({}):\n{}", exit, detail)
                            } else {
                                format!(
                                    "opencode acp exited before completing the prompt ({})",
                                    exit
                                )
                            }
                        } else if !detail.is_empty() {
                            format!("opencode acp stopped unexpectedly:\n{}", detail)
                        } else {
                            "opencode acp stopped before completing the prompt.".to_string()
                        };
                        emit_event(
                            &turn.app,
                            &turn.tab_id,
                            &turn.run_id,
                            NormalizedEvent::Error { message: msg },
                        );
                    }
                    emit_event(&turn.app, &turn.tab_id, &turn.run_id, NormalizedEvent::Done);
                }
            }
        });

        let init_req = json!({
            "jsonrpc": "2.0",
            "id": init_id,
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

        if let Err(e) = session.send_json(&init_req) {
            session.kill();
            let mut guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            guard.remove(&tab_id);
            return Err(e);
        }

        Ok(())
    }
}

fn sess_lock(sess: &OpencodeAcpSession) -> std::sync::MutexGuard<'_, OpencodeSessionShared> {
    sess.shared.lock().unwrap_or_else(|e| e.into_inner())
}

fn send_json_rpc(stdin: &Arc<Mutex<ChildStdin>>, payload: &Value) -> Result<(), String> {
    let line = serde_json::to_string(payload).map_err(|e| format!("JSON serialize error: {}", e))?;
    let mut guard = stdin.lock().unwrap_or_else(|e| e.into_inner());
    guard
        .write_all(line.as_bytes())
        .and_then(|_| guard.write_all(b"\n"))
        .and_then(|_| guard.flush())
        .map_err(|e| format!("Failed to write to opencode acp stdin: {}", e))
}

pub fn build_acp_args() -> Vec<String> {
    vec!["acp".to_string()]
}

pub fn is_opencode_session_id(sid: &str) -> bool {
    sid.trim().starts_with("ses_")
}

fn extract_bare_model_id(val_str: &str) -> String {
    match val_str.split_once('/') {
        Some((_, rest)) => rest.to_string(),
        None => val_str.to_string(),
    }
}

fn parse_config_options(st: &mut OpencodeSessionShared, result: &Value) {
    let Some(options) = result.get("configOptions").and_then(Value::as_array) else {
        return;
    };
    st.effort_options.clear();
    st.current_effort_value = None;
    st.effort_id = "effort".into();
    for opt in options {
        let id = opt.get("id").and_then(Value::as_str).unwrap_or("");
        match id {
            "model" => {
                st.current_model_value = opt
                    .get("currentValue")
                    .and_then(Value::as_str)
                    .map(str::to_string);
                let mut pairs = Vec::new();
                if let Some(items) = opt.get("options").and_then(Value::as_array) {
                    for item in items {
                        if let Some(inner) = item.get("options").and_then(Value::as_array) {
                            for sub in inner {
                                if let Some(val_str) = sub.get("value").and_then(Value::as_str) {
                                    pairs.push((
                                        val_str.to_string(),
                                        extract_bare_model_id(val_str),
                                    ));
                                }
                            }
                        } else if let Some(val_str) = item.get("value").and_then(Value::as_str) {
                            pairs.push((val_str.to_string(), extract_bare_model_id(val_str)));
                        }
                    }
                }
                st.model_options = pairs;
            }
            "effort" | "reasoning_effort" => {
                st.effort_id = id.into();
                st.current_effort_value = opt
                    .get("currentValue")
                    .and_then(Value::as_str)
                    .map(str::to_string);
                if let Some(items) = opt.get("options").and_then(Value::as_array) {
                    st.effort_options = items
                        .iter()
                        .filter_map(|i| i.get("value").and_then(Value::as_str).map(str::to_string))
                        .collect();
                }
            }
            "mode" => {
                st.current_mode_value = opt
                    .get("currentValue")
                    .and_then(Value::as_str)
                    .map(str::to_string);
                if let Some(items) = opt.get("options").and_then(Value::as_array) {
                    st.mode_options = items
                        .iter()
                        .filter_map(|i| i.get("value").and_then(Value::as_str).map(str::to_string))
                        .collect();
                }
            }
            _ => {}
        }
    }
}

fn apply_mode_response(st: &mut OpencodeSessionShared, response: &Value) {
    // Never trust a previous mode after a failed or incomplete switch.
    st.current_mode_value = None;
    if response.get("error").is_none() {
        if let Some(result) = response.get("result") {
            parse_config_options(st, result);
        }
    }
}

fn resolve_model_option_value(st: &OpencodeSessionShared, requested_model: &str) -> Option<String> {
    let trimmed = requested_model.trim();
    if trimmed.is_empty() {
        return None;
    }

    // 1. Exact provider/model match
    if let Some((val, _)) = st.model_options.iter().find(|(val, _)| val == trimmed) {
        return Some(val.clone());
    }

    // 2. Prioritize kenari/<model> when the caller passes a bare model ID from the Kenari picker
    if !trimmed.contains('/') {
        let kenari_prefixed = format!("kenari/{}", trimmed);
        if let Some((val, _)) = st
            .model_options
            .iter()
            .find(|(val, _)| val == &kenari_prefixed)
        {
            return Some(val.clone());
        }
    }

    // 3. Fallback: match bare model ID across providers
    if let Some((val, _)) = st.model_options.iter().find(|(_, bare)| bare == trimmed) {
        return Some(val.clone());
    }

    None
}

fn compute_config_updates(
    st: &OpencodeSessionShared,
    requested_model: &str,
    requested_effort: Option<&str>,
    approval_mode: &str,
) -> Vec<(String, String)> {
    let mut updates = Vec::new();

    if let Some(opt_val) = resolve_model_option_value(st, requested_model) {
        if st.current_model_value.as_deref() != Some(opt_val.as_str()) {
            updates.push(("model".to_string(), opt_val));
        }
    }

    let desired_mode = if approval_mode.trim() == "plan" {
        "plan"
    } else {
        "build"
    };
    if st.mode_options.iter().any(|m| m == desired_mode)
        && st.current_mode_value.as_deref() != Some(desired_mode)
    {
        updates.push(("mode".to_string(), desired_mode.to_string()));
    }

    if let Some(eff) = requested_effort {
        // A model or mode switch can change both the option ID and its values.
        if !updates.is_empty() || st.current_effort_value.as_deref() != Some(effort_value(st, eff)) {
            updates.push(("effort".to_string(), eff.to_string()));
        }
    }

    updates
}

fn effort_value<'a>(st: &OpencodeSessionShared, requested: &'a str) -> &'a str {
    if requested == "off" && !st.effort_options.iter().any(|e| e == "off")
        && st.effort_options.iter().any(|e| e == "none")
    {
        "none"
    } else {
        requested
    }
}

fn next_action_after_session(
    st: &mut OpencodeSessionShared,
    sid: &str,
    cwd_str: &str,
) -> Option<Value> {
    let emit_init_info = st.active_turn.as_mut().and_then(|turn| {
        if !turn.emitted_init {
            turn.emitted_init = true;
            Some((
                turn.app.clone(),
                turn.tab_id.clone(),
                turn.run_id.clone(),
                turn.requested_model.clone(),
            ))
        } else {
            None
        }
    });
    if let Some((app, tab_id, run_id, model)) = emit_init_info {
        emit_event(
            &app,
            &tab_id,
            &run_id,
            NormalizedEvent::Init {
                session_id: sid.to_string(),
                harness: "opencode".to_string(),
                model,
                cwd: cwd_str.to_string(),
            },
        );
    }

    let next_cfg = st.active_turn.as_mut().and_then(|turn| {
        if turn.config_queue.is_empty() {
            None
        } else {
            Some(turn.config_queue.remove(0))
        }
    });

    if let Some((config_id, value)) = next_cfg {
        let (config_id, value) = if config_id == "effort" {
            (st.effort_id.clone(), effort_value(st, &value).to_owned())
        } else {
            (config_id, value)
        };
        let id = st.alloc_rpc_id();
        st.pending_rpc.insert(
            id,
            PendingRpcKind::SetConfig {
                config_id: config_id.clone(),
                value: value.clone(),
            },
        );
        return Some(json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "session/set_config_option",
            "params": {
                "sessionId": sid,
                "configId": config_id,
                "value": value
            }
        }));
    }

    if st.current_mode_value.as_deref() != Some("plan")
        && st.active_turn.as_ref().is_some_and(|turn| turn.approval_mode == "plan")
    {
        let turn = st.active_turn.take()?;
        emit_event(
            &turn.app,
            &turn.tab_id,
            &turn.run_id,
            NormalizedEvent::Error {
                message: "OpenCode did not confirm read-only plan mode.".into(),
            },
        );
        emit_event(&turn.app, &turn.tab_id, &turn.run_id, NormalizedEvent::Done);
        return None;
    }

    let prompt = st
        .active_turn
        .as_ref()
        .map(|t| t.prompt.clone())
        .unwrap_or_default();
    let id = st.alloc_rpc_id();
    st.pending_rpc.insert(id, PendingRpcKind::Prompt);
    Some(json!({
        "jsonrpc": "2.0",
        "id": id,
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
    }))
}

fn handle_incoming_message(sess: &Arc<OpencodeAcpSession>, cwd_str: &str, val: &Value) {
    // 1. Server -> client notification or request
    if let Some(method) = val.get("method").and_then(Value::as_str) {
        match method {
            "session/update" => {
                let Some(update) = val.get("params").and_then(|p| p.get("update")) else {
                    return;
                };
                let su_kind = update
                    .get("sessionUpdate")
                    .or_else(|| update.get("type"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if su_kind == "config_option_update" {
                    let mut st = sess_lock(sess);
                    parse_config_options(&mut st, update);
                    return;
                }

                let (target, events) = {
                    let mut st = sess_lock(sess);
                    let Some(turn) = st.active_turn.as_mut() else {
                        return;
                    };
                    if turn.cancelled.load(Ordering::SeqCst) || turn.loading_history {
                        return;
                    }
                    let evs = parse_session_update(turn, update);
                    ((turn.app.clone(), turn.tab_id.clone(), turn.run_id.clone()), evs)
                };
                for ev in events {
                    emit_event(&target.0, &target.1, &target.2, ev);
                }
            }
            "session/request_permission" => {
                let (Some(rpc_id), Some(params)) = (val.get("id").cloned(), val.get("params"))
                else {
                    return;
                };
                let auto_reply;
                let emit_info;
                {
                    let mut st = sess_lock(sess);
                    let Some(turn) = st.active_turn.as_mut() else {
                        let _ = sess.send_json(&json!({
                            "jsonrpc": "2.0",
                            "id": rpc_id,
                            "result": { "outcome": { "outcome": "cancelled" } }
                        }));
                        return;
                    };
                    let options = parse_permission_options(params);
                    let pending = OpencodePendingPermission {
                        rpc_id: rpc_id.clone(),
                        options,
                    };
                    let mode = turn.approval_mode.as_str();
                    if mode == "plan" {
                        auto_reply = Some(build_permission_response_value(&pending, "deny"));
                        emit_info = None;
                    } else if mode == "bypass" || mode == "auto" || mode == "auto_edit" {
                        auto_reply = Some(build_permission_response_value(&pending, "allow"));
                        emit_info = None;
                    } else {
                        let request_id = turn.next_perm_id();
                        let tool_call = params.get("toolCall").filter(|v| v.is_object());
                        let tool_call_id = tool_call
                            .and_then(|tc| tc.get("toolCallId"))
                            .and_then(Value::as_str);
                        let tool_name = tool_call
                            .and_then(|tc| tc.get("title").or_else(|| tc.get("kind")))
                            .and_then(Value::as_str)
                            .map(str::to_string)
                            .or_else(|| tool_call_id.and_then(|id| turn.tool_names.get(id).cloned()))
                            .unwrap_or_else(|| "tool".to_string());
                        let input = tool_call
                            .and_then(|tc| tc.get("rawInput"))
                            .cloned()
                            .unwrap_or_else(|| json!({}));
                        turn.pending_permissions.insert(request_id.clone(), pending);
                        auto_reply = None;
                        emit_info = Some((
                            turn.app.clone(),
                            turn.tab_id.clone(),
                            turn.run_id.clone(),
                            NormalizedEvent::PermissionRequest {
                                request_id,
                                tool_name,
                                input,
                                reason: None,
                            },
                        ));
                    }
                }
                if let Some(reply) = auto_reply {
                    let _ = sess.send_json(&reply);
                } else if let Some((app, tab_id, run_id, ev)) = emit_info {
                    emit_event(&app, &tab_id, &run_id, ev);
                }
            }
            _ => {
                if let Some(rpc_id) = val.get("id") {
                    let _ = sess.send_json(&json!({
                        "jsonrpc": "2.0",
                        "id": rpc_id,
                        "error": {
                            "code": -32601,
                            "message": format!("Method not implemented by client: {}", method)
                        }
                    }));
                }
            }
        }
        return;
    }

    // 2. JSON-RPC response matched by id
    let Some(id_num) = val.get("id").and_then(Value::as_u64) else {
        return;
    };

    let (next_payload, events_to_emit) = {
        let mut st = sess_lock(sess);
        let Some(kind) = st.pending_rpc.remove(&id_num) else {
            return;
        };

        let mut events = Vec::new();
        let mut next = None;

        match kind {
            PendingRpcKind::Init => {
                if val.get("error").is_some() {
                    if let Some(mut turn) = st.active_turn.take() {
                        turn.emitted_error = true;
                        let msg = rpc_error_message(val, "opencode acp initialize failed");
                        events.push((
                            turn.app.clone(),
                            turn.tab_id.clone(),
                            turn.run_id.clone(),
                            NormalizedEvent::Error { message: msg },
                        ));
                        events.push((turn.app, turn.tab_id, turn.run_id, NormalizedEvent::Done));
                    }
                } else {
                    st.initialized = true;
                    let resume_sid = st.active_turn.as_ref().and_then(|t| t.resume_sid.clone());
                    if let Some(rs) = resume_sid {
                        if let Some(turn) = st.active_turn.as_mut() {
                            turn.loading_history = true;
                        }
                        let id = st.alloc_rpc_id();
                        st.pending_rpc.insert(id, PendingRpcKind::ResumeSession);
                        next = Some(json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "method": "session/resume",
                            "params": {
                                "sessionId": rs,
                                "cwd": cwd_str,
                                "mcpServers": []
                            }
                        }));
                    } else if st.active_turn.is_some() {
                        let id = st.alloc_rpc_id();
                        st.pending_rpc.insert(id, PendingRpcKind::NewSession);
                        next = Some(json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "method": "session/new",
                            "params": {
                                "cwd": cwd_str,
                                "mcpServers": []
                            }
                        }));
                    }
                }
            }
            PendingRpcKind::ResumeSession => {
                if let Some(turn) = st.active_turn.as_mut() {
                    turn.loading_history = false;
                }
                if val.get("error").is_some() {
                    // Resume failed (stale/missing session ID); create a fresh session instead.
                    st.session_id = None;
                    if st.active_turn.is_some() {
                        let id = st.alloc_rpc_id();
                        st.pending_rpc.insert(id, PendingRpcKind::NewSession);
                        next = Some(json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "method": "session/new",
                            "params": {
                                "cwd": cwd_str,
                                "mcpServers": []
                            }
                        }));
                    }
                } else {
                    let res = val.get("result").unwrap_or(&Value::Null);
                    let sid = res
                        .get("sessionId")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                        .or_else(|| st.active_turn.as_ref().and_then(|t| t.resume_sid.clone()))
                        .unwrap_or_default();
                    st.session_id = Some(sid.clone());
                    st.current_mode_value = None;
                    st.mode_options.clear();
                    parse_config_options(&mut st, res);
                    if let Some(turn) = st.active_turn.as_ref() {
                        let req_model = turn.requested_model.clone();
                        let req_effort = turn.requested_effort.clone();
                        let req_mode = turn.approval_mode.clone();
                        let queue = compute_config_updates(
                            &st,
                            &req_model,
                            req_effort.as_deref(),
                            &req_mode,
                        );
                        if let Some(turn_mut) = st.active_turn.as_mut() {
                            turn_mut.config_queue = queue;
                        }
                        next = next_action_after_session(&mut st, &sid, cwd_str);
                    }
                }
            }
            PendingRpcKind::NewSession => {
                if val.get("error").is_some() {
                    if let Some(mut turn) = st.active_turn.take() {
                        turn.emitted_error = true;
                        let msg = rpc_error_message(val, "Failed to create opencode acp session");
                        events.push((
                            turn.app.clone(),
                            turn.tab_id.clone(),
                            turn.run_id.clone(),
                            NormalizedEvent::Error { message: msg },
                        ));
                        events.push((turn.app, turn.tab_id, turn.run_id, NormalizedEvent::Done));
                    }
                } else {
                    let res = val.get("result").unwrap_or(&Value::Null);
                    let sid = res
                        .get("sessionId")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    if sid.is_empty() {
                        if let Some(mut turn) = st.active_turn.take() {
                            turn.emitted_error = true;
                            events.push((
                                turn.app.clone(),
                                turn.tab_id.clone(),
                                turn.run_id.clone(),
                                NormalizedEvent::Error {
                                    message: "opencode acp returned an empty sessionId.".to_string(),
                                },
                            ));
                            events.push((turn.app, turn.tab_id, turn.run_id, NormalizedEvent::Done));
                        }
                    } else {
                        st.session_id = Some(sid.clone());
                        st.current_mode_value = None;
                        st.mode_options.clear();
                        parse_config_options(&mut st, res);
                        if let Some(turn) = st.active_turn.as_ref() {
                            let req_model = turn.requested_model.clone();
                            let req_effort = turn.requested_effort.clone();
                            let req_mode = turn.approval_mode.clone();
                            let queue = compute_config_updates(
                                &st,
                                &req_model,
                                req_effort.as_deref(),
                                &req_mode,
                            );
                            if let Some(turn_mut) = st.active_turn.as_mut() {
                                turn_mut.config_queue = queue;
                            }
                            next = next_action_after_session(&mut st, &sid, cwd_str);
                        }
                    }
                }
            }
            PendingRpcKind::SetConfig { config_id, value } => {
                if config_id == "mode" {
                    apply_mode_response(&mut st, val);
                } else {
                    if let Some(res) = val.get("result") {
                        parse_config_options(&mut st, res);
                    }
                    if let Some(message) = super::acp_config_error(val, &config_id, &value) {
                        if let Some(turn) = st.active_turn.take() {
                            events.push((
                                turn.app.clone(),
                                turn.tab_id.clone(),
                                turn.run_id.clone(),
                                NormalizedEvent::Error { message },
                            ));
                            events.push((turn.app, turn.tab_id, turn.run_id, NormalizedEvent::Done));
                        }
                    }
                }
                if let Some(sid) = st.session_id.clone() {
                    if st.active_turn.is_some() {
                        next = next_action_after_session(&mut st, &sid, cwd_str);
                    }
                }
            }
            PendingRpcKind::Prompt => {
                st.last_used_at = Instant::now();
                if let Some(mut turn) = st.active_turn.take() {
                    if !turn.cancelled.load(Ordering::SeqCst) {
                        if val.get("error").is_some() {
                            turn.emitted_error = true;
                            let msg = rpc_error_message(val, "opencode acp prompt failed");
                            events.push((
                                turn.app.clone(),
                                turn.tab_id.clone(),
                                turn.run_id.clone(),
                                NormalizedEvent::Error { message: msg },
                            ));
                        } else if let Some(res) = val.get("result") {
                            if let Some(mut stats) = extract_usage_patch(res) {
                                if stats.context_used.is_none() {
                                    stats.context_used = turn.last_context_used;
                                }
                                if stats.context_limit.is_none() {
                                    stats.context_limit = turn.last_context_limit;
                                }
                                if stats.cost_usd.is_none() {
                                    stats.cost_usd = turn.last_cost_usd;
                                }
                                events.push((
                                    turn.app.clone(),
                                    turn.tab_id.clone(),
                                    turn.run_id.clone(),
                                    NormalizedEvent::Usage { stats },
                                ));
                            }
                        }
                        events.push((turn.app, turn.tab_id, turn.run_id, NormalizedEvent::Done));
                    }
                }
            }
        }

        (next, events)
    };

    for (app, tab_id, run_id, ev) in events_to_emit {
        emit_event(&app, &tab_id, &run_id, ev);
    }
    if let Some(payload) = next_payload {
        if let Err(e) = sess.send_json(&payload) {
            let pending_turn = {
                let mut st = sess_lock(sess);
                st.alive = false;
                st.active_turn.take()
            };
            if let Some(turn) = pending_turn {
                if !turn.cancelled.load(Ordering::SeqCst) {
                    emit_event(
                        &turn.app,
                        &turn.tab_id,
                        &turn.run_id,
                        NormalizedEvent::Error { message: e },
                    );
                    emit_event(&turn.app, &turn.tab_id, &turn.run_id, NormalizedEvent::Done);
                }
            }
        }
    }
}

fn parse_session_update(turn: &mut ActiveTurn, update: &Value) -> Vec<NormalizedEvent> {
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
                .unwrap_or("opencode-tc")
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
            turn.tool_names.insert(id.clone(), name.clone());
            turn.started_tools.insert(id.clone(), true);
            vec![NormalizedEvent::ToolUse { id, name, input }]
        }
        "tool_call_update" => {
            let id = update
                .get("toolCallId")
                .and_then(Value::as_str)
                .unwrap_or("opencode-tc")
                .to_string();
            let name = update
                .get("title")
                .and_then(Value::as_str)
                .map(str::to_string)
                .or_else(|| turn.tool_names.get(&id).cloned())
                .unwrap_or_else(|| {
                    update
                        .get("kind")
                        .and_then(Value::as_str)
                        .unwrap_or("tool")
                        .to_string()
                });
            turn.tool_names.insert(id.clone(), name.clone());

            let mut events = Vec::new();
            let status = update.get("status").and_then(Value::as_str).unwrap_or("");
            if !turn.started_tools.contains_key(&id) {
                let input = update
                    .get("rawInput")
                    .cloned()
                    .unwrap_or_else(|| json!({}));
                turn.started_tools.insert(id.clone(), true);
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
                turn.tool_names.remove(&id);
                turn.started_tools.remove(&id);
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
                if let Some(used) = stats.context_used {
                    turn.last_context_used = Some(used);
                }
                if let Some(limit) = stats.context_limit {
                    turn.last_context_limit = Some(limit);
                }
                if let Some(cost) = stats.cost_usd {
                    turn.last_cost_usd = Some(cost);
                }
                vec![NormalizedEvent::Usage { stats }]
            })
            .unwrap_or_default(),
        _ => Vec::new(),
    }
}

fn extract_usage_patch(val: &Value) -> Option<UsagePatch> {
    let u = val.get("usage").filter(|v| v.is_object()).unwrap_or(val);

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

fn parse_permission_options(params: &Value) -> Vec<OpencodePermissionOption> {
    params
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
                    Some(OpencodePermissionOption { option_id, kind })
                })
                .collect()
        })
        .unwrap_or_default()
}

fn build_permission_response_value(
    pending: &OpencodePendingPermission,
    decision: &str,
) -> Value {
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

fn rpc_error_message(val: &Value, fallback: &str) -> String {
    val.get("error")
        .and_then(|e| e.get("message"))
        .and_then(Value::as_str)
        .unwrap_or(fallback)
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn requires_explicit_plan_mode_in_config_response() {
        let mut st = OpencodeSessionShared::new();
        let response = json!({"result": {"configOptions": [{"id": "mode", "currentValue": "plan"}]}});
        apply_mode_response(&mut st, &response);
        assert_eq!(st.current_mode_value.as_deref(), Some("plan"));
        apply_mode_response(&mut st, &json!({"error": {"message": "Unsupported mode"}}));
        assert_eq!(st.current_mode_value, None);
        apply_mode_response(&mut st, &response);
        apply_mode_response(&mut st, &json!({"result": {}}));
        assert_eq!(st.current_mode_value, None);
    }

    #[test]
    fn prioritizes_kenari_route_for_bare_model_ids() {
        let mut st = OpencodeSessionShared::new();
        parse_config_options(
            &mut st,
            &json!({
                "configOptions": [
                    {
                        "id": "model",
                        "currentValue": "kenari/deepseek-v4-1-flash-1214",
                        "options": [
                            { "value": "google/gemini-4-carbon", "name": "Google / Gemini 4 Carbon" },
                            { "value": "kenari/gemini-4-carbon", "name": "Kenari / Gemini 4 Carbon" },
                            { "value": "kenari/deepseek-v4-1-flash-1214", "name": "Kenari / DeepSeek" },
                            { "value": "kenari/qwen4-35b-a3b-uncensored", "name": "Kenari / Qwen4" }
                        ]
                    },
                    {
                        "id": "effort",
                        "currentValue": "default",
                        "options": [
                            { "value": "none" },
                            { "value": "low" },
                            { "value": "high" },
                            { "value": "max" },
                            { "value": "default" }
                        ]
                    },
                    {
                        "id": "mode",
                        "currentValue": "build",
                        "options": [
                            { "value": "build" },
                            { "value": "plan" }
                        ]
                    }
                ]
            }),
        );

        let updates = compute_config_updates(&st, "gemini-4-carbon", Some("low"), "plan");
        assert_eq!(
            updates,
            vec![
                ("model".to_string(), "kenari/gemini-4-carbon".to_string()),
                ("mode".to_string(), "plan".to_string()),
                ("effort".to_string(), "low".to_string()),
            ]
        );

        // Explicit provider prefix overrides Kenari preference.
        let explicit = compute_config_updates(&st, "google/gemini-4-carbon", None, "ask");
        assert_eq!(
            explicit,
            vec![("model".to_string(), "google/gemini-4-carbon".to_string())]
        );

        assert_eq!(effort_value(&st, "off"), "none");
        st.current_effort_value = Some("high".into());
        let same = compute_config_updates(&st, "gemini-4-carbon", Some("high"), "ask");
        assert_eq!(same[1], ("effort".into(), "high".into()));
        parse_config_options(&mut st, &json!({"configOptions": [
            {"id":"reasoning_effort", "currentValue":"off", "options":[{"value":"off"}]}
        ]}));
        assert_eq!(st.effort_id, "reasoning_effort");
        assert_eq!(effort_value(&st, "off"), "off");
    }

    #[test]
    fn parses_opencode_usage_with_cost_and_prompt_result() {
        let update = json!({
            "sessionUpdate": "usage_update",
            "used": 9566,
            "size": 1048576,
            "cost": { "amount": 0.0017373405, "currency": "USD" }
        });
        let stats = extract_usage_patch(&update).unwrap();
        assert_eq!(stats.context_used, Some(9566));
        assert_eq!(stats.context_limit, Some(1048576));
        assert_eq!(stats.cost_usd, Some(0.0017373405));

        let result = json!({
            "stopReason": "end_turn",
            "usage": { "inputTokens": 9552, "outputTokens": 14, "totalTokens": 9566 }
        });
        let res_stats = extract_usage_patch(&result).unwrap();
        assert_eq!(res_stats.input_tokens, Some(9552));
        assert_eq!(res_stats.output_tokens, Some(14));
        assert_eq!(res_stats.context_used, None);
    }

    #[test]
    fn checks_opencode_session_id_prefix() {
        assert!(is_opencode_session_id("ses_d459f372bffe9tjvUenB2j5tVR"));
        assert!(!is_opencode_session_id("dsh-1234-5678"));
        assert!(!is_opencode_session_id(""));
    }

    #[test]
    fn builds_opencode_permission_responses() {
        let pending = OpencodePendingPermission {
            rpc_id: json!(9),
            options: vec![
                OpencodePermissionOption {
                    option_id: "allow-once".into(),
                    kind: "allow_once".into(),
                },
                OpencodePermissionOption {
                    option_id: "reject-once".into(),
                    kind: "reject_once".into(),
                },
            ],
        };
        assert_eq!(
            build_permission_response_value(&pending, "allow")["result"]["outcome"]["optionId"],
            "allow-once"
        );
        assert_eq!(
            build_permission_response_value(&pending, "deny")["result"]["outcome"]["optionId"],
            "reject-once"
        );
    }
}
