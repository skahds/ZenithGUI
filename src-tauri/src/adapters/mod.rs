pub mod agy;
pub mod agy_acp;
pub mod claude;
pub mod codex;
pub mod dsh;
pub mod dsh_acp;
pub mod kenari;
pub mod opencode_acp;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, VecDeque};
use std::env;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct UsagePatch {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub input_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context_used: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context_limit: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cost_usd: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum NormalizedEvent {
    Init {
        #[serde(rename = "sessionId")]
        session_id: String,
        harness: String,
        model: String,
        cwd: String,
    },
    MessageDelta {
        text: String,
    },
    ThinkingDelta {
        text: String,
    },
    MessageDone {
        text: String,
    },
    ToolUse {
        id: String,
        name: String,
        input: Value,
    },
    ToolResult {
        id: String,
        name: String,
        output: String,
        #[serde(rename = "isError", skip_serializing_if = "Option::is_none")]
        is_error: Option<bool>,
    },
    PermissionRequest {
        #[serde(rename = "requestId")]
        request_id: String,
        #[serde(rename = "toolName")]
        tool_name: String,
        input: Value,
        #[serde(skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
    Usage {
        stats: UsagePatch,
    },
    Error {
        message: String,
    },
    Done,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliEventPayload {
    pub tab_id: String,
    pub run_id: String,
    pub event: NormalizedEvent,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessStatus {
    pub harness: String,
    pub available: bool,
    pub path: Option<String>,
    pub note: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelOption {
    pub id: String,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub efforts: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StartRunResult {
    pub run_id: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteControlStatus {
    pub harness: String,
    pub running: bool,
    pub pid: Option<u32>,
    pub last_line: Option<String>,
    pub error: Option<String>,
}

struct RemoteControlEntry {
    pid: u32,
    last_line: Option<String>,
    error: Option<String>,
    stopped: Arc<AtomicBool>,
}

#[derive(Default)]
pub struct RemoteControlManager {
    procs: Arc<Mutex<HashMap<String, RemoteControlEntry>>>,
}

impl RemoteControlManager {
    pub fn statuses(&self) -> Vec<RemoteControlStatus> {
        let guard = self.procs.lock().unwrap_or_else(|e| e.into_inner());
        ["agy", "claude"]
            .iter()
            .map(|h| match guard.get(*h) {
                Some(entry) => RemoteControlStatus {
                    harness: (*h).to_string(),
                    running: !entry.stopped.load(Ordering::SeqCst),
                    pid: if entry.stopped.load(Ordering::SeqCst) {
                        None
                    } else {
                        Some(entry.pid)
                    },
                    last_line: entry.last_line.clone(),
                    error: entry.error.clone(),
                },
                None => RemoteControlStatus {
                    harness: (*h).to_string(),
                    running: false,
                    pid: None,
                    last_line: None,
                    error: None,
                },
            })
            .collect()
    }

    pub fn start(&self, harness: &str, project_path: Option<&str>) -> Result<RemoteControlStatus, String> {
        let args: Vec<String> = match harness {
            "agy" => vec!["remote-control".to_string(), "start".to_string()],
            "claude" => vec!["remote-control".to_string()],
            other => {
                return Err(format!(
                    "Remote control is not supported for harness '{}'.",
                    other
                ))
            }
        };

        let exe = resolve_cli(harness)
            .ok_or_else(|| format!("CLI '{}' not found on PATH or standard install locations.", harness))?;

        let cwd = if let Some(p) = project_path.filter(|s| !s.trim().is_empty()) {
            validate_cwd(p)?
        } else {
            env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
        };

        // Stop any existing remote-control process for this harness first.
        self.stop(harness);

        let mut child = build_command(&exe, &args, &cwd)
            .spawn()
            .map_err(|e| format!("Failed to start '{}' remote control: {}", harness, e))?;

        let pid = child.id();
        let stopped = Arc::new(AtomicBool::new(false));
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();

        {
            let mut guard = self.procs.lock().unwrap_or_else(|e| e.into_inner());
            guard.insert(
                harness.to_string(),
                RemoteControlEntry {
                    pid,
                    last_line: Some(format!("Starting {} remote-control...", harness)),
                    error: None,
                    stopped: Arc::clone(&stopped),
                },
            );
        }

        let procs_stdout = Arc::clone(&self.procs);
        let harness_stdout = harness.to_string();
        if let Some(out_pipe) = stdout {
            thread::spawn(move || {
                let reader = BufReader::new(out_pipe);
                for line in reader.lines().map_while(Result::ok) {
                    let trimmed = line.trim();
                    if !trimmed.is_empty() {
                        let mut guard = procs_stdout.lock().unwrap_or_else(|e| e.into_inner());
                        if let Some(entry) = guard.get_mut(&harness_stdout) {
                            if entry.pid == pid {
                                entry.last_line = Some(trimmed.to_string());
                            }
                        }
                    }
                }
            });
        }

        let procs_stderr = Arc::clone(&self.procs);
        let harness_stderr = harness.to_string();
        if let Some(err_pipe) = stderr {
            thread::spawn(move || {
                let reader = BufReader::new(err_pipe);
                for line in reader.lines().map_while(Result::ok) {
                    let trimmed = line.trim();
                    if !trimmed.is_empty() {
                        let mut guard = procs_stderr.lock().unwrap_or_else(|e| e.into_inner());
                        if let Some(entry) = guard.get_mut(&harness_stderr) {
                            if entry.pid == pid {
                                entry.error = Some(trimmed.to_string());
                            }
                        }
                    }
                }
            });
        }

        let procs_wait = Arc::clone(&self.procs);
        let harness_wait = harness.to_string();
        let stopped_wait = Arc::clone(&stopped);
        thread::spawn(move || {
            let status = child.wait();
            stopped_wait.store(true, Ordering::SeqCst);
            let mut guard = procs_wait.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(entry) = guard.get_mut(&harness_wait) {
                if entry.pid == pid {
                    if let Ok(exit) = status {
                        if !exit.success() && entry.error.is_none() {
                            entry.error = Some(format!("Exited with status {}", exit));
                        }
                    }
                }
            }
        });

        Ok(RemoteControlStatus {
            harness: harness.to_string(),
            running: true,
            pid: Some(pid),
            last_line: Some(format!("Starting {} remote-control...", harness)),
            error: None,
        })
    }

    pub fn stop(&self, harness: &str) -> bool {
        let entry = {
            let guard = self.procs.lock().unwrap_or_else(|e| e.into_inner());
            guard.get(harness).map(|e| (e.pid, Arc::clone(&e.stopped)))
        };
        if let Some((pid, stopped)) = entry {
            let was_running = !stopped.swap(true, Ordering::SeqCst);
            if was_running {
                kill_process_tree(pid);
            }
            if harness == "agy" {
                let _ = run_quick_command("agy", &["remote-control".to_string(), "stop".to_string()]);
            }
            let mut guard = self.procs.lock().unwrap_or_else(|e| e.into_inner());
            guard.remove(harness);
            was_running
        } else {
            false
        }
    }

    pub fn stop_all(&self) {
        let keys: Vec<String> = {
            let guard = self.procs.lock().unwrap_or_else(|e| e.into_inner());
            guard.keys().cloned().collect()
        };
        for key in keys {
            self.stop(&key);
        }
    }
}

struct RunningProcess {
    run_id: String,
    pid: u32,
    cancelled: Arc<AtomicBool>,
    stdin: Option<Arc<Mutex<ChildStdin>>>,
    acp_pending: Option<Arc<Mutex<HashMap<String, agy_acp::AcpPendingPermission>>>>,
}

#[derive(Default)]
pub struct SubprocessManager {
    procs: Mutex<HashMap<String, RunningProcess>>,
}

impl SubprocessManager {
    pub fn cancel(&self, tab_id: &str) -> bool {
        let entry = {
            let guard = self.procs.lock().unwrap_or_else(|e| e.into_inner());
            guard.get(tab_id).map(|p| (p.pid, Arc::clone(&p.cancelled)))
        };
        if let Some((pid, cancelled)) = entry {
            cancelled.store(true, Ordering::SeqCst);
            kill_process_tree(pid);
            true
        } else {
            false
        }
    }

    pub fn send_stdin_line(&self, tab_id: &str, line: &str) -> Result<(), String> {
        let stdin_arc = {
            let guard = self.procs.lock().unwrap_or_else(|e| e.into_inner());
            guard
                .get(tab_id)
                .and_then(|p| p.stdin.as_ref().map(Arc::clone))
        }
        .ok_or_else(|| format!("No active interactive stdin for tab '{}'.", tab_id))?;

        let mut stdin = stdin_arc.lock().unwrap_or_else(|e| e.into_inner());
        stdin
            .write_all(line.as_bytes())
            .and_then(|_| stdin.write_all(b"\n"))
            .and_then(|_| stdin.flush())
            .map_err(|e| format!("Failed to write to CLI stdin: {}", e))
    }

    pub fn close_stdin(&self, tab_id: &str, run_id: &str) {
        let mut guard = self.procs.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(proc_entry) = guard.get_mut(tab_id) {
            if proc_entry.run_id == run_id {
                proc_entry.stdin.take();
            }
        }
    }

    pub fn cancel_all(&self) {
        let entries: Vec<(u32, Arc<AtomicBool>)> = {
            let guard = self.procs.lock().unwrap_or_else(|e| e.into_inner());
            guard
                .values()
                .map(|p| (p.pid, Arc::clone(&p.cancelled)))
                .collect()
        };
        for (pid, cancelled) in entries {
            cancelled.store(true, Ordering::SeqCst);
            kill_process_tree(pid);
        }
    }

    pub fn respond_acp_permission(
        &self,
        tab_id: &str,
        request_id: &str,
        decision: &str,
    ) -> Result<(), String> {
        let (stdin_arc, pending_opt) = {
            let guard = self.procs.lock().unwrap_or_else(|e| e.into_inner());
            let proc_entry = guard
                .get(tab_id)
                .ok_or_else(|| format!("No active interactive session for tab '{}'.", tab_id))?;
            let stdin_arc = proc_entry
                .stdin
                .as_ref()
                .map(Arc::clone)
                .ok_or_else(|| format!("No active interactive stdin for tab '{}'.", tab_id))?;
            let pending_opt = proc_entry.acp_pending.as_ref().and_then(|map| {
                let mut m = map.lock().unwrap_or_else(|e| e.into_inner());
                m.remove(request_id)
            });
            (stdin_arc, pending_opt)
        };

        let pending = pending_opt.ok_or_else(|| {
            format!(
                "No pending agy permission request '{}' for tab '{}'.",
                request_id, tab_id
            )
        })?;
        let line = agy_acp::build_permission_response(&pending, decision);
        let mut stdin = stdin_arc.lock().unwrap_or_else(|e| e.into_inner());
        stdin
            .write_all(line.as_bytes())
            .and_then(|_| stdin.write_all(b"\n"))
            .and_then(|_| stdin.flush())
            .map_err(|e| format!("Failed to write permission response to agy ACP stdin: {}", e))
    }

    fn register(
        &self,
        tab_id: &str,
        run_id: String,
        pid: u32,
        cancelled: Arc<AtomicBool>,
        stdin: Option<Arc<Mutex<ChildStdin>>>,
    ) {
        let displaced = {
            let mut guard = self.procs.lock().unwrap_or_else(|e| e.into_inner());
            guard.insert(
                tab_id.to_string(),
                RunningProcess {
                    run_id,
                    pid,
                    cancelled,
                    stdin,
                    acp_pending: None,
                },
            )
        };
        if let Some(old) = displaced {
            old.cancelled.store(true, Ordering::SeqCst);
            kill_process_tree(old.pid);
        }
    }

    fn register_acp(
        &self,
        tab_id: &str,
        run_id: String,
        pid: u32,
        cancelled: Arc<AtomicBool>,
        stdin: Option<Arc<Mutex<ChildStdin>>>,
        acp_pending: Arc<Mutex<HashMap<String, agy_acp::AcpPendingPermission>>>,
    ) {
        let displaced = {
            let mut guard = self.procs.lock().unwrap_or_else(|e| e.into_inner());
            guard.insert(
                tab_id.to_string(),
                RunningProcess {
                    run_id,
                    pid,
                    cancelled,
                    stdin,
                    acp_pending: Some(acp_pending),
                },
            )
        };
        if let Some(old) = displaced {
            old.cancelled.store(true, Ordering::SeqCst);
            kill_process_tree(old.pid);
        }
    }

    fn unregister_if_match(&self, tab_id: &str, run_id: &str) {
        let mut guard = self.procs.lock().unwrap_or_else(|e| e.into_inner());
        if guard.get(tab_id).map(|p| p.run_id.as_str()) == Some(run_id) {
            guard.remove(tab_id);
        }
    }
}

pub(crate) const MAX_TOOL_OUTPUT_BYTES: usize = 128 * 1024;
pub(crate) const MAX_STDERR_BYTES: usize = 16 * 1024;
const DELTA_FLUSH_INTERVAL: Duration = Duration::from_millis(30);
const DELTA_FLUSH_MAX_BYTES: usize = 8 * 1024;
const NEGATIVE_CLI_CACHE_TTL: Duration = Duration::from_secs(60);
const MODEL_LIST_CACHE_TTL: Duration = Duration::from_secs(600);

pub(crate) fn truncate_tool_output(s: String, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s;
    }
    let notice_reserve = 96;
    if max_bytes <= notice_reserve {
        let mut end = max_bytes;
        while end > 0 && !s.is_char_boundary(end) {
            end -= 1;
        }
        return s[..end].to_string();
    }
    let budget = max_bytes - notice_reserve;
    let head_target = (budget * 3) / 5;
    let tail_target = budget - head_target;

    let mut head_end = head_target.min(s.len());
    while head_end > 0 && !s.is_char_boundary(head_end) {
        head_end -= 1;
    }
    let mut tail_start = s.len().saturating_sub(tail_target);
    while tail_start < s.len() && !s.is_char_boundary(tail_start) {
        tail_start += 1;
    }
    if tail_start <= head_end {
        return s;
    }
    let omitted = tail_start - head_end;
    let mut out = String::with_capacity(head_end + (s.len() - tail_start) + notice_reserve);
    out.push_str(&s[..head_end]);
    out.push_str(&format!("\n\n...[truncated {} bytes]...\n\n", omitted));
    out.push_str(&s[tail_start..]);
    out
}

pub(crate) fn push_stderr_line(
    buf: &mut VecDeque<String>,
    total_bytes: &mut usize,
    line: String,
    max_bytes: usize,
) {
    if line.trim().is_empty() {
        return;
    }
    let line = if line.len() > max_bytes {
        let mut start = line.len() - max_bytes;
        while start < line.len() && !line.is_char_boundary(start) {
            start += 1;
        }
        line[start..].to_string()
    } else {
        line
    };
    *total_bytes += line.len() + 1;
    buf.push_back(line);
    while *total_bytes > max_bytes && buf.len() > 1 {
        if let Some(removed) = buf.pop_front() {
            *total_bytes = total_bytes.saturating_sub(removed.len() + 1);
        }
    }
}

pub(crate) fn drain_stderr_capped(err_pipe: impl std::io::Read) -> String {
    let reader = BufReader::new(err_pipe);
    let mut lines = VecDeque::new();
    let mut total_bytes = 0usize;
    for line in reader.lines().map_while(Result::ok) {
        push_stderr_line(&mut lines, &mut total_bytes, line, MAX_STDERR_BYTES);
    }
    let mut out = String::with_capacity(total_bytes);
    for (i, line) in lines.into_iter().enumerate() {
        if i > 0 {
            out.push('\n');
        }
        out.push_str(&line);
    }
    out
}

#[derive(PartialEq, Eq)]
enum DeltaKind {
    Message,
    Thinking,
}

struct BufferedDelta {
    app: AppHandle,
    tab_id: String,
    run_id: String,
    kind: DeltaKind,
    text: String,
    first_at: Instant,
}

struct DeltaBatcher {
    pending: HashMap<(String, String), BufferedDelta>,
    flusher_started: bool,
}

fn delta_batcher() -> &'static (Mutex<DeltaBatcher>, Condvar) {
    static BATCHER: OnceLock<(Mutex<DeltaBatcher>, Condvar)> = OnceLock::new();
    BATCHER.get_or_init(|| {
        (
            Mutex::new(DeltaBatcher {
                pending: HashMap::new(),
                flusher_started: false,
            }),
            Condvar::new(),
        )
    })
}

fn spawn_delta_flusher() {
    thread::spawn(|| {
        let (lock, cvar) = delta_batcher();
        loop {
            let mut ready = Vec::new();
            {
                let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
                while guard.pending.is_empty() {
                    guard = cvar.wait(guard).unwrap_or_else(|e| e.into_inner());
                }
                let now = Instant::now();
                let earliest = guard
                    .pending
                    .values()
                    .map(|b| b.first_at + DELTA_FLUSH_INTERVAL)
                    .min();
                if let Some(deadline) = earliest {
                    if deadline > now {
                        let wait_dur = deadline - now;
                        let (g, _) = cvar
                            .wait_timeout(guard, wait_dur)
                            .unwrap_or_else(|e| e.into_inner());
                        guard = g;
                    }
                }
                let now = Instant::now();
                let expired_keys: Vec<(String, String)> = guard
                    .pending
                    .iter()
                    .filter(|(_, b)| now.duration_since(b.first_at) >= DELTA_FLUSH_INTERVAL)
                    .map(|(k, _)| k.clone())
                    .collect();
                for k in expired_keys {
                    if let Some(entry) = guard.pending.remove(&k) {
                        ready.push(entry);
                    }
                }
            }
            for entry in ready {
                flush_buffered_delta(entry);
            }
        }
    });
}

fn flush_buffered_delta(entry: BufferedDelta) {
    if entry.text.is_empty() {
        return;
    }
    let event = match entry.kind {
        DeltaKind::Message => NormalizedEvent::MessageDelta { text: entry.text },
        DeltaKind::Thinking => NormalizedEvent::ThinkingDelta { text: entry.text },
    };
    emit_event_immediate(&entry.app, &entry.tab_id, &entry.run_id, event);
}

fn emit_event_immediate(app: &AppHandle, tab_id: &str, run_id: &str, mut event: NormalizedEvent) {
    use tauri::Manager;
    if let NormalizedEvent::ToolResult { ref mut output, .. } = event {
        if output.len() > MAX_TOOL_OUTPUT_BYTES {
            let owned = std::mem::take(output);
            *output = truncate_tool_output(owned, MAX_TOOL_OUTPUT_BYTES);
        }
    }
    let payload = CliEventPayload {
        tab_id: tab_id.to_string(),
        run_id: run_id.to_string(),
        event,
    };
    if let Some(ms) = app.try_state::<crate::mobile_server::MobileServerManager>() {
        if ms.has_sse_clients() {
            if let Ok(json_str) = serde_json::to_string(&payload) {
                ms.broadcast_raw_event("cli-event", &json_str);
            }
        }
    }
    let _ = app.emit("cli-event", payload);
}

pub fn emit_event(app: &AppHandle, tab_id: &str, run_id: &str, event: NormalizedEvent) {
    let (kind, text) = match event {
        NormalizedEvent::MessageDelta { text } => (DeltaKind::Message, text),
        NormalizedEvent::ThinkingDelta { text } => (DeltaKind::Thinking, text),
        other => {
            // Preserve strict per-(tab_id, run_id) ordering by flushing any buffered delta first.
            let pending = {
                let (lock, _) = delta_batcher();
                let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
                if guard.pending.is_empty() {
                    None
                } else {
                    guard.pending.remove(&(tab_id.to_string(), run_id.to_string()))
                }
            };
            if let Some(entry) = pending {
                flush_buffered_delta(entry);
            }
            emit_event_immediate(app, tab_id, run_id, other);
            return;
        }
    };

    if text.is_empty() {
        return;
    }

    let key = (tab_id.to_string(), run_id.to_string());
    let mut to_flush: Vec<BufferedDelta> = Vec::new();
    let mut should_notify = false;
    let mut should_spawn = false;

    {
        let (lock, _) = delta_batcher();
        let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut handled_existing = false;
        if let Some(existing) = guard.pending.get_mut(&key) {
            if existing.kind == kind {
                handled_existing = true;
                existing.text.push_str(&text);
                if existing.text.len() >= DELTA_FLUSH_MAX_BYTES {
                    if let Some(entry) = guard.pending.remove(&key) {
                        to_flush.push(entry);
                    }
                }
            }
        }
        if !handled_existing {
            if let Some(prev) = guard.pending.remove(&key) {
                to_flush.push(prev);
            }
            if text.len() >= DELTA_FLUSH_MAX_BYTES {
                to_flush.push(BufferedDelta {
                    app: app.clone(),
                    tab_id: key.0,
                    run_id: key.1,
                    kind,
                    text,
                    first_at: Instant::now(),
                });
            } else {
                guard.pending.insert(
                    key,
                    BufferedDelta {
                        app: app.clone(),
                        tab_id: tab_id.to_string(),
                        run_id: run_id.to_string(),
                        kind,
                        text,
                        first_at: Instant::now(),
                    },
                );
                should_notify = true;
                if !guard.flusher_started {
                    guard.flusher_started = true;
                    should_spawn = true;
                }
            }
        }
    }

    if should_spawn {
        spawn_delta_flusher();
    }
    if should_notify {
        let (_, cvar) = delta_batcher();
        cvar.notify_one();
    }
    for entry in to_flush {
        flush_buffered_delta(entry);
    }
}

fn cli_path_cache() -> &'static Mutex<HashMap<String, PathBuf>> {
    static CACHE: OnceLock<Mutex<HashMap<String, PathBuf>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn cli_miss_cache() -> &'static Mutex<HashMap<String, Instant>> {
    static CACHE: OnceLock<Mutex<HashMap<String, Instant>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

pub fn resolve_cli(binary: &str) -> Option<PathBuf> {
    if let Ok(guard) = cli_path_cache().lock() {
        if let Some(cached) = guard.get(binary) {
            if cached.is_file() {
                return Some(cached.clone());
            }
        }
    }
    if let Ok(guard) = cli_miss_cache().lock() {
        if let Some(missed_at) = guard.get(binary) {
            if missed_at.elapsed() < NEGATIVE_CLI_CACHE_TTL {
                return None;
            }
        }
    }

    let found = resolve_cli_uncached(binary);
    #[cfg(windows)]
    let found = found.map(|path| {
        if binary == "codex" && is_batch_file(&path) {
            codex::npm_executable(&path).unwrap_or(path)
        } else {
            path
        }
    });
    if let Some(ref path) = found {
        if let Ok(mut guard) = cli_path_cache().lock() {
            guard.insert(binary.to_string(), path.clone());
        }
        if let Ok(mut guard) = cli_miss_cache().lock() {
            guard.remove(binary);
        }
    } else if let Ok(mut guard) = cli_miss_cache().lock() {
        guard.insert(binary.to_string(), Instant::now());
    }
    found
}

fn resolve_cli_uncached(binary: &str) -> Option<PathBuf> {
    let candidates: Vec<String> = if cfg!(windows) {
        vec![
            format!("{binary}.exe"),
            format!("{binary}.cmd"),
            format!("{binary}.bat"),
            binary.to_string(),
        ]
    } else {
        vec![binary.to_string()]
    };

    // 1. Search PATH
    if let Some(path_var) = env::var_os("PATH") {
        for dir in env::split_paths(&path_var) {
            for name in &candidates {
                let full = dir.join(name);
                if full.is_file() {
                    return Some(full);
                }
            }
        }
    }

    // 2. Check common Windows install directories (handles GUI launches with minimal PATH)
    let mut extra_dirs: Vec<PathBuf> = Vec::new();
    if cfg!(windows) {
        match binary {
            "agy" => {
                if let Ok(local) = env::var("LOCALAPPDATA") {
                    extra_dirs.push(PathBuf::from(local).join("agy").join("bin"));
                }
                if let Ok(home) = env::var("USERPROFILE") {
                    extra_dirs.push(PathBuf::from(home).join(".local").join("bin"));
                }
            }
            "claude" => {
                if let Ok(appdata) = env::var("APPDATA") {
                    extra_dirs.push(PathBuf::from(appdata).join("npm"));
                }
                if let Ok(home) = env::var("USERPROFILE") {
                    let h = PathBuf::from(home);
                    extra_dirs.push(h.join(".local").join("bin"));
                    extra_dirs.push(h.join(".claude").join("local"));
                }
            }
            "codex" => {
                extra_dirs.push(PathBuf::from(r"D:\dev\npm-global"));
                if let Ok(appdata) = env::var("APPDATA") {
                    extra_dirs.push(PathBuf::from(appdata).join("npm"));
                }
            }
            "dsh" => {
                extra_dirs.push(PathBuf::from(r"D:\tools\npm-global"));
                if let Ok(appdata) = env::var("APPDATA") {
                    extra_dirs.push(PathBuf::from(appdata).join("npm"));
                }
            }
            "opencode" => {
                extra_dirs.push(PathBuf::from(r"D:\dev\npm-global"));
                if let Ok(appdata) = env::var("APPDATA") {
                    extra_dirs.push(PathBuf::from(appdata).join("npm"));
                }
            }
            _ => {}
        }
    } else if let Ok(home) = env::var("HOME") {
        let h = PathBuf::from(home);
        extra_dirs.push(h.join(".local").join("bin"));
        extra_dirs.push(h.join(".npm-global").join("bin"));
        extra_dirs.push(PathBuf::from("/usr/local/bin"));
    }

    for dir in extra_dirs {
        for name in &candidates {
            let full = dir.join(name);
            if full.is_file() {
                return Some(full);
            }
        }
    }

    None
}

fn is_batch_file(exe: &Path) -> bool {
    cfg!(windows) && exe.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("cmd") || ext.eq_ignore_ascii_case("bat"))
}

pub fn build_command(exe: &Path, args: &[String], cwd: &Path) -> Command {
    let mut cmd = if is_batch_file(exe) {
        let mut c = Command::new("cmd.exe");
        c.arg("/D").arg("/C").arg(exe).args(args);
        c
    } else {
        let mut c = Command::new(exe);
        c.args(args);
        c
    };

    cmd.current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    cmd
}

pub fn kill_process_tree(pid: u32) {
    #[cfg(windows)]
    {
        let mut cmd = Command::new("taskkill");
        cmd.args(["/PID", &pid.to_string(), "/T", "/F"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW);
        let _ = cmd.status();
    }
    #[cfg(not(windows))]
    {
        let _ = Command::new("kill")
            .args(["-TERM", &pid.to_string()])
            .status();
    }
}

pub fn is_deepseek_model(model: &str) -> bool {
    let m = model.trim().to_ascii_lowercase();
    m.is_empty() || m.starts_with("deepseek") || m.starts_with("kenari/deepseek")
}

// ACP replies with the complete configuration after a change. An accepted
// request can still leave the previous model or effort selected.
fn acp_config_error(reply: &Value, id: &str, requested: &str) -> Option<String> {
    let actual = reply["result"]["configOptions"]
        .as_array()
        .and_then(|options| options.iter().find(|option| option["id"] == id))
        .and_then(|option| option["currentValue"].as_str());
    if reply.get("error").is_none() && actual == Some(requested) {
        return None;
    }
    let detail = reply["error"]["message"]
        .as_str()
        .unwrap_or("The CLI did not confirm this setting for the selected model.");
    Some(format!("Could not set {id} to '{requested}'. {detail}"))
}

/// Decide whether a `dsh` / `opencode` run should execute via `opencode acp`.
/// DeepSeek models use `dsh` when available (falling back to OpenCode), while
/// non-DeepSeek Kenari models route through OpenCode (falling back to `dsh`).
pub fn should_use_opencode(harness: &str, model: &str) -> bool {
    if harness == "opencode" {
        return true;
    }
    if harness != "dsh" {
        return false;
    }
    let has_dsh = resolve_cli("dsh").is_some();
    let has_opencode = resolve_cli("opencode").is_some();
    if is_deepseek_model(model) {
        !has_dsh && has_opencode
    } else {
        has_opencode || !has_dsh
    }
}

/// Drop session IDs that belong to the sibling engine so switching between
/// DeepSeek (`dsh`) and non-DeepSeek (`opencode`, `ses_...`) models in one tab
/// cleanly starts a new session without a failed resume round-trip.
pub fn strip_foreign_session_id(
    session_id: Option<String>,
    use_opencode: bool,
) -> Option<String> {
    session_id.and_then(|sid| {
        let trimmed = sid.trim();
        if trimmed.is_empty() {
            return None;
        }
        let is_oc = opencode_acp::is_opencode_session_id(trimmed);
        if use_opencode == is_oc {
            Some(trimmed.to_string())
        } else {
            None
        }
    })
}

pub fn detect_harnesses() -> Vec<HarnessStatus> {
    let agy_path = resolve_cli("agy");
    let claude_path = resolve_cli("claude");
    let dsh_path = resolve_cli("dsh");
    let opencode_path = resolve_cli("opencode");
    let codex_path = resolve_cli("codex");

    let kenari_available = dsh_path.is_some() || opencode_path.is_some();
    let kenari_path = dsh_path
        .as_ref()
        .or(opencode_path.as_ref())
        .map(|p| p.to_string_lossy().to_string());
    let kenari_note = match (dsh_path.is_some(), opencode_path.is_some()) {
        (true, true) => "Kenari: dsh (DeepSeek) + OpenCode (other models) via ACP".to_string(),
        (true, false) => "DeepSeek Harness (persistent ACP stdio)".to_string(),
        (false, true) => "Kenari via OpenCode (persistent ACP stdio)".to_string(),
        (false, false) => "Install dsh or opencode for Kenari models".to_string(),
    };

    vec![
        HarnessStatus {
            harness: "mock".to_string(),
            available: true,
            path: Some("builtin".to_string()),
            note: "Simulated JSONL stream for offline UI testing".to_string(),
        },
        HarnessStatus {
            harness: "agy".to_string(),
            available: agy_path.is_some(),
            path: agy_path.map(|p| p.to_string_lossy().to_string()),
            note: "Antigravity CLI (stream-json)".to_string(),
        },
        HarnessStatus {
            harness: "claude".to_string(),
            available: claude_path.is_some(),
            path: claude_path.map(|p| p.to_string_lossy().to_string()),
            note: "Claude Code CLI (stream-json)".to_string(),
        },
        HarnessStatus {
            harness: "dsh".to_string(),
            available: kenari_available,
            path: kenari_path,
            note: kenari_note,
        },
        HarnessStatus {
            harness: "opencode".to_string(),
            available: opencode_path.is_some(),
            path: opencode_path.map(|p| p.to_string_lossy().to_string()),
            note: "OpenCode CLI (persistent ACP stdio)".to_string(),
        },
        HarnessStatus {
            harness: "codex".to_string(),
            available: codex_path.is_some(),
            path: codex_path.as_ref().map(|p| p.to_string_lossy().to_string()),
            note: if codex_path.is_some() {
                "OpenAI Codex CLI (exec --json)".to_string()
            } else {
                "Install @openai/codex for Codex models".to_string()
            },
        },
    ]
}

pub fn validate_cwd(project_path: &str) -> Result<PathBuf, String> {
    let trimmed = project_path.trim();
    if trimmed.is_empty() {
        return Err("Project path cannot be empty.".to_string());
    }
    let dir = PathBuf::from(trimmed);
    if !dir.is_absolute() {
        return Err("Project path must be an absolute directory path.".to_string());
    }
    if !dir.is_dir() {
        return Err(format!("Project directory does not exist: {}", trimmed));
    }
    Ok(dir)
}

pub fn spawn_stream_run(
    app: AppHandle,
    tab_id: String,
    run_id: String,
    harness: String,
    model: String,
    project_path: String,
    args: Vec<String>,
    initial_stdin_line: Option<String>,
) -> Result<(), String> {
    let cwd = validate_cwd(&project_path)?;
    let exe = resolve_cli(&harness)
        .ok_or_else(|| format!("CLI '{}' not found on PATH or standard install locations.", harness))?;
    #[cfg(windows)]
    if harness == "codex" && is_batch_file(&exe) {
        codex::validate_batch_args(&args)?;
    }

    // Cancel any existing process on this tab before starting a new one.
    let manager: tauri::State<'_, SubprocessManager> = tauri::Manager::state(&app);
    manager.cancel(&tab_id);

    let deny_permissions = harness == "claude"
        && args.windows(2).any(|w| w == ["--permission-mode", "plan"]);
    let mut cmd = build_command(&exe, &args, &cwd);
    if initial_stdin_line.is_some() {
        cmd.stdin(Stdio::piped());
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to spawn '{}': {}", exe.display(), e))?;

    let stdin_arc = child.stdin.take().and_then(|mut s| {
        if let Some(ref line) = initial_stdin_line {
            let _ = s.write_all(line.as_bytes());
            let _ = s.write_all(b"\n");
            let _ = s.flush();
        }
        // dsh and codex read their one-shot prompt from stdin (`-`) until EOF.
        if harness == "dsh" || harness == "codex" {
            drop(s);
            None
        } else {
            Some(Arc::new(Mutex::new(s)))
        }
    });

    let pid = child.id();
    let cancelled = Arc::new(AtomicBool::new(false));
    manager.register(&tab_id, run_id.clone(), pid, Arc::clone(&cancelled), stdin_arc);

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    let app_clone = app.clone();
    let tab_clone = tab_id.clone();
    let run_clone = run_id.clone();
    let harness_clone = harness.clone();
    let model_clone = model.clone();
    let cwd_str = cwd.to_string_lossy().to_string();
    let cancelled_clone = Arc::clone(&cancelled);

    thread::spawn(move || {
        // Collect stderr in parallel so the child never deadlocks on a full pipe.
        let stderr_handle = stderr.map(|err_pipe| {
            thread::spawn(move || drain_stderr_capped(err_pipe))
        });

        let mut emitted_init = false;
        let mut emitted_error = false;
        let mut agy_state = agy::AgyParseState::new(&model_clone, &cwd_str);
        let mut claude_state = claude::ClaudeParseState::new(&model_clone, &cwd_str);
        let mut codex_state = codex::CodexParseState::new(&model_clone, &cwd_str);
        let mut dsh_state = dsh::DshParseState::new(&model_clone, &cwd_str);

        if let Some(out_pipe) = stdout {
            let reader = BufReader::new(out_pipe);
            for line_res in reader.lines() {
                if cancelled_clone.load(Ordering::SeqCst) {
                    break;
                }
                let line = match line_res {
                    Ok(l) => l,
                    Err(_) => break,
                };
                if line.trim().is_empty() {
                    continue;
                }
                let events = match harness_clone.as_str() {
                    "claude" => claude::parse_line(&line, &mut claude_state),
                    "agy" => agy::parse_line(&line, &mut agy_state),
                    "codex" => codex::parse_line(&line, &mut codex_state),
                    "dsh" => dsh::parse_line(&line, &mut dsh_state),
                    _ => vec![NormalizedEvent::Error {
                        message: format!("Unsupported CLI harness: {}", harness_clone),
                    }],
                };
                for ev in events {
                    if deny_permissions {
                        if let NormalizedEvent::PermissionRequest { request_id, input, .. } = &ev {
                            let manager = tauri::Manager::state::<SubprocessManager>(&app_clone);
                            let reply = claude::build_control_response(request_id, "deny", input);
                            let _ = manager.send_stdin_line(&tab_clone, &reply);
                            continue;
                        }
                    }
                    if matches!(ev, NormalizedEvent::Init { .. }) {
                        emitted_init = true;
                    }
                    if matches!(ev, NormalizedEvent::Error { .. }) {
                        emitted_error = true;
                    }
                    emit_event(&app_clone, &tab_clone, &run_clone, ev);
                }
                if harness_clone == "claude" && claude::is_result_line(&line) {
                    let manager: tauri::State<'_, SubprocessManager> =
                        tauri::Manager::state(&app_clone);
                    manager.close_stdin(&tab_clone, &run_clone);
                }
            }
        }

        let status = child.wait();
        let stderr_text = stderr_handle
            .and_then(|h| h.join().ok())
            .unwrap_or_default();

        let was_cancelled = cancelled_clone.load(Ordering::SeqCst);
        let manager: tauri::State<'_, SubprocessManager> = tauri::Manager::state(&app_clone);
        manager.unregister_if_match(&tab_clone, &run_clone);

        if !was_cancelled {
            if let Ok(exit) = status {
                if !exit.success() && !emitted_error {
                    let msg = if !stderr_text.trim().is_empty() {
                        format!("{} exited ({}):\n{}", harness_clone, exit, stderr_text.trim())
                    } else {
                        format!("{} exited with status {}", harness_clone, exit)
                    };
                    emit_event(
                        &app_clone,
                        &tab_clone,
                        &run_clone,
                        NormalizedEvent::Error { message: msg },
                    );
                } else if !emitted_init && !stderr_text.trim().is_empty() && !exit.success() {
                    emit_event(
                        &app_clone,
                        &tab_clone,
                        &run_clone,
                        NormalizedEvent::Error {
                            message: stderr_text.trim().to_string(),
                        },
                    );
                }
            }
            emit_event(&app_clone, &tab_clone, &run_clone, NormalizedEvent::Done);
        }
    });

    Ok(())
}

pub fn run_quick_command_in_dir(
    binary: &str,
    args: &[String],
    cwd: &Path,
) -> Result<String, String> {
    let exe = resolve_cli(binary).ok_or_else(|| format!("CLI '{}' not found.", binary))?;
    let output = build_command(&exe, args, cwd)
        .output()
        .map_err(|e| format!("Failed to run '{}': {}", binary, e))?;

    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    if output.status.success() {
        Ok(if !stdout.is_empty() { stdout } else { stderr })
    } else {
        Err(if !stderr.is_empty() { stderr } else { stdout })
    }
}

pub fn run_quick_command(binary: &str, args: &[String]) -> Result<String, String> {
    let cwd = env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    run_quick_command_in_dir(binary, args, &cwd)
}

fn harness_models_cache() -> &'static Mutex<HashMap<String, (Instant, Vec<ModelOption>)>> {
    static CACHE: OnceLock<Mutex<HashMap<String, (Instant, Vec<ModelOption>)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

pub fn list_harness_models(harness: &str) -> Result<Vec<ModelOption>, String> {
    // `codex::list_models()` caches by `models_cache.json` mtime, so bypass the
    // 10-minute in-memory TTL to pick up auth/plan changes immediately.
    if harness == "codex" {
        return codex::list_models();
    }

    if let Ok(guard) = harness_models_cache().lock() {
        if let Some((at, ref models)) = guard.get(harness) {
            if at.elapsed() < MODEL_LIST_CACHE_TTL {
                return Ok(models.clone());
            }
        }
    }

    let result = match harness {
        "agy" => {
            let output = run_quick_command("agy", &["models".to_string()])?;
            let models = agy::parse_models_output(&output);
            if models.is_empty() {
                Err("No models returned by 'agy models'.".to_string())
            } else {
                Ok(models)
            }
        }
        "claude" => {
            let effort_handle = thread::spawn(|| {
                let out = run_quick_command("claude", &["--help".to_string()]).ok()?;
                let levels = claude::parse_effort_levels(&out);
                if levels.is_empty() {
                    None
                } else {
                    Some(levels)
                }
            });

            let aliases = ["opus", "sonnet", "haiku"];
            let handles: Vec<_> = aliases
                .iter()
                .map(|alias| {
                    let alias_str = (*alias).to_string();
                    thread::spawn(move || {
                        let args = vec![
                            "-p".to_string(),
                            "/model".to_string(),
                            "--output-format".to_string(),
                            "stream-json".to_string(),
                            "--verbose".to_string(),
                            "--model".to_string(),
                            alias_str.clone(),
                        ];
                        let out = run_quick_command("claude", &args).ok()?;
                        let model_id = claude::extract_init_model(&out)?;
                        Some(ModelOption {
                            label: claude::format_model_label(&model_id),
                            id: model_id,
                            efforts: None,
                        })
                    })
                })
                .collect();

            let efforts = effort_handle.join().ok().flatten();
            let mut models = Vec::new();
            for h in handles {
                if let Ok(Some(mut opt)) = h.join() {
                    if !models.iter().any(|m: &ModelOption| m.id == opt.id) {
                        opt.efforts = efforts.clone();
                        models.push(opt);
                    }
                }
            }
            if models.is_empty() {
                Err("No models resolved from 'claude' CLI.".to_string())
            } else {
                Ok(models)
            }
        }
        other => Err(format!(
            "Dynamic model listing is not supported by '{}'.",
            other
        )),
    };

    if let Ok(ref models) = result {
        if let Ok(mut guard) = harness_models_cache().lock() {
            guard.insert(harness.to_string(), (Instant::now(), models.clone()));
        }
    }

    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_deepseek_models_correctly() {
        assert!(is_deepseek_model(""));
        assert!(is_deepseek_model("deepseek-v4-1-flash-1214"));
        assert!(is_deepseek_model("kenari/deepseek-v4-pro"));
        assert!(!is_deepseek_model("qwen4-35b-a3b-uncensored"));
        assert!(!is_deepseek_model("kimi-k3-1-pro-abliterated"));
        assert!(!is_deepseek_model("kenari/glm-5-3"));
    }

    #[test]
    fn strips_foreign_session_ids_when_switching_engines() {
        assert_eq!(
            strip_foreign_session_id(Some("ses_abc123".into()), true).as_deref(),
            Some("ses_abc123")
        );
        assert_eq!(
            strip_foreign_session_id(Some("dsh-uuid-1".into()), true),
            None
        );
        assert_eq!(
            strip_foreign_session_id(Some("ses_abc123".into()), false),
            None
        );
        assert_eq!(
            strip_foreign_session_id(Some("dsh-uuid-1".into()), false).as_deref(),
            Some("dsh-uuid-1")
        );
    }
}
