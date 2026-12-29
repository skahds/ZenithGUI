use super::{
    build_command, emit_event, kill_process_tree, resolve_cli, validate_cwd, NormalizedEvent,
    SubprocessManager, UsagePatch,
};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::env;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{ChildStdin, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Instant;
use tauri::{AppHandle, Manager};

const MAX_WARM_SESSIONS: usize = 4;

#[derive(Debug, Clone)]
pub struct DshPermissionOption {
    pub option_id: String,
    pub kind: String,
}

#[derive(Debug, Clone)]
pub struct DshPendingPermission {
    pub rpc_id: Value,
    pub options: Vec<DshPermissionOption>,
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
    pending_permissions: HashMap<String, DshPendingPermission>,
    config_queue: Vec<(String, String)>,
}

impl ActiveTurn {
    fn next_perm_id(&mut self) -> String {
        self.perm_counter += 1;
        format!("dsh-acp-perm-{}", self.perm_counter)
    }
}

struct DshSessionShared {
    alive: bool,
    initialized: bool,
    session_id: Option<String>,
    model_options: Vec<(String, String)>, // (option_value, model_id)
    current_model_value: Option<String>,
    current_effort_value: Option<String>,
    next_rpc_id: u64,
    pending_rpc: HashMap<u64, PendingRpcKind>,
    active_turn: Option<ActiveTurn>,
    last_used_at: Instant,
}

impl DshSessionShared {
    fn new() -> Self {
        Self {
            alive: true,
            initialized: false,
            session_id: None,
            model_options: Vec::new(),
            current_model_value: None,
            current_effort_value: None,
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

pub struct DshAcpSession {
    pid: u32,
    cwd: String,
    read_only: bool,
    stdin: Arc<Mutex<ChildStdin>>,
    shared: Arc<Mutex<DshSessionShared>>,
}

impl DshAcpSession {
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
pub struct DshAcpManager {
    sessions: Mutex<HashMap<String, Arc<DshAcpSession>>>,
}

impl DshAcpManager {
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
        let mut to_kill: Vec<Arc<DshAcpSession>> = Vec::new();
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
                // Keep the warm dsh ACP process alive by sending session/cancel instead of killing it.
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
        .ok_or_else(|| format!("No active dsh ACP session for tab '{}'.", tab_id))?;

        let pending = {
            let mut st = sess_lock(&session);
            let turn = st
                .active_turn
                .as_mut()
                .ok_or_else(|| format!("No active dsh turn for tab '{}'.", tab_id))?;
            turn.pending_permissions.remove(request_id)
        }
        .ok_or_else(|| {
            format!(
                "No pending dsh permission request '{}' for tab '{}'.",
                request_id, tab_id
            )
        })?;

        let payload = build_permission_response_value(&pending, decision);
        session.send_json(&payload)
    }

    pub fn shutdown_all(&self) {
        let all: Vec<Arc<DshAcpSession>> = {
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
        let mut resume_sid = session_id
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let approval_mode_str = approval_mode
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "ask".to_string());
        let effort_clean = effort
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty());

        // Check if we already have a warm alive session for this tab and cwd.
        let existing = {
            let guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
            guard.get(&tab_id).cloned()
        };

        let read_only = approval_mode_str == "plan";
        if let Some(sess) = existing {
            let reusable = sess.is_alive()
                && sess.cwd == cwd_str
                && sess.read_only == read_only
                && (!read_only || resume_sid.is_none() || resume_sid == sess_lock(&sess).session_id);
            if reusable {
                // Reuse the warm dsh ACP process!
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
                    };

                    let action = if !st.initialized {
                        // Still initializing from a previous call; wait on Init response.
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
                            );
                            st.active_turn = Some(turn);
                            Some(next_action_after_session(&mut st, &sid, &cwd_str))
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
                    if sess.send_json(&payload).is_err() {
                        // Process pipe broke; drop stale session and respawn seamlessly.
                        let recovered_turn = {
                            let mut st = sess_lock(&sess);
                            st.active_turn.take()
                        };
                        sess.kill();
                        {
                            let mut guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
                            guard.remove(&tab_id);
                        }
                        if let Some(mut turn) = recovered_turn {
                            turn.emitted_init = false;
                            turn.loading_history = false;
                            turn.config_queue.clear();
                            return self.spawn_and_start(tab_id, cwd, cwd_str, turn);
                        }
                    }
                }
                return Ok(());
            } else {
                // DSH pins its sandbox in the session log. Switching modes
                // requires a fresh session as well as a fresh process.
                if sess.read_only != read_only {
                    resume_sid = None;
                }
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
        };

        self.spawn_and_start(tab_id, cwd, cwd_str, turn)
    }

    fn spawn_and_start(
        &self,
        tab_id: String,
        cwd: PathBuf,
        cwd_str: String,
        mut turn: ActiveTurn,
    ) -> Result<(), String> {
        self.prune_and_evict_sessions(&tab_id);

        let exe = resolve_cli("dsh")
            .ok_or_else(|| "CLI 'dsh' not found on PATH or standard install locations.".to_string())?;
        let args = build_acp_args(&turn.app);
        let mut cmd = build_command(&exe, &args, &cwd);
        let read_only = turn.approval_mode == "plan";
        if read_only {
            // A persisted session may carry a writable preset. Only reuse a
            // session created by the live read-only process for this tab.
            turn.resume_sid = None;
            let mut check = build_command(&exe, &args, &cwd);
            check
                .arg("--dump-config")
                .env("DSH_PERMISSION_MODE", "read-only");
            let config = check
                .output()
                .map_err(|e| format!("Cannot verify DSH sandbox: {e}"))?;
            if !config.status.success()
                || !supports_read_only(&String::from_utf8_lossy(&config.stdout))
            {
                return Err("DSH could not verify the read-only sandbox for this ACP profile.".into());
            }
            cmd.env("DSH_PERMISSION_MODE", "read-only");
        }
        cmd.stdin(Stdio::piped());

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Failed to spawn '{} --profile acp': {}", exe.display(), e))?;

        let stdin_arc = Arc::new(Mutex::new(
            child
                .stdin
                .take()
                .ok_or_else(|| "Failed to capture stdin for dsh acp.".to_string())?,
        ));
        let pid = child.id();

        let shared = Arc::new(Mutex::new(DshSessionShared::new()));
        let init_id = {
            let mut st = shared.lock().unwrap_or_else(|e| e.into_inner());
            let id = st.alloc_rpc_id();
            st.pending_rpc.insert(id, PendingRpcKind::Init);
            st.active_turn = Some(turn);
            id
        };

        let session = Arc::new(DshAcpSession {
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
                                format!("dsh acp exited ({}):\n{}", exit, detail)
                            } else {
                                format!("dsh acp exited before completing the prompt ({})", exit)
                            }
                        } else if !detail.is_empty() {
                            format!("dsh acp stopped unexpectedly:\n{}", detail)
                        } else {
                            "dsh acp stopped before completing the prompt.".to_string()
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

    pub fn start_compact(
        &self,
        app: AppHandle,
        tab_id: String,
        run_id: String,
        model: String,
        project_path: String,
        session_id: Option<String>,
    ) -> Result<(), String> {
        let cwd = validate_cwd(&project_path)?;
        let cwd_str = cwd.to_string_lossy().to_string();
        let session_id = session_id
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "Start a dsh conversation before compacting.".to_string())?;
        let exe = resolve_cli("dsh")
            .ok_or_else(|| "CLI 'dsh' not found on PATH or standard install locations.".to_string())?;
        let plugin_path = resolve_resource_path(&app, "resources/dsh-compact.mjs")
            .ok_or_else(|| "Bundled resource 'resources/dsh-compact.mjs' was not found.".to_string())?;

        // Close any warm dsh ACP session for this tab first so it releases the
        // session write lease and reloads the compacted log on the next turn.
        self.close_tab(&tab_id);

        let patch_guard = TempPatchGuard::create(&build_compact_patch_yaml(&plugin_path))?;
        let mut args = build_acp_args(&app);
        args.push("--patch".to_string());
        args.push(patch_guard.path.to_string_lossy().to_string());

        let mut cmd = build_command(&exe, &args, &cwd);
        cmd.stdin(Stdio::null());
        cmd.env("ZENITH_DSH_COMPACT_SESSION_ID", &session_id);
        cmd.env("ZENITH_DSH_COMPACT_CWD", &cwd_str);
        if !model.trim().is_empty() {
            cmd.env("ZENITH_DSH_COMPACT_MODEL", model.trim());
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Failed to spawn '{} --profile acp' for compaction: {}", exe.display(), e))?;

        let pid = child.id();
        let cancelled = Arc::new(AtomicBool::new(false));
        app.state::<SubprocessManager>().register(
            &tab_id,
            run_id.clone(),
            pid,
            Arc::clone(&cancelled),
            None,
        );

        thread::spawn(move || {
            let _patch_guard = patch_guard;
            let stderr_handle = child
                .stderr
                .take()
                .map(|pipe| thread::spawn(move || super::drain_stderr_capped(pipe)));

            let mut compact_result: Option<DshCompactResult> = None;
            if let Some(stdout) = child.stdout.take() {
                for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                    if let Some(parsed) = parse_compact_result_line(&line) {
                        compact_result = Some(parsed);
                    }
                }
            }

            let status = child.wait();
            let stderr_text = stderr_handle
                .and_then(|h| h.join().ok())
                .unwrap_or_default();

            app.state::<SubprocessManager>()
                .unregister_if_match(&tab_id, &run_id);

            if cancelled.load(Ordering::SeqCst) {
                return;
            }

            let emit = |ev| emit_event(&app, &tab_id, &run_id, ev);
            match compact_result {
                Some(res) if res.ok => {
                    emit(NormalizedEvent::Init {
                        session_id,
                        harness: "dsh".to_string(),
                        model,
                        cwd: cwd_str,
                    });
                    if let Some(stats) = res.usage {
                        emit(NormalizedEvent::Usage { stats });
                    }
                    emit(NormalizedEvent::MessageDone { text: res.message });
                }
                Some(res) => {
                    emit(NormalizedEvent::Error {
                        message: res.message,
                    });
                }
                None => {
                    let detail = stderr_text.trim();
                    let message = if !detail.is_empty() {
                        format!("dsh compaction failed:\n{}", detail)
                    } else if let Ok(exit) = status {
                        format!("dsh compaction exited without a result ({})", exit)
                    } else {
                        "dsh compaction stopped unexpectedly.".to_string()
                    };
                    emit(NormalizedEvent::Error { message });
                }
            }
            emit(NormalizedEvent::Done);
        });

        Ok(())
    }
}

struct DshCompactResult {
    ok: bool,
    message: String,
    usage: Option<UsagePatch>,
}

struct TempPatchGuard {
    path: PathBuf,
}

impl TempPatchGuard {
    fn create(contents: &str) -> Result<Self, String> {
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        let nonce = COUNTER.fetch_add(1, Ordering::Relaxed);
        let file_name = format!("zenith-dsh-compact-{}-{}.yml", std::process::id(), nonce);
        let path = env::temp_dir().join(file_name);
        std::fs::write(&path, contents)
            .map_err(|e| format!("Failed to write temporary dsh compact patch: {}", e))?;
        Ok(Self { path })
    }
}

impl Drop for TempPatchGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

fn resolve_resource_path(app: &AppHandle, resource: &str) -> Option<PathBuf> {
    app.path()
        .resource_dir()
        .ok()
        .map(|dir| dir.join(resource))
        .filter(|path| path.is_file())
        .or_else(|| {
            cfg!(debug_assertions)
                .then(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join(resource))
                .filter(|path| path.is_file())
        })
}

fn path_to_file_url(path: &Path) -> String {
    let raw = path.to_string_lossy().replace('\\', "/");
    let raw = raw.strip_prefix("//?/").unwrap_or(&raw);
    let mut encoded = String::with_capacity(raw.len() + 16);
    encoded.push_str("file://");
    if !raw.starts_with('/') {
        encoded.push('/');
    }
    for byte in raw.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' | b'/' | b':' => {
                encoded.push(byte as char);
            }
            _ => {
                encoded.push_str(&format!("%{:02X}", byte));
            }
        }
    }
    encoded
}

fn build_compact_patch_yaml(plugin_path: &Path) -> String {
    let url = path_to_file_url(plugin_path).replace('\'', "''");
    format!(
        "- id: acp-app-startup\n  disabled: true\n- id: acp\n  disabled: true\n- insert:\n    - id: zenith-dsh-compact\n      name: '{}'\n",
        url
    )
}

fn parse_compact_result_line(line: &str) -> Option<DshCompactResult> {
    let trimmed = line.trim();
    if !trimmed.starts_with('{') {
        return None;
    }
    let val: Value = serde_json::from_str(trimmed).ok()?;
    if val.get("type").and_then(Value::as_str) != Some("zenith_compact_result") {
        return None;
    }
    let ok = val.get("ok").and_then(Value::as_bool).unwrap_or(false);
    let message = val
        .get("message")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| {
            if ok {
                "dsh context compacted.".to_string()
            } else {
                "dsh compaction failed.".to_string()
            }
        });
    let context_used = val.get("afterTokens").and_then(Value::as_u64);
    let context_limit = val.get("contextLimit").and_then(Value::as_u64);
    let usage = if context_used.is_some() || context_limit.is_some() {
        Some(UsagePatch {
            input_tokens: None,
            output_tokens: None,
            context_used,
            context_limit,
            cost_usd: None,
        })
    } else {
        None
    };
    Some(DshCompactResult { ok, message, usage })
}

fn sess_lock(sess: &DshAcpSession) -> std::sync::MutexGuard<'_, DshSessionShared> {
    sess.shared.lock().unwrap_or_else(|e| e.into_inner())
}

fn send_json_rpc(stdin: &Arc<Mutex<ChildStdin>>, payload: &Value) -> Result<(), String> {
    let line = serde_json::to_string(payload).map_err(|e| format!("JSON serialize error: {}", e))?;
    let mut guard = stdin.lock().unwrap_or_else(|e| e.into_inner());
    guard
        .write_all(line.as_bytes())
        .and_then(|_| guard.write_all(b"\n"))
        .and_then(|_| guard.flush())
        .map_err(|e| format!("Failed to write to dsh acp stdin: {}", e))
}

/// Build CLI args for `dsh --profile acp`.
/// If the user's `acp` profile has no custom patch entries (empty `cordis.patch.yml`),
/// automatically apply `headless/cordis.patch.yml` via `--patch` so custom providers
/// (such as Kenari) configured for `headless` work out of the box in ACP mode.
fn build_acp_args(app: &AppHandle) -> Vec<String> {
    let mut args = vec!["--profile".to_string(), "acp".to_string()];

    if let Some(patch_path) = detect_fallback_patch_path() {
        args.push("--patch".to_string());
        args.push(patch_path.to_string_lossy().to_string());
        if std::fs::read_to_string(&patch_path).is_ok_and(|s| needs_kenari_efforts(&s)) {
            if let Some(path) = resolve_resource_path(app, "resources/kenari-flash-effort.yml") {
                args.extend(["--patch".into(), path.to_string_lossy().into_owned()]);
            }
        }
    }

    args
}

// DSH merges at the provider level, replacing its entire config. Only
// augment the known single-model provider, never a customized profile.
const KENARI_OVERLAY: &str = include_str!("../../resources/kenari-flash-effort.yml");

fn needs_kenari_efforts(patch: &str) -> bool {
    let mut lines = patch
        .lines()
        .filter(|line| !line.trim().is_empty() && !line.trim_start().starts_with('#'))
        .skip_while(|line| line.trim() != "- id: llm-pi-ai-kenari")
        .peekable();
    let Some(first) = lines.peek().copied() else {
        return false;
    };
    let indent = &first[..first.len() - first.trim_start().len()];
    let expected = KENARI_OVERLAY.lines().filter(|line| {
        let key = line.trim();
        !key.is_empty()
            && !key.starts_with('#')
            && !key.starts_with("supportsReasoningEffort:")
            && !key.starts_with("reasoningEfforts:")
    });
    lines
        .map(|line| line.strip_prefix(indent).unwrap_or("").trim_end())
        .eq(expected)
}

// DSH's ACP protocol exposes model settings only. Check the effective
// composition because profile patches can replace the native sandbox policy.
fn supports_read_only(config: &str) -> bool {
    let mut section = "";
    let mut policy = false;
    let mut preset = false;
    let mut read_only_preset = false;
    let mut sandbox = false;
    let mut fs_sandbox = false;
    for line in config.lines().map(str::trim) {
        if let Some(id) = line.strip_prefix("- id: ") {
            section = id;
        }
        match (section, line) {
            ("sandbox", "name: '@deepseek-ai/dsh-sandbox-local'") => sandbox = true,
            ("fs-sandbox", "name: '@deepseek-ai/dsh-fs-sandbox'") => fs_sandbox = true,
            (
                "sandbox-policy",
                "mode: !!js process.env.DSH_PERMISSION_MODE ?? 'workspace-write'" | "mode: read-only",
            ) => policy = true,
            ("permission", "read-only:") => read_only_preset = true,
            ("permission", "sandbox: read-only") if read_only_preset => preset = true,
            ("permission", _) if line.starts_with("sandbox:") => read_only_preset = false,
            ("permission", "defaultPreset: read-only") => {}
            ("permission", _) if line.starts_with("defaultPreset:") => return false,
            (
                "sandbox" | "sandbox-policy" | "fs-sandbox" | "approval" | "permission",
                "disabled: true",
            ) => return false,
            _ => {}
        }
    }
    sandbox && fs_sandbox && policy && preset
}

fn detect_fallback_patch_path() -> Option<PathBuf> {
    let dsh_home = env::var("DSH_HOME")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            env::var("USERPROFILE")
                .or_else(|_| env::var("HOME"))
                .ok()
                .map(|h| PathBuf::from(h).join(".dsh"))
        })?;

    let acp_patch = dsh_home.join("profiles").join("acp").join("cordis.patch.yml");
    let acp_is_empty = match std::fs::read_to_string(&acp_patch) {
        Ok(content) => is_empty_yaml_patch(&content),
        Err(_) => true,
    };
    if !acp_is_empty {
        return None;
    }

    let headless_patch = dsh_home
        .join("profiles")
        .join("headless")
        .join("cordis.patch.yml");
    if headless_patch.is_file() {
        Some(headless_patch)
    } else {
        None
    }
}

fn is_empty_yaml_patch(content: &str) -> bool {
    let stripped: String = content
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.starts_with('#'))
        .collect::<Vec<_>>()
        .join("\n");
    stripped.is_empty() || stripped == "[]"
}

fn parse_config_options(st: &mut DshSessionShared, result: &Value) {
    let Some(options) = result.get("configOptions").and_then(Value::as_array) else {
        return;
    };
    st.current_effort_value = None;
    for opt in options {
        let id = opt.get("id").and_then(Value::as_str).unwrap_or("");
        match id {
            "model" => {
                st.current_model_value = opt
                    .get("currentValue")
                    .and_then(Value::as_str)
                    .map(str::to_string);
                let mut pairs = Vec::new();
                if let Some(groups) = opt.get("options").and_then(Value::as_array) {
                    for g in groups {
                        if let Some(inner) = g.get("options").and_then(Value::as_array) {
                            for item in inner {
                                if let Some(val_str) = item.get("value").and_then(Value::as_str) {
                                    let model_id = extract_model_id_from_value(val_str);
                                    pairs.push((val_str.to_string(), model_id));
                                }
                            }
                        } else if let Some(val_str) = g.get("value").and_then(Value::as_str) {
                            let model_id = extract_model_id_from_value(val_str);
                            pairs.push((val_str.to_string(), model_id));
                        }
                    }
                }
                st.model_options = pairs;
            }
            "reasoning_effort" => {
                st.current_effort_value = opt
                    .get("currentValue")
                    .and_then(Value::as_str)
                    .map(str::to_string);
            }
            _ => {}
        }
    }
}

fn extract_model_id_from_value(val_str: &str) -> String {
    if let Ok(Value::Array(arr)) = serde_json::from_str::<Value>(val_str) {
        if let Some(m) = arr.get(1).and_then(Value::as_str) {
            return m.to_string();
        }
    }
    val_str.to_string()
}

fn compute_config_updates(
    st: &DshSessionShared,
    requested_model: &str,
    requested_effort: Option<&str>,
) -> Vec<(String, String)> {
    let mut updates = Vec::new();
    let trimmed_model = requested_model.trim();
    if !trimmed_model.is_empty() {
        let bare = trimmed_model.strip_prefix("kenari/").unwrap_or(trimmed_model);
        let kenari = json!(["kenari", bare]).to_string();
        let target = st
            .model_options
            .iter()
            .find(|(val, _)| val == &kenari || val == trimmed_model)
            .or_else(|| st.model_options.iter().find(|(_, mid)| mid == trimmed_model))
            .map(|(val, _)| val.clone())
            .unwrap_or(kenari);
        if st.current_model_value.as_deref() != Some(target.as_str()) {
            updates.push(("model".into(), target));
        }
    }

    // Model selection can reset effort and change the available levels.
    if let Some(eff) = requested_effort {
        if !updates.is_empty() || st.current_effort_value.as_deref() != Some(eff) {
            updates.push(("reasoning_effort".to_string(), eff.to_string()));
        }
    }

    updates
}

fn next_action_after_session(st: &mut DshSessionShared, sid: &str, cwd_str: &str) -> Value {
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
                harness: "dsh".to_string(),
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
        let id = st.alloc_rpc_id();
        st.pending_rpc.insert(
            id,
            PendingRpcKind::SetConfig {
                config_id: config_id.clone(),
                value: value.clone(),
            },
        );
        return json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "session/set_config_option",
            "params": {
                "sessionId": sid,
                "configId": config_id,
                "value": value
            }
        });
    }

    let prompt_text = st
        .active_turn
        .as_ref()
        .map(|t| t.prompt.clone())
        .unwrap_or_default();
    let id = st.alloc_rpc_id();
    st.pending_rpc.insert(id, PendingRpcKind::Prompt);
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": "session/prompt",
        "params": {
            "sessionId": sid,
            "prompt": [
                {
                    "type": "text",
                    "text": prompt_text
                }
            ]
        }
    })
}

fn handle_incoming_message(sess: &DshAcpSession, cwd_str: &str, val: &Value) {
    // 1. Server -> client notification or request
    if let Some(method) = val.get("method").and_then(Value::as_str) {
        match method {
            "session/update" => {
                let Some(update) = val.get("params").and_then(|p| p.get("update")) else {
                    return;
                };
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
                    let pending = DshPendingPermission {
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

    let (kind, next_payload, events_to_emit) = {
        let mut st = sess_lock(sess);
        let Some(kind) = st.pending_rpc.remove(&id_num) else {
            return;
        };

        let mut events = Vec::new();
        let mut next = None;

        match kind {
            PendingRpcKind::Init => {
                if val.get("error").is_some() {
                    let msg = rpc_error_message(val, "dsh acp initialize failed");
                    if let Some(mut turn) = st.active_turn.take() {
                        turn.emitted_error = true;
                        events.push((
                            turn.app,
                            turn.tab_id,
                            turn.run_id,
                            NormalizedEvent::Error { message: msg },
                        ));
                    }
                } else {
                    st.initialized = true;
                    let resume_sid = st
                        .active_turn
                        .as_ref()
                        .and_then(|t| t.resume_sid.clone());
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
                    } else {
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
                    // Stale session id or cwd mismatch — start a fresh session instead.
                    st.session_id = None;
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
                } else {
                    let res = val.get("result").unwrap_or(&Value::Null);
                    let sid = res
                        .get("sessionId")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                        .or_else(|| {
                            st.active_turn
                                .as_ref()
                                .and_then(|t| t.resume_sid.clone())
                        })
                        .unwrap_or_default();
                    st.session_id = Some(sid.clone());
                    parse_config_options(&mut st, res);
                    if let Some(turn) = st.active_turn.as_ref() {
                        let req_model = turn.requested_model.clone();
                        let req_effort = turn.requested_effort.clone();
                        let queue = compute_config_updates(&st, &req_model, req_effort.as_deref());
                        if let Some(turn_mut) = st.active_turn.as_mut() {
                            turn_mut.config_queue = queue;
                        }
                        next = Some(next_action_after_session(&mut st, &sid, cwd_str));
                    }
                }
            }
            PendingRpcKind::NewSession => {
                if val.get("error").is_some() {
                    let msg = rpc_error_message(val, "Failed to create dsh acp session");
                    if let Some(mut turn) = st.active_turn.take() {
                        turn.emitted_error = true;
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
                                    message: "dsh acp returned an empty sessionId.".to_string(),
                                },
                            ));
                            events.push((
                                turn.app,
                                turn.tab_id,
                                turn.run_id,
                                NormalizedEvent::Done,
                            ));
                        }
                    } else {
                        st.session_id = Some(sid.clone());
                        parse_config_options(&mut st, res);
                        if let Some(turn) = st.active_turn.as_ref() {
                            let req_model = turn.requested_model.clone();
                            let req_effort = turn.requested_effort.clone();
                            let queue =
                                compute_config_updates(&st, &req_model, req_effort.as_deref());
                            if let Some(turn_mut) = st.active_turn.as_mut() {
                                turn_mut.config_queue = queue;
                            }
                            next = Some(next_action_after_session(&mut st, &sid, cwd_str));
                        }
                    }
                }
            }
            PendingRpcKind::SetConfig { config_id, value } => {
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
                } else if let Some(sid) = st.session_id.clone() {
                    if st.active_turn.is_some() {
                        next = Some(next_action_after_session(&mut st, &sid, cwd_str));
                    }
                }
            }
            PendingRpcKind::Prompt => {
                st.last_used_at = Instant::now();
                if let Some(mut turn) = st.active_turn.take() {
                    if !turn.cancelled.load(Ordering::SeqCst) {
                        if val.get("error").is_some() {
                            turn.emitted_error = true;
                            let msg = rpc_error_message(val, "dsh acp prompt failed");
                            events.push((
                                turn.app.clone(),
                                turn.tab_id.clone(),
                                turn.run_id.clone(),
                                NormalizedEvent::Error { message: msg },
                            ));
                        }
                        events.push((turn.app, turn.tab_id, turn.run_id, NormalizedEvent::Done));
                    }
                }
            }
        }

        (true, next, events)
    };

    let _ = kind;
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
                .unwrap_or("dsh-tc")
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
                .unwrap_or("dsh-tc")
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
            .map(|stats| vec![NormalizedEvent::Usage { stats }])
            .unwrap_or_default(),
        _ => Vec::new(),
    }
}

fn extract_usage_patch(update: &Value) -> Option<UsagePatch> {
    // dsh-acp emits top-level `used` and `size` on `usage_update` notifications.
    let u = update
        .get("usage")
        .filter(|v| v.is_object())
        .unwrap_or(update);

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

    if input_tokens.is_none()
        && output_tokens.is_none()
        && context_used.is_none()
        && context_limit.is_none()
    {
        return None;
    }

    Some(UsagePatch {
        input_tokens,
        output_tokens,
        context_used,
        context_limit,
        cost_usd: None,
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

fn parse_permission_options(params: &Value) -> Vec<DshPermissionOption> {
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
                    Some(DshPermissionOption { option_id, kind })
                })
                .collect()
        })
        .unwrap_or_default()
}

fn build_permission_response_value(pending: &DshPendingPermission, decision: &str) -> Value {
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
    fn plan_requires_a_read_only_sandbox_and_preset() {
        let config = "
        - id: sandbox
          name: '@deepseek-ai/dsh-sandbox-local'
        - id: fs-sandbox
          name: '@deepseek-ai/dsh-fs-sandbox'
        - id: sandbox-policy
          mode: !!js process.env.DSH_PERMISSION_MODE ?? 'workspace-write'
        - id: permission
          read-only:
            sandbox: read-only";
        assert!(supports_read_only(config));
        assert!(!supports_read_only(&config.replace("mode: !!js", "mode: workspace-write #")));
        assert!(!supports_read_only(&format!("{config}\n  defaultPreset: danger-full-access")));
        assert!(!supports_read_only(&format!("{config}\n- id: fs-sandbox\n  disabled: true")));
    }

    #[test]
    fn parses_top_level_dsh_usage_update() {
        let update = json!({
            "sessionUpdate": "usage_update",
            "used": 12345,
            "size": 1000000
        });
        let patch = extract_usage_patch(&update).expect("expected usage patch");
        assert_eq!(patch.context_used, Some(12345));
        assert_eq!(patch.context_limit, Some(1000000));
    }

    #[test]
    fn detects_empty_yaml_patch() {
        assert!(is_empty_yaml_patch("# comment\n[]\n"));
        assert!(is_empty_yaml_patch("   \n# only comments\n"));
        assert!(!is_empty_yaml_patch("- id: foo\n  config: {}\n"));
    }

    #[test]
    fn matches_model_and_effort_config_options() {
        let mut st = DshSessionShared::new();
        parse_config_options(
            &mut st,
            &json!({
                "configOptions": [
                    {
                        "id": "model",
                        "currentValue": "[\"deepseek-official\",\"deepseek-v4-flash\"]",
                        "options": [
                            {
                                "group": "kenari",
                                "options": [
                                    {
                                        "value": "[\"kenari\",\"deepseek-v4-1-flash-1214\"]",
                                        "name": "DeepSeek V4.1 Flash 1214"
                                    }
                                ]
                            }
                        ]
                    },
                    {
                        "id": "reasoning_effort",
                        "currentValue": "high",
                        "options": [
                            { "value": "low" },
                            { "value": "high" }
                        ]
                    }
                ]
            }),
        );

        let updates = compute_config_updates(&st, "deepseek-v4-1-flash-1214", Some("low"));
        assert_eq!(updates.len(), 2);
        assert_eq!(updates[0].0, "model");
        assert_eq!(updates[0].1, "[\"kenari\",\"deepseek-v4-1-flash-1214\"]");
        assert_eq!(updates[1].0, "reasoning_effort");
        assert_eq!(updates[1].1, "low");

        let same = compute_config_updates(&st, "kenari/deepseek-v4-1-flash-1214", Some("high"));
        assert_eq!(same[0], updates[0]);
        assert_eq!(same[1], ("reasoning_effort".into(), "high".into()));
        parse_config_options(&mut st, &json!({"configOptions": []}));
        assert!(st.current_effort_value.is_none());
    }

    #[test]
    fn overlay_only_applies_to_unmodified_kenari_provider() {
        let original = KENARI_OVERLAY.lines()
            .filter(|line| !line.contains("reasoningEfforts:") && !line.contains("supportsReasoningEffort:"))
            .map(|line| format!("    {line}"))
            .collect::<Vec<_>>().join("\n");
        assert!(needs_kenari_efforts(&format!("- insert:\n{original}")));
        assert!(!needs_kenari_efforts(KENARI_OVERLAY));
        assert!(!needs_kenari_efforts(&original.replace("KENARI_API_KEY", "OTHER_KEY")));
        assert!(!needs_kenari_efforts(&format!("{original}\n            - id: extra")));
    }

    #[test]
    fn effort_change_requires_confirmation() {
        let reply = json!({"result": {"configOptions": [
            {"id": "reasoning_effort", "currentValue": "high"}
        ]}});
        assert!(super::super::acp_config_error(&reply, "reasoning_effort", "high").is_none());
        assert!(super::super::acp_config_error(&reply, "reasoning_effort", "low").is_some());
        assert!(super::super::acp_config_error(&json!({"error":{"message":"invalid"}}), "effort", "low")
            .unwrap().contains("invalid"));
    }

    #[test]
    fn builds_dsh_permission_responses() {
        let pending = DshPendingPermission {
            rpc_id: json!(7),
            options: vec![
                DshPermissionOption {
                    option_id: "allow-once".into(),
                    kind: "allow_once".into(),
                },
                DshPermissionOption {
                    option_id: "reject-once".into(),
                    kind: "reject_once".into(),
                },
            ],
        };
        let allow = build_permission_response_value(&pending, "allow");
        assert_eq!(allow["result"]["outcome"]["optionId"], "allow-once");
        let deny = build_permission_response_value(&pending, "deny");
        assert_eq!(deny["result"]["outcome"]["optionId"], "reject-once");
    }

    #[test]
    fn builds_compact_patch_yaml_and_encodes_spaces() {
        let yaml = build_compact_patch_yaml(Path::new(r"C:\Program Files\Zenith\dsh-compact.mjs"));
        assert!(yaml.contains("id: acp-app-startup"));
        assert!(yaml.contains("id: acp"));
        assert!(yaml.contains("name: 'file:///C:/Program%20Files/Zenith/dsh-compact.mjs'"));
    }

    #[test]
    fn parses_dsh_compact_result_lines() {
        assert!(parse_compact_result_line("plain log output").is_none());
        assert!(parse_compact_result_line(r#"{"type":"other","ok":true}"#).is_none());

        let ok = parse_compact_result_line(
            r#"{"type":"zenith_compact_result","ok":true,"afterTokens":4200,"contextLimit":1000000,"message":"Compacted 8 history items (~12,000 tokens)."}"#,
        )
        .expect("expected ok compact result");
        assert!(ok.ok);
        assert_eq!(ok.message, "Compacted 8 history items (~12,000 tokens).");
        let usage = ok.usage.expect("expected usage patch");
        assert_eq!(usage.context_used, Some(4200));
        assert_eq!(usage.context_limit, Some(1_000_000));

        let err = parse_compact_result_line(
            r#"{"type":"zenith_compact_result","ok":false,"message":"dsh session not found."}"#,
        )
        .expect("expected error compact result");
        assert!(!err.ok);
        assert_eq!(err.message, "dsh session not found.");
    }
}
