use crate::adapters::{
    self, claude, RemoteControlManager, SubprocessManager,
};
use crate::{
    compile_time_repo_root, discover_local_projects_impl, ensure_project_dir, git, history,
    load_app_state_unlocked, save_app_state_with_value_unlocked,
    save_clipboard_attachment, state_file_lock, write_state_file_only_unlocked,
};
use flate2::{write::GzEncoder, Compression};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::hash_map::RandomState;
use std::collections::HashMap;
use std::fs;
use std::hash::{BuildHasher, Hasher};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{Ipv4Addr, TcpListener, TcpStream, UdpSocket};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc::{self, SyncSender, TrySendError};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager};

const DEFAULT_PORT: u16 = 4177;
const SSE_CHANNEL_CAPACITY: usize = 256;
const SSE_WRITE_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_MOBILE_FILE_BYTES: u64 = 32 * 1024 * 1024;
const NETWORK_IP_CACHE_TTL: Duration = Duration::from_secs(30);
static NEXT_SSE_CLIENT_ID: AtomicU64 = AtomicU64::new(1);
const IMAGE_EXTS: &[&str] = &[
    "png", "jpg", "jpeg", "webp", "gif", "svg", "bmp", "ico", "avif",
];

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileServerStatus {
    pub running: bool,
    pub port: u16,
    pub token: String,
    pub urls: Vec<String>,
    pub lan_ip: Option<String>,
    pub tailscale_ip: Option<String>,
    pub client_count: usize,
    pub error: Option<String>,
}

struct ServerInner {
    running: bool,
    port: u16,
    token: String,
    error: Option<String>,
    stop_flag: Option<Arc<AtomicBool>>,
    active_theme: Option<Value>,
    live_state: Option<Arc<Value>>,
}

#[derive(Clone)]
pub struct MobileServerManager {
    inner: Arc<Mutex<ServerInner>>,
    running: Arc<AtomicBool>,
    sse_clients: Arc<Mutex<Vec<(u64, SyncSender<Arc<str>>)>>>,
    sse_client_count: Arc<AtomicUsize>,
}

struct SseClientGuard {
    id: u64,
    clients: Arc<Mutex<Vec<(u64, SyncSender<Arc<str>>)>>>,
    count: Arc<AtomicUsize>,
}

impl Drop for SseClientGuard {
    fn drop(&mut self) {
        let mut clients = self.clients.lock().unwrap_or_else(|e| e.into_inner());
        clients.retain(|(cid, _)| *cid != self.id);
        self.count.store(clients.len(), Ordering::Relaxed);
    }
}

impl Default for MobileServerManager {
    fn default() -> Self {
        Self {
            inner: Arc::new(Mutex::new(ServerInner {
                running: false,
                port: DEFAULT_PORT,
                token: String::new(),
                error: None,
                stop_flag: None,
                active_theme: None,
                live_state: None,
            })),
            running: Arc::new(AtomicBool::new(false)),
            sse_clients: Arc::new(Mutex::new(Vec::new())),
            sse_client_count: Arc::new(AtomicUsize::new(0)),
        }
    }
}

fn generate_token() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let pid = std::process::id() as u64;
    let mut parts = Vec::with_capacity(4);
    for i in 0u64..4 {
        let mut h = RandomState::new().build_hasher();
        h.write_u128(nanos);
        h.write_u64(pid);
        h.write_u64(i.wrapping_mul(0x9e37_79b9_7f4a_7c15));
        parts.push(format!("{:08x}", h.finish() as u32));
    }
    parts.join("")
}

fn token_file_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Failed to resolve app data dir: {}", e))?;
    if !dir.exists() {
        fs::create_dir_all(&dir)
            .map_err(|e| format!("Failed to create app data dir: {}", e))?;
    }
    Ok(dir.join("mobile_token.txt"))
}

fn load_or_create_token(app: &AppHandle) -> String {
    if let Ok(path) = token_file_path(app) {
        if let Ok(existing) = fs::read_to_string(&path) {
            let trimmed = existing.trim();
            if trimmed.len() >= 16 && trimmed.chars().all(|c| c.is_ascii_hexdigit()) {
                return trimmed.to_string();
            }
        }
        let fresh = generate_token();
        let _ = fs::write(&path, &fresh);
        return fresh;
    }
    generate_token()
}

fn constant_time_eq(a: &str, b: &str) -> bool {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    if ab.len() != bb.len() || ab.is_empty() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in ab.iter().zip(bb.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn is_tailscale_ip(ip: Ipv4Addr) -> bool {
    let octets = ip.octets();
    // Tailscale uses CGNAT range 100.64.0.0/10
    octets[0] == 100 && (octets[1] >= 64 && octets[1] <= 127)
}

fn detect_network_ips() -> (Option<String>, Option<String>) {
    let mut lan_ip: Option<String> = None;
    let mut tailscale_ip: Option<String> = None;

    // Best-effort primary LAN IP via UDP route lookup (no packets sent)
    if let Ok(sock) = UdpSocket::bind("0.0.0.0:0") {
        if sock.connect("1.1.1.1:80").is_ok() {
            if let Ok(addr) = sock.local_addr() {
                if let std::net::IpAddr::V4(v4) = addr.ip() {
                    if !v4.is_loopback() && !v4.is_unspecified() {
                        if is_tailscale_ip(v4) {
                            tailscale_ip = Some(v4.to_string());
                        } else {
                            lan_ip = Some(v4.to_string());
                        }
                    }
                }
            }
        }
    }

    // Also parse Windows `ipconfig` / Unix `ip` or `hostname -I` for Tailscale 100.64.x.x
    if tailscale_ip.is_none() {
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            let mut cmd = std::process::Command::new("ipconfig");
            cmd.creation_flags(0x0800_0000);
            if let Ok(out) = cmd.output() {
                let text = String::from_utf8_lossy(&out.stdout);
                for line in text.lines() {
                    if let Some((_, rest)) = line.split_once(':') {
                        let candidate = rest.trim();
                        if let Ok(ip) = candidate.parse::<Ipv4Addr>() {
                            if is_tailscale_ip(ip) {
                                tailscale_ip = Some(ip.to_string());
                            } else if lan_ip.is_none() && ip.is_private() {
                                lan_ip = Some(ip.to_string());
                            }
                        }
                    }
                }
            }
        }
        #[cfg(not(windows))]
        {
            if let Ok(out) = std::process::Command::new("hostname").arg("-I").output() {
                let text = String::from_utf8_lossy(&out.stdout);
                for tok in text.split_whitespace() {
                    if let Ok(ip) = tok.parse::<Ipv4Addr>() {
                        if is_tailscale_ip(ip) {
                            tailscale_ip = Some(ip.to_string());
                        } else if lan_ip.is_none() && ip.is_private() {
                            lan_ip = Some(ip.to_string());
                        }
                    }
                }
            }
        }
    }

    (lan_ip, tailscale_ip)
}

fn detect_network_ips_cached() -> (Option<String>, Option<String>) {
    static CACHE: OnceLock<Mutex<Option<(Instant, (Option<String>, Option<String>))>>> =
        OnceLock::new();
    let cache = CACHE.get_or_init(|| Mutex::new(None));
    if let Ok(guard) = cache.lock() {
        if let Some((at, ref ips)) = *guard {
            if at.elapsed() < NETWORK_IP_CACHE_TTL {
                return ips.clone();
            }
        }
    }
    let ips = detect_network_ips();
    if let Ok(mut guard) = cache.lock() {
        *guard = Some((Instant::now(), ips.clone()));
    }
    ips
}

fn build_status(inner: &ServerInner, client_count: usize) -> MobileServerStatus {
    let (lan_ip, tailscale_ip) = if inner.running {
        detect_network_ips_cached()
    } else {
        (None, None)
    };
    let mut urls = Vec::new();
    if inner.running {
        if let Some(ref ts) = tailscale_ip {
            urls.push(format!("http://{}:{}/?mobile=1&token={}", ts, inner.port, inner.token));
        }
        if let Some(ref lan) = lan_ip {
            urls.push(format!("http://{}:{}/?mobile=1&token={}", lan, inner.port, inner.token));
        }
        urls.push(format!("http://127.0.0.1:{}/?mobile=1&token={}", inner.port, inner.token));
    }
    MobileServerStatus {
        running: inner.running,
        port: inner.port,
        token: inner.token.clone(),
        urls,
        lan_ip,
        tailscale_ip,
        client_count,
        error: inner.error.clone(),
    }
}

impl MobileServerManager {
    pub fn is_running(&self) -> bool {
        self.running.load(Ordering::Relaxed)
    }

    pub fn has_sse_clients(&self) -> bool {
        self.sse_client_count.load(Ordering::Relaxed) > 0
    }

    pub fn status(&self, app: &AppHandle) -> MobileServerStatus {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if inner.token.is_empty() {
            inner.token = load_or_create_token(app);
        }
        let clients = self.sse_client_count.load(Ordering::Relaxed);
        build_status(&inner, clients)
    }

    pub fn set_active_theme(&self, palette: Option<Value>) {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.active_theme = palette.clone();
        drop(inner);
        if self.has_sse_clients() {
            self.broadcast_event("theme-updated", &json!({ "palette": palette }));
        }
    }

    pub fn get_active_theme(&self) -> Option<Value> {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .active_theme
            .clone()
    }

    pub fn set_live_state(&self, state: Option<Value>, broadcast: bool) {
        if !self.is_running() {
            return;
        }
        self.set_live_state_arc(state.map(Arc::new), broadcast);
    }

    pub fn set_live_state_arc(&self, state: Option<Arc<Value>>, broadcast: bool) {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if !inner.running {
            return;
        }
        inner.live_state = state.clone();
        drop(inner);
        if broadcast && self.has_sse_clients() {
            if let Some(ref val) = state {
                let mobile_val = state_for_mobile(val);
                self.broadcast_event("state-updated", &mobile_val);
            }
        }
    }

    pub fn patch_live_state_permission(
        &self,
        tab_id: &str,
        request_id: &str,
        decision: &str,
        mapped_status: &str,
        tool_name: Option<&str>,
    ) {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(ref mut state_arc) = inner.live_state {
            patch_state_value_permission(
                Arc::make_mut(state_arc),
                tab_id,
                request_id,
                decision,
                mapped_status,
                tool_name,
            );
        }
    }

    pub fn patch_live_state_cancelled(&self, tab_id: &str) {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let Some(ref mut state_arc) = inner.live_state else {
            return;
        };
        let state_val = Arc::make_mut(state_arc);
        if let Some(tabs) = state_val.get_mut("tabs").and_then(|t| t.as_array_mut()) {
            for t in tabs {
                if tab_id_of(t) == Some(tab_id) {
                    if let Some(obj) = t.as_object_mut() {
                        obj.insert("status".to_string(), json!("idle"));
                    }
                    if let Some(messages) = t.get_mut("messages").and_then(|m| m.as_array_mut()) {
                        for msg in messages {
                            if msg.get("isStreaming").and_then(|v| v.as_bool()) == Some(true) {
                                if let Some(mobj) = msg.as_object_mut() {
                                    mobj.insert("isStreaming".to_string(), json!(false));
                                }
                            }
                            if let Some(tool_calls) =
                                msg.get_mut("toolCalls").and_then(|tc| tc.as_array_mut())
                            {
                                for tc in tool_calls {
                                    if tc.get("status").and_then(|s| s.as_str()) == Some("running")
                                    {
                                        if let Some(tcobj) = tc.as_object_mut() {
                                            tcobj.insert("status".to_string(), json!("done"));
                                            let missing_output = tcobj
                                                .get("output")
                                                .map_or(true, Value::is_null);
                                            if missing_output {
                                                tcobj.insert(
                                                    "output".to_string(),
                                                    json!("(cancelled)"),
                                                );
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    pub fn get_live_state(&self) -> Option<Arc<Value>> {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .live_state
            .clone()
    }

    pub fn regenerate_token(&self, app: &AppHandle) -> MobileServerStatus {
        let fresh = generate_token();
        if let Ok(path) = token_file_path(app) {
            let _ = fs::write(&path, &fresh);
        }
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.token = fresh;
        // Disconnect existing SSE clients so they must re-pair
        let mut clients = self.sse_clients.lock().unwrap_or_else(|e| e.into_inner());
        clients.clear();
        self.sse_client_count.store(0, Ordering::Relaxed);
        build_status(&inner, 0)
    }

    pub fn broadcast_raw_event(&self, event_name: &str, json_str: &str) {
        if !self.has_sse_clients() {
            return;
        }
        let frame: Arc<str> = Arc::from(format!("event: {}\ndata: {}\n\n", event_name, json_str));
        let mut clients = self.sse_clients.lock().unwrap_or_else(|e| e.into_inner());
        clients.retain(|(_, tx)| match tx.try_send(Arc::clone(&frame)) {
            Ok(()) => true,
            Err(TrySendError::Full(_)) | Err(TrySendError::Disconnected(_)) => false,
        });
        self.sse_client_count.store(clients.len(), Ordering::Relaxed);
    }

    pub fn broadcast_event(&self, event_name: &str, data: &Value) {
        if !self.has_sse_clients() {
            return;
        }
        let Ok(json_str) = serde_json::to_string(data) else {
            return;
        };
        self.broadcast_raw_event(event_name, &json_str);
    }

    pub fn start(&self, app: AppHandle, port: Option<u16>) -> Result<MobileServerStatus, String> {
        let target_port = port.unwrap_or(DEFAULT_PORT);
        {
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if inner.token.is_empty() {
                inner.token = load_or_create_token(&app);
            }
            if inner.running {
                let clients = self.sse_client_count.load(Ordering::Relaxed);
                return Ok(build_status(&inner, clients));
            }
            inner.error = None;
        }

        let listener = TcpListener::bind(("0.0.0.0", target_port)).map_err(|e| {
            let msg = format!("Failed to bind mobile server on port {}: {}", target_port, e);
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            inner.error = Some(msg.clone());
            msg
        })?;
        let _ = listener.set_nonblocking(true);

        let stop_flag = Arc::new(AtomicBool::new(false));
        {
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            inner.running = true;
            inner.port = target_port;
            inner.stop_flag = Some(Arc::clone(&stop_flag));
            self.running.store(true, Ordering::Release);
        }

        let manager = self.clone();
        let app_for_thread = app.clone();
        thread::spawn(move || {
            while !stop_flag.load(Ordering::SeqCst) {
                match listener.accept() {
                    Ok((stream, _addr)) => {
                        let _ = stream.set_nonblocking(false);
                        let mgr = manager.clone();
                        let app_clone = app_for_thread.clone();
                        thread::spawn(move || {
                            handle_connection(stream, app_clone, mgr);
                        });
                    }
                    Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(15));
                    }
                    Err(_) => {
                        thread::sleep(Duration::from_millis(100));
                    }
                }
            }
            let mut inner = manager.inner.lock().unwrap_or_else(|e| e.into_inner());
            inner.running = false;
            inner.stop_flag = None;
            inner.live_state = None;
            manager.running.store(false, Ordering::Release);
        });

        Ok(self.status(&app))
    }

    pub fn stop(&self) {
        let stop_flag = {
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            inner.running = false;
            inner.live_state = None;
            self.running.store(false, Ordering::Release);
            inner.stop_flag.take()
        };
        if let Some(flag) = stop_flag {
            flag.store(true, Ordering::SeqCst);
        }
        let mut clients = self.sse_clients.lock().unwrap_or_else(|e| e.into_inner());
        clients.clear();
        self.sse_client_count.store(0, Ordering::Relaxed);
    }
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(h), Some(l)) = (
                (bytes[i + 1] as char).to_digit(16),
                (bytes[i + 2] as char).to_digit(16),
            ) {
                out.push(((h << 4) | l) as u8);
                i += 3;
                continue;
            }
        } else if bytes[i] == b'+' {
            out.push(b' ');
            i += 1;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

fn parse_query(qs: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for pair in qs.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        map.insert(percent_decode(k), percent_decode(v));
    }
    map
}

fn mime_for_path(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("html") => "text/html; charset=utf-8",
        Some("js") | Some("mjs") => "application/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("json") => "application/json; charset=utf-8",
        Some("webmanifest") => "application/manifest+json; charset=utf-8",
        Some("png") => "image/png",
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        Some("gif") => "image/gif",
        Some("svg") => "image/svg+xml",
        Some("bmp") => "image/bmp",
        Some("ico") => "image/x-icon",
        Some("avif") => "image/avif",
        Some("woff2") => "font/woff2",
        Some("woff") => "font/woff",
        _ => "application/octet-stream",
    }
}

fn find_dist_dir(app: &AppHandle) -> Option<PathBuf> {
    if let Some(root) = compile_time_repo_root() {
        let d = root.join("dist");
        if d.join("index.html").is_file() {
            return Some(d);
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let d = dir.join("dist");
            if d.join("index.html").is_file() {
                return Some(d);
            }
        }
    }
    if let Ok(res) = app.path().resource_dir() {
        let d = res.join("dist");
        if d.join("index.html").is_file() {
            return Some(d);
        }
    }
    None
}

fn write_response_with_cache(
    stream: &mut TcpStream,
    status: &str,
    content_type: &str,
    cache_control: &str,
    body: &[u8],
    gzip: bool,
) {
    let compressed = if gzip && body.len() >= 1024 {
        let mut encoder = GzEncoder::new(Vec::new(), Compression::fast());
        encoder.write_all(body).and_then(|_| encoder.finish()).ok()
            .filter(|bytes| bytes.len() < body.len())
    } else {
        None
    };
    let encoding = if compressed.is_some() { "Content-Encoding: gzip\r\n" } else { "" };
    let body = compressed.as_deref().unwrap_or(body);
    let header = format!(
        "HTTP/1.1 {}\r\nContent-Type: {}\r\n{encoding}Vary: Accept-Encoding\r\nContent-Length: {}\r\nCache-Control: {}\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Headers: Authorization, Content-Type\r\nAccess-Control-Allow-Methods: GET, POST, OPTIONS\r\nConnection: close\r\n\r\n",
        status,
        content_type,
        body.len(),
        cache_control
    );
    let _ = stream.write_all(header.as_bytes());
    let _ = stream.write_all(body);
    let _ = stream.flush();
}

fn write_response(stream: &mut TcpStream, status: &str, content_type: &str, body: &[u8]) {
    write_response_with_cache(stream, status, content_type, "no-store", body, false);
}

fn write_json(stream: &mut TcpStream, status: &str, value: &Value) {
    let body = serde_json::to_vec(value).unwrap_or_else(|_| b"{}".to_vec());
    write_response(stream, status, "application/json; charset=utf-8", &body);
}

fn write_error(stream: &mut TcpStream, status: &str, message: &str) {
    write_json(stream, status, &json!({ "error": message }));
}

fn write_mobile_snapshot(stream: &mut TcpStream, state: &Value, gzip: bool) {
    let mobile = state_for_mobile(state);
    if gzip {
        let mut encoder = GzEncoder::new(Vec::new(), Compression::fast());
        if serde_json::to_writer(&mut encoder, &mobile).is_ok() {
            if let Ok(body) = encoder.finish() {
                let header = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Encoding: gzip\r\nContent-Length: {}\r\nCache-Control: no-store\r\nAccess-Control-Allow-Origin: *\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = stream.write_all(header.as_bytes());
                let _ = stream.write_all(&body);
                return;
            }
        }
    }
    write_json(stream, "200 OK", &mobile);
}

fn handle_sse(mut stream: TcpStream, manager: MobileServerManager, gzip: bool) {
    let _ = stream.set_write_timeout(Some(SSE_WRITE_TIMEOUT));
    let encoding = if gzip { "Content-Encoding: gzip\r\n" } else { "" };
    let header = format!("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n{encoding}Cache-Control: no-cache\r\nConnection: close\r\nAccess-Control-Allow-Origin: *\r\nX-Accel-Buffering: no\r\n\r\n");
    if stream.write_all(header.as_bytes()).is_err() {
        return;
    }
    // Flush each event so the browser can deliver deltas immediately.
    let mut stream: Box<dyn Write> = if gzip {
        Box::new(GzEncoder::new(stream, Compression::fast()))
    } else {
        Box::new(stream)
    };

    let client_id = NEXT_SSE_CLIENT_ID.fetch_add(1, Ordering::Relaxed);
    let (tx, rx) = mpsc::sync_channel::<Arc<str>>(SSE_CHANNEL_CAPACITY);
    {
        let mut clients = manager.sse_clients.lock().unwrap_or_else(|e| e.into_inner());
        clients.push((client_id, tx));
        manager.sse_client_count.store(clients.len(), Ordering::Relaxed);
    }
    let _guard = SseClientGuard {
        id: client_id,
        clients: Arc::clone(&manager.sse_clients),
        count: Arc::clone(&manager.sse_client_count),
    };

    if stream.write_all(b": connected\n\n").is_err() || stream.flush().is_err() {
        return;
    }
    loop {
        match rx.recv_timeout(Duration::from_secs(15)) {
            Ok(frame) => {
                if stream.write_all(frame.as_bytes()).is_err() || stream.flush().is_err() {
                    break;
                }
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                if stream.write_all(b"event: heartbeat\ndata: {}\n\n").is_err()
                    || stream.flush().is_err()
                {
                    break;
                }
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }
}

fn handle_connection(stream: TcpStream, app: AppHandle, manager: MobileServerManager) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(30)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(30)));

    let mut reader = BufReader::new(match stream.try_clone() {
        Ok(s) => s,
        Err(_) => return,
    });
    let mut out = stream;

    let mut request_line = String::new();
    if reader.read_line(&mut request_line).unwrap_or(0) == 0 {
        return;
    }
    let parts: Vec<&str> = request_line.split_whitespace().collect();
    if parts.len() < 2 {
        write_error(&mut out, "400 Bad Request", "Malformed request line");
        return;
    }
    let method = parts[0].to_string();
    let raw_target = parts[1].to_string();
    let (path, qs) = raw_target.split_once('?').unwrap_or((&raw_target, ""));
    let path = path.to_string();
    let query = parse_query(qs);

    let mut headers: HashMap<String, String> = HashMap::new();
    loop {
        let mut line = String::new();
        match reader.read_line(&mut line) {
            Ok(0) => break,
            Ok(_) => {
                let trimmed = line.trim_end_matches(&['\r', '\n'][..]);
                if trimmed.is_empty() {
                    break;
                }
                if let Some((k, v)) = trimmed.split_once(':') {
                    headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
                }
            }
            Err(_) => return,
        }
    }

    if method == "OPTIONS" {
        write_response(&mut out, "204 No Content", "text/plain", b"");
        return;
    }

    // Authenticate /api/* requests BEFORE reading or allocating the request body
    if path.starts_with("/api/") {
        let expected_token = {
            let inner = manager.inner.lock().unwrap_or_else(|e| e.into_inner());
            inner.token.clone()
        };
        let provided = headers
            .get("authorization")
            .and_then(|v| v.strip_prefix("Bearer ").or_else(|| v.strip_prefix("bearer ")))
            .map(str::trim)
            .or_else(|| query.get("token").map(String::as_str))
            .unwrap_or("");

        if !constant_time_eq(&expected_token, provided) {
            write_error(&mut out, "401 Unauthorized", "Invalid or missing pairing token");
            return;
        }
    }

    let content_length: usize = headers
        .get("content-length")
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);
    // Cap body at 25 MB (plenty for state JSON + image uploads)
    if content_length > 25 * 1024 * 1024 {
        write_error(&mut out, "413 Payload Too Large", "Request body too large");
        return;
    }
    let mut body = vec![0u8; content_length];
    if content_length > 0 && reader.read_exact(&mut body).is_err() {
        write_error(&mut out, "400 Bad Request", "Failed to read request body");
        return;
    }

    let gzip = headers.get("accept-encoding").is_some_and(|enc| {
        enc.split(',').any(|item| item.trim().eq_ignore_ascii_case("gzip"))
    });
    // Authenticated API routes (token already verified above)
    if path.starts_with("/api/") {
        handle_api(&mut out, &method, &path, &query, &body, &app, &manager, gzip);
        return;
    }

    // Dynamic PWA manifest (public, no secrets)
    if path == "/manifest.webmanifest" {
        let manifest = json!({
            "name": "ZenithGUI Mobile",
            "short_name": "ZenithGUI",
            "start_url": "/?mobile=1",
            "display": "standalone",
            "background_color": "#1e1f1c",
            "theme_color": "#1e1f1c",
            "orientation": "portrait-primary",
            "icons": [
                {
                    "src": "/icon.png",
                    "sizes": "512x512",
                    "type": "image/png",
                    "purpose": "any maskable"
                }
            ]
        });
        write_response(
            &mut out,
            "200 OK",
            "application/manifest+json; charset=utf-8",
            manifest.to_string().as_bytes(),
        );
        return;
    }

    // Serve service worker directly with proper MIME and scope header
    if path == "/sw.js" {
        let candidates = [
            find_dist_dir(&app).map(|d| d.join("sw.js")),
            compile_time_repo_root().map(|r| r.join("public").join("sw.js")),
        ];
        for cand in candidates.into_iter().flatten() {
            if cand.is_file() {
                if let Ok(bytes) = fs::read(&cand) {
                    write_response(&mut out, "200 OK", "application/javascript; charset=utf-8", &bytes);
                    return;
                }
            }
        }
    }

    // Serve app icon directly (works even if dist/icon.png wasn't rebuilt yet)
    if path == "/icon.png" || path == "/apple-touch-icon.png" || path == "/favicon.ico" {
        let candidates = [
            find_dist_dir(&app).map(|d| d.join("icon.png")),
            compile_time_repo_root().map(|r| r.join("src-tauri").join("icons").join("icon.png")),
            compile_time_repo_root().map(|r| r.join("public").join("icon.png")),
        ];
        for cand in candidates.into_iter().flatten() {
            if cand.is_file() {
                if let Ok(bytes) = fs::read(&cand) {
                    write_response(&mut out, "200 OK", "image/png", &bytes);
                    return;
                }
            }
        }
    }

    // Static assets / SPA fallback
    let Some(dist_dir) = find_dist_dir(&app) else {
        write_error(
            &mut out,
            "503 Service Unavailable",
            "Built frontend (dist/) not found. Run npm run build first.",
        );
        return;
    };

    let rel = path.trim_start_matches('/');
    let mut is_immutable_asset = false;
    let mut file_path = if rel.is_empty() {
        dist_dir.join("index.html")
    } else {
        let candidate = dist_dir.join(rel);
        // Prevent path traversal
        if let (Ok(canon_dist), Ok(canon_cand)) = (dist_dir.canonicalize(), candidate.canonicalize()) {
            if canon_cand.starts_with(&canon_dist) && canon_cand.is_file() {
                if path.starts_with("/assets/") {
                    is_immutable_asset = true;
                }
                canon_cand
            } else {
                dist_dir.join("index.html")
            }
        } else {
            dist_dir.join("index.html")
        }
    };

    if !file_path.is_file() {
        file_path = dist_dir.join("index.html");
        is_immutable_asset = false;
    }

    let cache_control = if is_immutable_asset {
        "public, max-age=31536000, immutable"
    } else {
        "no-store"
    };

    match fs::read(&file_path) {
        Ok(bytes) => {
            write_response_with_cache(
                &mut out,
                "200 OK",
                mime_for_path(&file_path),
                cache_control,
                &bytes,
                gzip && matches!(file_path.extension().and_then(|s| s.to_str()),
                    Some("js" | "mjs" | "css" | "html" | "svg")),
            );
        }
        Err(_) => {
            write_error(&mut out, "404 Not Found", "Asset not found");
        }
    }
}

fn parse_json_body(body: &[u8]) -> Result<Value, String> {
    serde_json::from_slice(body).map_err(|e| format!("Invalid JSON body: {}", e))
}

fn state_for_mobile(state: &Value) -> Value {
    let Some(obj) = state.as_object() else {
        return state.clone();
    };
    let mut out = serde_json::Map::with_capacity(obj.len());
    for (k, v) in obj {
        if k == "closedTabs" {
            continue;
        }
        out.insert(k.clone(), v.clone());
    }
    Value::Object(out)
}

fn tab_id_of(tab: &Value) -> Option<&str> {
    tab.get("id").and_then(|v| v.as_str())
}

fn msg_count_of(tab: &Value) -> usize {
    tab.get("messages")
        .and_then(|v| v.as_array())
        .map(|a| a.len())
        .unwrap_or(0)
}

fn updated_at_of(tab: &Value) -> u64 {
    tab.get("updatedAt")
        .and_then(|v| v.as_u64())
        .or_else(|| tab.get("updatedAt").and_then(|v| v.as_f64()).map(|f| f as u64))
        .unwrap_or(0)
}

fn is_tab_active_run(tab: &Value) -> bool {
    matches!(
        tab.get("status").and_then(|v| v.as_str()),
        Some("running") | Some("compacting")
    )
}

fn collect_resolved_permissions(tab: &Value) -> HashMap<String, String> {
    let mut map = HashMap::new();
    if let Some(messages) = tab.get("messages").and_then(|v| v.as_array()) {
        for msg in messages {
            if let Some(perms) = msg.get("permissionRequests").and_then(|v| v.as_array()) {
                for perm in perms {
                    let Some(req_id) = perm.get("requestId").and_then(|v| v.as_str()) else {
                        continue;
                    };
                    let Some(status) = perm.get("status").and_then(|v| v.as_str()) else {
                        continue;
                    };
                    if status != "pending" {
                        map.insert(req_id.to_string(), status.to_string());
                    }
                }
            }
        }
    }
    map
}

fn apply_resolved_permissions(tab: &mut Value, resolved: &HashMap<String, String>) -> bool {
    if resolved.is_empty() {
        return false;
    }
    let mut changed = false;
    if let Some(messages) = tab.get_mut("messages").and_then(|v| v.as_array_mut()) {
        for msg in messages {
            if let Some(perms) = msg
                .get_mut("permissionRequests")
                .and_then(|v| v.as_array_mut())
            {
                for perm in perms {
                    let req_id = perm
                        .get("requestId")
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    let cur_status = perm
                        .get("status")
                        .and_then(|v| v.as_str())
                        .unwrap_or("pending");
                    if cur_status == "pending" {
                        if let Some(new_status) = resolved.get(req_id) {
                            if let Some(obj) = perm.as_object_mut() {
                                obj.insert("status".to_string(), json!(new_status));
                                changed = true;
                            }
                        }
                    }
                }
            }
        }
    }
    changed
}

fn append_allowed_tool(tab: &mut Value, tool_name: &str) -> bool {
    let name = tool_name.trim();
    if name.is_empty() {
        return false;
    }
    let current = tab
        .get("allowedTools")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let mut parts: Vec<String> = current
        .split([',', '\n'])
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    if parts.iter().any(|p| p == name) {
        return false;
    }
    parts.push(name.to_string());
    if let Some(obj) = tab.as_object_mut() {
        obj.insert("allowedTools".to_string(), json!(parts.join(", ")));
        return true;
    }
    false
}

fn patch_state_value_permission(
    state_val: &mut Value,
    tab_id: &str,
    request_id: &str,
    decision: &str,
    mapped_status: &str,
    tool_name: Option<&str>,
) -> bool {
    let mut resolved = HashMap::new();
    resolved.insert(request_id.to_string(), mapped_status.to_string());
    let mut changed = false;
    if let Some(tabs) = state_val.get_mut("tabs").and_then(|t| t.as_array_mut()) {
        for t in tabs {
            if tab_id_of(t) == Some(tab_id) {
                if apply_resolved_permissions(t, &resolved) {
                    changed = true;
                }
                if decision == "always_allow" {
                    let fallback_tool = if tool_name.is_none() {
                        t.get("messages")
                            .and_then(|m| m.as_array())
                            .into_iter()
                            .flatten()
                            .filter_map(|m| {
                                m.get("permissionRequests").and_then(|p| p.as_array())
                            })
                            .flatten()
                            .find(|p| {
                                p.get("requestId").and_then(|id| id.as_str()) == Some(request_id)
                            })
                            .and_then(|p| p.get("toolName").and_then(|n| n.as_str()))
                            .map(str::to_string)
                    } else {
                        None
                    };
                    if let Some(tn) = tool_name.or(fallback_tool.as_deref()) {
                        if append_allowed_tool(t, tn) {
                            changed = true;
                        }
                    }
                }
            }
        }
    }
    changed
}

fn merge_mobile_metadata(merged: &mut Value, incoming: &Value) {
    if let Some(obj) = merged.as_object_mut() {
        if let Some(mode) = incoming.get("approvalMode") {
            obj.insert("approvalMode".to_string(), mode.clone());
        }
        if let Some(model) = incoming
            .get("model")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
        {
            obj.insert("model".to_string(), json!(model));
        }
        if let Some(effort) = incoming.get("effort") {
            obj.insert("effort".to_string(), effort.clone());
        }
    }
    if let Some(tools) = incoming.get("allowedTools").and_then(|v| v.as_str()) {
        for part in tools.split([',', '\n']) {
            let trimmed = part.trim();
            if !trimmed.is_empty() {
                append_allowed_tool(merged, trimmed);
            }
        }
    }
}

fn context_used_of(tab: &Value) -> u64 {
    tab.get("usage")
        .and_then(|u| u.get("contextUsed"))
        .and_then(|v| {
            v.as_u64()
                .or_else(|| v.as_f64().map(|f| f as u64))
        })
        .unwrap_or(0)
}

fn merge_tab_desktop_priority(current: &Value, incoming: &Value) -> Value {
    if current.get("harness") != incoming.get("harness")
        || current.get("projectId") != incoming.get("projectId")
        || current.get("delegated") == Some(&Value::Bool(true))
    {
        return current.clone();
    }
    let cur_msgs = msg_count_of(current);
    let inc_msgs = msg_count_of(incoming);
    let cur_ts = updated_at_of(current);
    let inc_ts = updated_at_of(incoming);
    let cur_running = is_tab_active_run(current);

    // Prevent stale mobile state from wiping desktop's assistant reply when mobile
    // appended a new user message before receiving desktop's reply.
    if cur_msgs > 0 && inc_msgs > 0 {
        if let (Some(cur_arr), Some(inc_arr)) = (
            current.get("messages").and_then(|v| v.as_array()),
            incoming.get("messages").and_then(|v| v.as_array()),
        ) {
            let cur_ids: std::collections::HashSet<&str> = cur_arr
                .iter()
                .filter_map(|m| m.get("id").and_then(|v| v.as_str()).filter(|s| !s.is_empty()))
                .collect();
            let inc_ids: std::collections::HashSet<&str> = inc_arr
                .iter()
                .filter_map(|m| m.get("id").and_then(|v| v.as_str()).filter(|s| !s.is_empty()))
                .collect();
            let inc_last_is_new_user = inc_arr.last().map_or(false, |m| {
                m.get("role").and_then(|v| v.as_str()) == Some("user")
                    && m.get("id")
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.is_empty())
                        .map_or(false, |id| !cur_ids.contains(id))
            });
            let cur_has_unique_msg = cur_ids.iter().any(|id| !inc_ids.contains(id));
            if inc_last_is_new_user && cur_has_unique_msg {
                let mut merged = current.clone();
                let mut trailing_new_users: Vec<Value> = Vec::new();
                for m in inc_arr.iter().rev() {
                    let is_user = m.get("role").and_then(|v| v.as_str()) == Some("user");
                    let is_new = m
                        .get("id")
                        .and_then(|v| v.as_str())
                        .filter(|s| !s.is_empty())
                        .map_or(false, |id| !cur_ids.contains(id));
                    if is_user && is_new {
                        trailing_new_users.push(m.clone());
                    } else {
                        break;
                    }
                }
                trailing_new_users.reverse();
                if let Some(m_arr) = merged.get_mut("messages").and_then(|v| v.as_array_mut()) {
                    m_arr.extend(trailing_new_users);
                }
                if is_tab_active_run(incoming) {
                    if let (Some(obj), Some(st)) =
                        (merged.as_object_mut(), incoming.get("status"))
                    {
                        obj.insert("status".to_string(), st.clone());
                    }
                }
                if let Some(obj) = merged.as_object_mut() {
                    obj.insert("updatedAt".to_string(), json!(inc_ts.max(cur_ts)));
                }
                let inc_resolved = collect_resolved_permissions(incoming);
                apply_resolved_permissions(&mut merged, &inc_resolved);
                if inc_ts > cur_ts {
                    merge_mobile_metadata(&mut merged, incoming);
                }
                return merged;
            }
        }
    }

    let desktop_wins = cur_msgs > inc_msgs
        || (cur_running && inc_msgs <= cur_msgs)
        || (cur_msgs == inc_msgs && cur_ts >= inc_ts);

    if desktop_wins {
        let mut merged = current.clone();
        let inc_resolved = collect_resolved_permissions(incoming);
        apply_resolved_permissions(&mut merged, &inc_resolved);
        // Preserve newer mobile metadata edits (approvalMode / allowedTools / model / effort)
        // when desktop won only because of message count or active run.
        if inc_ts > cur_ts {
            merge_mobile_metadata(&mut merged, incoming);
        }
        merged
    } else {
        let mut merged = incoming.clone();
        let cur_resolved = collect_resolved_permissions(current);
        apply_resolved_permissions(&mut merged, &cur_resolved);
        let cur_ctx = context_used_of(current);
        let inc_ctx = context_used_of(incoming);
        if let Some(obj) = merged.as_object_mut() {
            if obj
                .get("cliSessionId")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .is_none()
            {
                if let Some(sid) = current
                    .get("cliSessionId")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                {
                    obj.insert("cliSessionId".to_string(), json!(sid));
                }
            }
            if obj.get("decoration").map_or(true, Value::is_null) {
                if let Some(dec) = current.get("decoration") {
                    if !dec.is_null() {
                        obj.insert("decoration".to_string(), dec.clone());
                    }
                }
            }
            if current.get("titleLocked").and_then(|v| v.as_bool()) == Some(true) {
                obj.insert("titleLocked".to_string(), json!(true));
            }
            if cur_ctx > inc_ctx {
                if let Some(usage) = current.get("usage") {
                    obj.insert("usage".to_string(), usage.clone());
                }
            }
        }
        merged
    }
}

// Streaming snapshots omit potentially large desktop-only history. Restore it
// only when a mobile operation is about to persist that snapshot.
fn workspace_for_write(
    mut live: Option<Arc<Value>>,
    load: impl FnOnce() -> Result<Option<String>, String>,
) -> Result<Option<Arc<Value>>, String> {
    if live.as_ref().is_some_and(|state| state.get("closedTabs").is_some()) {
        return Ok(live);
    }
    let Some(raw) = load()? else {
        return Ok(live);
    };
    let mut saved = serde_json::from_str::<Value>(&raw)
        .map_err(|e| format!("Cannot load workspace: {e}"))?;
    let Some(snapshot) = live.as_mut() else {
        return Ok(Some(Arc::new(saved)));
    };
    if let Some(history) = saved.get_mut("closedTabs") {
        Arc::make_mut(snapshot)["closedTabs"] = history.take();
    }
    Ok(live)
}

fn merge_mobile_state_with_desktop(
    current: &Value,
    incoming: &Value,
    explicit_close_tab_id: Option<&str>,
) -> Value {
    let Some(cur_obj) = current.as_object() else {
        return incoming.clone();
    };
    let Some(inc_obj) = incoming.as_object() else {
        return current.clone();
    };

    // Merge projects: desktop projects always take priority; add new projects from mobile
    let mut merged_projects: Vec<Value> = cur_obj
        .get("projects")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let mut project_ids: std::collections::HashSet<String> = merged_projects
        .iter()
        .filter_map(|p| p.get("id").and_then(|v| v.as_str()).map(str::to_string))
        .collect();
    if let Some(inc_projects) = inc_obj.get("projects").and_then(|v| v.as_array()) {
        for p in inc_projects {
            if let Some(id) = p.get("id").and_then(|v| v.as_str()) {
                if project_ids.insert(id.to_string()) {
                    merged_projects.push(p.clone());
                }
            }
        }
    }

    // Index incoming tabs by id
    let mut inc_tabs_by_id: HashMap<String, &Value> = HashMap::new();
    let inc_tabs = inc_obj
        .get("tabs")
        .and_then(|v| v.as_array())
        .map(|v| v.as_slice())
        .unwrap_or(&[]);
    for tab in inc_tabs {
        if let Some(id) = tab_id_of(tab) {
            inc_tabs_by_id.insert(id.to_string(), tab);
        }
    }

    // Keep all current desktop tabs (except an explicitly closed tab from mobile)
    let mut merged_tabs: Vec<Value> = Vec::new();
    let mut seen_tab_ids: std::collections::HashSet<String> = std::collections::HashSet::new();
    if let Some(cur_tabs) = cur_obj.get("tabs").and_then(|v| v.as_array()) {
        for cur_tab in cur_tabs {
            let Some(id) = tab_id_of(cur_tab) else {
                continue;
            };
            if explicit_close_tab_id == Some(id) {
                continue;
            }
            seen_tab_ids.insert(id.to_string());
            if let Some(inc_tab) = inc_tabs_by_id.get(id) {
                merged_tabs.push(merge_tab_desktop_priority(cur_tab, inc_tab));
            } else {
                merged_tabs.push(cur_tab.clone());
            }
        }
    }

    // Append genuinely new tabs created on mobile
    for inc_tab in inc_tabs {
        if let Some(id) = tab_id_of(inc_tab) {
            if explicit_close_tab_id == Some(id) {
                continue;
            }
            if seen_tab_ids.insert(id.to_string()) {
                merged_tabs.push(inc_tab.clone());
            }
        }
    }

    // Preserve desktop activeTabId if it still exists
    let cur_active = cur_obj.get("activeTabId").and_then(|v| v.as_str());
    let inc_active = inc_obj.get("activeTabId").and_then(|v| v.as_str());
    let resolved_active = cur_active
        .filter(|id| seen_tab_ids.contains(*id))
        .or_else(|| inc_active.filter(|id| seen_tab_ids.contains(*id)))
        .or_else(|| merged_tabs.first().and_then(tab_id_of))
        .map(|s| json!(s))
        .unwrap_or(Value::Null);

    // The merged arrays above already own their contents.
    let mut out: serde_json::Map<String, Value> = cur_obj.iter()
        .filter(|(key, _)| !matches!(key.as_str(), "projects" | "tabs"))
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect();
    out.insert("version".to_string(), cur_obj.get("version").cloned().unwrap_or(json!(1)));
    out.insert("projects".to_string(), Value::Array(merged_projects));
    out.insert("tabs".to_string(), Value::Array(merged_tabs));
    out.insert("activeTabId".to_string(), resolved_active);
    if !out.contains_key("closedTabs") {
        if let Some(v) = inc_obj.get("closedTabs") {
            out.insert("closedTabs".to_string(), v.clone());
        }
    }
    if !out.contains_key("lastSelection") {
        if let Some(v) = inc_obj.get("lastSelection") {
            out.insert("lastSelection".to_string(), v.clone());
        }
    }
    if !out.contains_key("lastApprovalMode") {
        if let Some(v) = inc_obj.get("lastApprovalMode") {
            out.insert("lastApprovalMode".to_string(), v.clone());
        }
    }
    Value::Object(out)
}

fn handle_api(
    out: &mut TcpStream,
    method: &str,
    path: &str,
    query: &HashMap<String, String>,
    body: &[u8],
    app: &AppHandle,
    manager: &MobileServerManager,
    gzip: bool,
) {
    match (method, path) {
        ("GET", "/api/ping") => {
            write_json(out, "200 OK", &json!({ "ok": true }));
        }
        ("GET", "/api/events") => {
            if let Ok(cloned) = out.try_clone() {
                let _ = cloned.set_write_timeout(Some(SSE_WRITE_TIMEOUT));
                handle_sse(cloned, manager.clone(), gzip);
            }
        }
        ("GET", "/api/theme") => {
            write_json(out, "200 OK", &json!({ "palette": manager.get_active_theme() }));
        }
        ("GET", "/api/state") => {
            if let Some(live) = manager.get_live_state() {
                write_mobile_snapshot(out, &live, gzip);
                return;
            }
            let loaded = {
                let _guard = state_file_lock().lock().unwrap_or_else(|e| e.into_inner());
                load_app_state_unlocked(app)
            };
            match loaded {
                Ok(Some(raw)) => {
                    if let Ok(val) = serde_json::from_str::<Value>(&raw) {
                        write_mobile_snapshot(out, &val, gzip);
                    } else {
                        write_json(out, "200 OK", &Value::Null);
                    }
                }
                Ok(None) => write_json(out, "200 OK", &Value::Null),
                Err(e) => write_error(out, "500 Internal Server Error", &e),
            }
        }
        ("POST", "/api/state") => {
            let Ok(raw) = std::str::from_utf8(body) else {
                write_error(out, "400 Bad Request", "UTF-8 required");
                return;
            };
            let parsed: Value = match serde_json::from_str(raw) {
                Ok(v) => v,
                Err(e) => {
                    write_error(out, "400 Bad Request", &format!("Invalid JSON: {}", e));
                    return;
                }
            };
            let close_tab_id = query.get("closeTabId").map(String::as_str);
            if let Some(cid) = close_tab_id.filter(|s| !s.is_empty()) {
                app.state::<adapters::opencode_acp::OpencodeAcpManager>()
                    .close_tab(cid);
                app.state::<adapters::dsh_acp::DshAcpManager>()
                    .close_tab(cid);
                let _ = app.state::<SubprocessManager>().cancel(cid);
            }
            let save_res = (|| -> Result<Arc<Value>, String> {
                let _guard = state_file_lock().lock().unwrap_or_else(|e| e.into_inner());
                // A partial update must never replace an unreadable workspace.
                let current_val = workspace_for_write(manager.get_live_state(), || {
                    load_app_state_unlocked(app)
                })?;
                let merged = match current_val {
                    Some(ref cur) => merge_mobile_state_with_desktop(cur, &parsed, close_tab_id),
                    None => parsed,
                };
                match serde_json::to_string(&merged) {
                    Ok(merged_str) => {
                        let merged_arc = Arc::new(merged);
                        save_app_state_with_value_unlocked(
                            app,
                            &merged_str,
                            Arc::clone(&merged_arc),
                        )
                        .map(|()| merged_arc)
                    }
                    Err(e) => Err(format!("Serialize error: {}", e)),
                }
            })();
            // save_app_state_with_value_unlocked persists to disk and broadcasts "state-updated" to SSE clients
            match save_res {
                Ok(merged) => {
                    if let Some(cid) = close_tab_id {
                        let mut desktop_payload = (*merged).clone();
                        if let Some(obj) = desktop_payload.as_object_mut() {
                            obj.insert("closedTabId".to_string(), json!(cid));
                        }
                        let _ = app.emit("mobile-state-updated", &desktop_payload);
                    } else {
                        let _ = app.emit("mobile-state-updated", merged.as_ref());
                    }
                    if query.get("ack").is_some_and(|value| value == "1") {
                        write_json(out, "200 OK", &json!({ "ok": true }));
                    } else {
                        write_json(out, "200 OK", &json!({
                            "ok": true, "state": state_for_mobile(&merged)
                        }));
                    }
                }
                Err(e) => write_error(out, "500 Internal Server Error", &e),
            }
        }
        ("GET", "/api/harnesses") => {
            let list = adapters::detect_harnesses();
            write_json(out, "200 OK", &serde_json::to_value(list).unwrap_or(json!([])));
        }
        ("GET", "/api/models") => {
            let harness = query.get("harness").cloned().unwrap_or_default();
            match adapters::list_harness_models(&harness) {
                Ok(models) => {
                    write_json(out, "200 OK", &serde_json::to_value(models).unwrap_or(json!([])));
                }
                Err(e) => write_error(out, "400 Bad Request", &e),
            }
        }
        ("GET", "/api/usage") => {
            let harness = query.get("harness").cloned().unwrap_or_default();
            let res = match harness.as_str() {
                "agy" => adapters::run_quick_command("agy", &["usage".to_string()]),
                "claude" => adapters::run_quick_command(
                    "claude",
                    &[
                        "-p".to_string(),
                        "/usage".to_string(),
                        "--output-format".to_string(),
                        "text".to_string(),
                    ],
                ),
                _ => Err(format!("Usage not supported for '{}'.", harness)),
            };
            match res {
                Ok(text) => write_json(out, "200 OK", &json!({ "text": text })),
                Err(e) => write_error(out, "400 Bad Request", &e),
            }
        }
        ("GET", "/api/projects/discover") => {
            let list = discover_local_projects_impl();
            write_json(out, "200 OK", &serde_json::to_value(list).unwrap_or(json!([])));
        }
        ("POST", "/api/projects/ensure") => {
            let Ok(v) = parse_json_body(body) else {
                write_error(out, "400 Bad Request", "Invalid JSON");
                return;
            };
            let p = v.get("path").and_then(|s| s.as_str()).unwrap_or("").to_string();
            match ensure_project_dir(p) {
                Ok(norm) => write_json(out, "200 OK", &json!({ "path": norm })),
                Err(e) => write_error(out, "400 Bad Request", &e),
            }
        }
        ("POST", "/api/runs/delegated") => {
            let Ok(v) = parse_json_body(body) else {
                write_error(out, "400 Bad Request", "Invalid delegated message");
                return;
            };
            let state = manager.get_live_state();
            let tab = state.as_ref()
                .and_then(|s| s.get("tabs")?.as_array())
                .and_then(|tabs| tabs.iter().find(|t| t["id"] == v["tabId"]));
            // Only the desktop owns role sessions. Never start a direct executor
            // on behalf of a phone that is looking at a delegated conversation.
            if !tab.is_some_and(|t| t["delegated"] == true && !is_tab_active_run(t)
                && t["projectId"] == v["projectId"] && t["model"] == v["model"]
                && t["discussor"]["model"] == v["discussorModel"])
            {
                write_error(out, "409 Conflict", "Chat changed or busy. Refresh and try again.");
                return;
            }
            match app.emit("mobile-delegated-message", v) {
                Ok(()) => write_json(out, "200 OK", &json!({"accepted": true})),
                Err(e) => write_error(out, "500 Internal Server Error", &e.to_string()),
            }
        }
        ("POST", "/api/runs/start") => {
            let Ok(v) = parse_json_body(body) else {
                write_error(out, "400 Bad Request", "Invalid JSON");
                return;
            };
            let tab_id = v.get("tabId").and_then(|s| s.as_str()).unwrap_or("").to_string();
            let harness = v.get("harness").and_then(|s| s.as_str()).unwrap_or("").to_string();
            let model = v.get("model").and_then(|s| s.as_str()).unwrap_or("").to_string();
            let project_path = v.get("projectPath").and_then(|s| s.as_str()).unwrap_or("").to_string();
            let prompt = v.get("prompt").and_then(|s| s.as_str()).unwrap_or("").to_string();
            let session_id = v.get("sessionId").and_then(|s| s.as_str()).map(str::to_string);
            let approval_mode = v.get("approvalMode").and_then(|s| s.as_str()).map(str::to_string);
            let allowed_tools = v.get("allowedTools").and_then(|s| s.as_str()).map(str::to_string);
            let effort = v.get("effort").and_then(|s| s.as_str()).map(str::to_string);

            if manager.get_live_state().is_some_and(|state| {
                state["tabs"].as_array().is_some_and(|tabs| tabs.iter().any(|tab|
                    tab["id"] == tab_id && (tab["delegated"] == true || tab["harness"] != harness)))
            }) {
                write_error(out, "409 Conflict", "Chat configuration changed. Refresh and try again.");
                return;
            }
            let images = v.get("images").and_then(Value::as_array).map(|items| {
                items.iter().filter_map(Value::as_str).map(str::to_owned).collect()
            });
            match crate::start_cli_run_impl(
                app.clone(), tab_id, harness, model, project_path, prompt, session_id,
                approval_mode, allowed_tools, effort, images,
            ) {
                Ok(res) => write_json(out, "200 OK", &json!(res)),
                Err(e) => write_error(out, "400 Bad Request", &e),
            }
        }
        ("POST", "/api/runs/compact") => {
            let Ok(v) = parse_json_body(body) else {
                write_error(out, "400 Bad Request", "Invalid JSON");
                return;
            };
            let tab_id = v.get("tabId").and_then(|s| s.as_str()).unwrap_or("").to_string();
            let harness = v.get("harness").and_then(|s| s.as_str()).unwrap_or("").to_string();
            let model = v.get("model").and_then(|s| s.as_str()).unwrap_or("").to_string();
            let project_path = v.get("projectPath").and_then(|s| s.as_str()).unwrap_or("").to_string();
            let session_id = v.get("sessionId").and_then(|s| s.as_str()).map(str::to_string);

            match crate::start_cli_compact(
                app.clone(), tab_id, harness, model, project_path, session_id,
            ) {
                Ok(res) => write_json(out, "200 OK", &json!(res)),
                Err(e) => write_error(out, "400 Bad Request", &e),
            }
        }
        ("POST", "/api/runs/cancel") => {
            let Ok(v) = parse_json_body(body) else {
                write_error(out, "400 Bad Request", "Invalid JSON");
                return;
            };
            let tab_id = v.get("tabId").and_then(|s| s.as_str()).unwrap_or("");
            let cancelled_oc = app
                .state::<adapters::opencode_acp::OpencodeAcpManager>()
                .cancel_tab(tab_id);
            let cancelled_dsh = app
                .state::<adapters::dsh_acp::DshAcpManager>()
                .cancel_tab(tab_id);
            let cancelled_sub = app.state::<SubprocessManager>().cancel(tab_id);
            manager.patch_live_state_cancelled(tab_id);
            let cancel_payload = json!({ "tabId": tab_id });
            let _ = app.emit("mobile-run-cancelled", &cancel_payload);
            manager.broadcast_event("run-cancelled", &cancel_payload);
            write_json(
                out,
                "200 OK",
                &json!({ "cancelled": cancelled_oc || cancelled_dsh || cancelled_sub }),
            );
        }
        ("POST", "/api/runs/permission") => {
            let Ok(v) = parse_json_body(body) else {
                write_error(out, "400 Bad Request", "Invalid JSON");
                return;
            };
            let tab_id = v.get("tabId").and_then(|s| s.as_str()).unwrap_or("");
            let harness = v.get("harness").and_then(|s| s.as_str()).unwrap_or("");
            let request_id = v.get("requestId").and_then(|s| s.as_str()).unwrap_or("");
            let decision = v.get("decision").and_then(|s| s.as_str()).unwrap_or("deny");
            let input = v.get("input").cloned().unwrap_or(json!({}));

            let res = match harness {
                "claude" => {
                    let payload = claude::build_control_response(request_id, decision, &input);
                    app.state::<SubprocessManager>().send_stdin_line(tab_id, &payload)
                }
                "agy" => app
                    .state::<SubprocessManager>()
                    .respond_acp_permission(tab_id, request_id, decision),
                "opencode" => app
                    .state::<adapters::opencode_acp::OpencodeAcpManager>()
                    .respond_permission(tab_id, request_id, decision),
                "dsh" => {
                    if request_id.starts_with("opencode-acp-perm-") {
                        app.state::<adapters::opencode_acp::OpencodeAcpManager>()
                            .respond_permission(tab_id, request_id, decision)
                    } else {
                        app.state::<adapters::dsh_acp::DshAcpManager>()
                            .respond_permission(tab_id, request_id, decision)
                    }
                }
                other => {
                    write_error(out, "400 Bad Request", &format!("Unsupported harness '{}'", other));
                    return;
                }
            };
            match res {
                Ok(()) => {
                    let mapped_status = match decision {
                        "deny" => "denied",
                        "always_allow" => "always_allowed",
                        _ => "allowed",
                    };
                    let tool_name = v
                        .get("toolName")
                        .and_then(|s| s.as_str())
                        .map(str::to_string);
                    let perm_payload = json!({
                        "tabId": tab_id,
                        "requestId": request_id,
                        "decision": decision,
                        "status": mapped_status,
                        "toolName": tool_name,
                    });
                    // Notify desktop immediately and all other connected mobile clients
                    let _ = app.emit("mobile-permission-resolved", &perm_payload);
                    manager.broadcast_event("permission-resolved", &perm_payload);
                    // Patch live_state in memory without broadcasting state-updated
                    manager.patch_live_state_permission(
                        tab_id,
                        request_id,
                        decision,
                        mapped_status,
                        tool_name.as_deref(),
                    );
                    // Persist directly to state.json without overwriting live_state or spamming state-updated
                    {
                        let _guard = state_file_lock().lock().unwrap_or_else(|e| e.into_inner());
                        let live = manager.get_live_state();
                        let already_patched = live.is_some();
                        if let Ok(Some(mut workspace)) = workspace_for_write(live, || {
                            load_app_state_unlocked(app)
                        }) {
                            if already_patched
                                || patch_state_value_permission(
                                    Arc::make_mut(&mut workspace),
                                    tab_id,
                                    request_id,
                                    decision,
                                    mapped_status,
                                    tool_name.as_deref(),
                                )
                            {
                                if let Ok(updated_str) = serde_json::to_string(workspace.as_ref()) {
                                    let _ = write_state_file_only_unlocked(app, &updated_str);
                                }
                            }
                        }
                    }
                    write_json(out, "200 OK", &json!({ "ok": true }));
                }
                Err(e) => write_error(out, "400 Bad Request", &e),
            }
        }
        ("GET", "/api/history") => {
            let project_path = query.get("projectPath").cloned();
            let harness = query.get("harness").cloned().unwrap_or_else(|| "all".to_string());
            let limit = query.get("limit").and_then(|s| s.parse::<usize>().ok());
            let list = tauri::async_runtime::block_on(history::list_past_conversations(
                project_path,
                Some(harness),
                limit,
            ));
            write_json(out, "200 OK", &serde_json::to_value(list).unwrap_or(json!([])));
        }
        ("GET", "/api/history/transcript") => {
            let session_id = query.get("sessionId").cloned().unwrap_or_default();
            let project_path = query.get("projectPath").cloned();
            match tauri::async_runtime::block_on(history::load_claude_transcript(
                session_id,
                project_path,
            )) {
                Ok(msgs) => {
                    write_json(out, "200 OK", &serde_json::to_value(msgs).unwrap_or(json!([])));
                }
                Err(e) => write_error(out, "400 Bad Request", &e),
            }
        }
        ("GET", "/api/git/status") => {
            let project_path = query.get("projectPath").cloned().unwrap_or_default();
            match tauri::async_runtime::block_on(git::git_status_summary(project_path)) {
                Ok(status) => {
                    write_json(out, "200 OK", &serde_json::to_value(status).unwrap_or(json!({})));
                }
                Err(e) => write_error(out, "400 Bad Request", &e),
            }
        }
        ("GET", "/api/git/diff") => {
            let project_path = query.get("projectPath").cloned().unwrap_or_default();
            let max_chars = query.get("maxChars").and_then(|s| s.parse::<usize>().ok());
            match tauri::async_runtime::block_on(git::git_diff_summary(project_path, max_chars)) {
                Ok(diff) => write_json(out, "200 OK", &json!({ "diff": diff })),
                Err(e) => write_error(out, "400 Bad Request", &e),
            }
        }
        ("POST", "/api/git/commit-message") => {
            let Ok(v) = parse_json_body(body) else {
                write_error(out, "400 Bad Request", "Invalid JSON");
                return;
            };
            let project_path = v.get("projectPath").and_then(|s| s.as_str()).unwrap_or("").to_string();
            let preferred_harness = v.get("preferredHarness").and_then(|s| s.as_str()).map(str::to_string);
            let task_hint = v.get("taskHint").and_then(|s| s.as_str()).map(str::to_string);
            match tauri::async_runtime::block_on(git::git_generate_commit_message(
                project_path,
                preferred_harness,
                task_hint,
            )) {
                Ok(message) => write_json(out, "200 OK", &json!({ "message": message })),
                Err(e) => write_error(out, "500 Internal Server Error", &e),
            }
        }
        ("POST", "/api/git/commit") => {
            let Ok(v) = parse_json_body(body) else {
                write_error(out, "400 Bad Request", "Invalid JSON");
                return;
            };
            let project_path = v.get("projectPath").and_then(|s| s.as_str()).unwrap_or("").to_string();
            let message = v.get("message").and_then(|s| s.as_str()).unwrap_or("").to_string();
            match tauri::async_runtime::block_on(git::git_commit_all(project_path, message)) {
                Ok(res) => {
                    write_json(out, "200 OK", &serde_json::to_value(res).unwrap_or(json!({})));
                }
                Err(e) => write_error(out, "400 Bad Request", &e),
            }
        }
        ("POST", "/api/git/push") => {
            let Ok(v) = parse_json_body(body) else {
                write_error(out, "400 Bad Request", "Invalid JSON");
                return;
            };
            let project_path = v.get("projectPath").and_then(|s| s.as_str()).unwrap_or("").to_string();
            match tauri::async_runtime::block_on(git::git_push(project_path)) {
                Ok(res) => {
                    write_json(out, "200 OK", &serde_json::to_value(res).unwrap_or(json!({})));
                }
                Err(e) => write_error(out, "400 Bad Request", &e),
            }
        }
        ("GET", "/api/file") => {
            let Some(raw_path) = query.get("path") else {
                write_error(out, "400 Bad Request", "Missing path parameter");
                return;
            };
            let file_path = PathBuf::from(raw_path);
            let ext = file_path
                .extension()
                .and_then(|e| e.to_str())
                .map(|s| s.to_ascii_lowercase())
                .unwrap_or_default();
            if !IMAGE_EXTS.contains(&ext.as_str()) {
                write_error(out, "403 Forbidden", "Only image files are served via mobile endpoint");
                return;
            }
            if !file_path.is_file() {
                write_error(out, "404 Not Found", "Image file not found");
                return;
            }
            match fs::metadata(&file_path) {
                Ok(meta) if meta.len() > MAX_MOBILE_FILE_BYTES => {
                    write_error(out, "413 Payload Too Large", "Image file exceeds 32 MB limit");
                    return;
                }
                Ok(_) => {}
                Err(e) => {
                    write_error(out, "500 Internal Server Error", &e.to_string());
                    return;
                }
            }
            match fs::read(&file_path) {
                Ok(bytes) => write_response(out, "200 OK", mime_for_path(&file_path), &bytes),
                Err(e) => write_error(out, "500 Internal Server Error", &e.to_string()),
            }
        }
        ("POST", "/api/attachments") => {
            let Ok(v) = parse_json_body(body) else {
                write_error(out, "400 Bad Request", "Invalid JSON");
                return;
            };
            let filename = v.get("filename").and_then(|s| s.as_str()).unwrap_or("image.png").to_string();
            let data_base64 = v.get("dataBase64").and_then(|s| s.as_str()).unwrap_or("").to_string();
            match save_clipboard_attachment(app.clone(), filename, data_base64) {
                Ok(saved) => write_json(out, "200 OK", &json!({ "path": saved })),
                Err(e) => write_error(out, "400 Bad Request", &e),
            }
        }
        ("GET", "/api/remote-control") => {
            let rc = app.state::<RemoteControlManager>();
            write_json(out, "200 OK", &serde_json::to_value(rc.statuses()).unwrap_or(json!([])));
        }
        _ => write_error(out, "404 Not Found", "Unknown API endpoint"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compressed_events_are_readable_before_disconnect() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let reader = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        reader.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        let (writer, _) = listener.accept().unwrap();
        let manager = MobileServerManager::default();
        let server = manager.clone();
        let worker = thread::spawn(move || handle_sse(writer, server, true));
        let mut response = BufReader::new(reader);
        let mut line = String::new();
        loop {
            line.clear();
            assert!(response.read_line(&mut line).unwrap() > 0);
            if line == "\r\n" {
                break;
            }
        }
        let mut decoded = flate2::read::GzDecoder::new(response);
        let mut greeting = [0; b": connected\n\n".len()];
        decoded.read_exact(&mut greeting).unwrap();
        assert_eq!(&greeting, b": connected\n\n");
        manager.broadcast_raw_event("cli-event", "{}");
        let mut frame = [0; b"event: cli-event\ndata: {}\n\n".len()];
        decoded.read_exact(&mut frame).unwrap();
        assert_eq!(&frame, b"event: cli-event\ndata: {}\n\n");
        manager.sse_clients.lock().unwrap().clear();
        worker.join().unwrap();
    }

    #[test]
    fn static_asset_preserves_cache_headers_and_negotiates_gzip() {
        let asset = b"function render() {}\n".repeat(512);
        for gzip in [false, true] {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let mut reader = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
            let (mut writer, _) = listener.accept().unwrap();
            write_response_with_cache(&mut writer, "200 OK", "application/javascript",
                "public, immutable", &asset, gzip);
            drop(writer);
            let mut bytes = Vec::new();
            reader.read_to_end(&mut bytes).unwrap();
            let end = bytes.windows(4).position(|w| w == b"\r\n\r\n").unwrap() + 4;
            let (header, body) = bytes.split_at(end);
            let header = std::str::from_utf8(header).unwrap();
            assert!(header.contains("Vary: Accept-Encoding"));
            assert!(header.contains("Cache-Control: public, immutable"));
            assert!(header.contains(&format!("Content-Length: {}\r\n", body.len())));
            assert_eq!(header.contains("Content-Encoding: gzip"), gzip);
            if gzip {
                assert!(body.len() < asset.len());
                let mut decoded = Vec::new();
                flate2::read::GzDecoder::new(body).read_to_end(&mut decoded).unwrap();
                assert_eq!(decoded, asset);
            } else {
                assert_eq!(body, asset);
            }
        }
    }

    #[test]
    fn compressed_snapshot_round_trips_without_closed_tabs() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let mut reader = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let (mut writer, _) = listener.accept().unwrap();
        let state = json!({"tabs": [{"text": "test".repeat(8192)}], "closedTabs": [1]});
        write_mobile_snapshot(&mut writer, &state, true);
        drop(writer);
        let mut bytes = Vec::new();
        reader.read_to_end(&mut bytes).unwrap();
        let end = bytes.windows(4).position(|w| w == b"\r\n\r\n").unwrap() + 4;
        let (header, body) = bytes.split_at(end);
        assert!(std::str::from_utf8(header).unwrap().contains("Content-Encoding: gzip"));
        assert!(body.len() < 1024);
        let decoded: Value = serde_json::from_reader(flate2::read::GzDecoder::new(body)).unwrap();
        assert_eq!(decoded, state_for_mobile(&state));
    }

    #[test]
    fn create_then_send_from_phone_preserves_unrelated_desktop_chat() {
        let original = json!({"id":"desktop", "messages":[{"id":"m"}], "status":"running"});
        let desktop = json!({"tabs":[original], "activeTabId":"desktop", "projects":[]});
        let mut patch = json!({
            "tabs":[{"id":"phone","projectId":"p","harness":"agy","messages":[],"status":"idle"}],
            "projects":[{"id":"p","path":"D:/project"}], "activeTabId":"phone"
        });
        let created = merge_mobile_state_with_desktop(&desktop, &patch, None);
        patch["tabs"][0]["messages"] = json!([{"role":"user","id":"first"}]);
        patch["tabs"][0]["status"] = json!("running");
        patch["tabs"][0]["updatedAt"] = json!(10);
        let sent = merge_mobile_state_with_desktop(&created, &patch, None);
        assert_eq!(sent["tabs"][0], original);
        assert_eq!(sent["tabs"][1]["messages"], patch["tabs"][0]["messages"]);
        assert_eq!(sent["projects"], patch["projects"]);
        assert_eq!(sent["activeTabId"], "desktop");
    }

    #[test]
    fn state_for_mobile_strips_closed_tabs() {
        let state = json!({
            "version": 1,
            "activeTabId": "t1",
            "projects": [{ "id": "p1", "name": "Demo" }],
            "tabs": [{ "id": "t1", "messages": [] }],
            "closedTabs": [{ "id": "t-old" }],
        });
        let mobile = state_for_mobile(&state);
        assert!(mobile.get("closedTabs").is_none());
        assert_eq!(mobile.get("activeTabId"), Some(&json!("t1")));
        assert_eq!(mobile.get("projects").and_then(|v| v.as_array()).map(|a| a.len()), Some(1));
        assert_eq!(mobile.get("tabs").and_then(|v| v.as_array()).map(|a| a.len()), Some(1));
    }

    #[test]
    fn mobile_merge_cannot_rebind_a_session_or_bypass_the_discussor() {
        let mut desktop = json!({
            "id": "t", "harness": "codex", "projectId": "A", "cliSessionId": "session-a",
            "updatedAt": 1, "messages": []
        });
        let mut phone = desktop.clone();
        phone["updatedAt"] = json!(2);
        phone["projectId"] = json!("B");
        assert_eq!(merge_tab_desktop_priority(&desktop, &phone), desktop);
        phone["projectId"] = json!("A");
        phone["harness"] = json!("claude");
        assert_eq!(merge_tab_desktop_priority(&desktop, &phone), desktop);
        phone["harness"] = json!("codex");
        desktop["delegated"] = json!(true);
        assert_eq!(merge_tab_desktop_priority(&desktop, &phone), desktop);
    }

    #[test]
    fn merge_tab_keeps_desktop_active_stream_and_newer_mobile_metadata() {
        let desktop = json!({
            "id": "t1",
            "status": "running",
            "updatedAt": 100,
            "model": "claude-sonnet",
            "effort": "medium",
            "approvalMode": "ask",
            "allowedTools": "Read",
            "messages": [
                { "id": "m1", "role": "user", "content": "hi" },
                {
                    "id": "m2",
                    "role": "assistant",
                    "content": "streaming...",
                    "isStreaming": true,
                    "permissionRequests": [
                        { "requestId": "req-1", "toolName": "Bash", "status": "pending" }
                    ]
                }
            ]
        });
        let mobile = json!({
            "id": "t1",
            "status": "idle",
            "updatedAt": 200,
            "model": "claude-opus",
            "effort": "high",
            "approvalMode": "auto",
            "allowedTools": "Write",
            "messages": [
                { "id": "m1", "role": "user", "content": "hi" },
                {
                    "id": "m2",
                    "role": "assistant",
                    "content": "stale",
                    "permissionRequests": [
                        { "requestId": "req-1", "toolName": "Bash", "status": "allowed" }
                    ]
                }
            ]
        });

        let merged = merge_tab_desktop_priority(&desktop, &mobile);
        assert_eq!(merged["status"], "running");
        assert_eq!(merged["messages"][1]["content"], "streaming...");
        assert_eq!(merged["messages"][1]["permissionRequests"][0]["status"], "allowed");
        assert_eq!(merged["approvalMode"], "auto");
        assert_eq!(merged["model"], "claude-opus");
        assert_eq!(merged["effort"], "high");
        assert_eq!(merged["allowedTools"], "Read, Write");
    }

    #[test]
    fn merge_tab_mobile_wins_reconciles_permissions_and_preserves_fields() {
        let desktop = json!({
            "id": "t1",
            "status": "idle",
            "updatedAt": 100,
            "cliSessionId": "sid-desktop",
            "decoration": { "color": "blue", "icon": "star" },
            "titleLocked": true,
            "usage": { "contextUsed": 4500 },
            "messages": [
                {
                    "id": "m1",
                    "role": "assistant",
                    "permissionRequests": [
                        { "requestId": "req-1", "toolName": "Bash", "status": "denied" }
                    ]
                }
            ]
        });
        let mobile = json!({
            "id": "t1",
            "status": "idle",
            "updatedAt": 200,
            "titleLocked": false,
            "usage": { "contextUsed": 1200 },
            "messages": [
                {
                    "id": "m1",
                    "role": "assistant",
                    "permissionRequests": [
                        { "requestId": "req-1", "toolName": "Bash", "status": "pending" }
                    ]
                },
                { "id": "m2", "role": "user", "content": "follow up" }
            ]
        });

        let merged = merge_tab_desktop_priority(&desktop, &mobile);
        assert_eq!(merged["messages"].as_array().unwrap().len(), 2);
        assert_eq!(merged["messages"][0]["permissionRequests"][0]["status"], "denied");
        assert_eq!(merged["cliSessionId"], "sid-desktop");
        assert_eq!(merged["decoration"]["color"], "blue");
        assert_eq!(merged["titleLocked"], true);
        assert_eq!(merged["usage"]["contextUsed"], 4500);
    }

    #[test]
    fn merge_tab_does_not_wipe_desktop_reply_when_stale_mobile_appends_user_msg() {
        let desktop = json!({
            "id": "t1",
            "status": "idle",
            "updatedAt": 150,
            "approvalMode": "ask",
            "allowedTools": "Read",
            "messages": [
                { "id": "u1", "role": "user", "content": "first" },
                {
                    "id": "a1",
                    "role": "assistant",
                    "content": "desktop reply",
                    "permissionRequests": [
                        { "requestId": "req-1", "toolName": "Bash", "status": "pending" }
                    ]
                }
            ]
        });
        let mobile = json!({
            "id": "t1",
            "status": "running",
            "updatedAt": 250,
            "approvalMode": "auto",
            "allowedTools": "Edit",
            "messages": [
                { "id": "u1", "role": "user", "content": "first" },
                { "id": "u2", "role": "user", "content": "new from phone" }
            ]
        });

        let merged = merge_tab_desktop_priority(&desktop, &mobile);
        let msgs = merged["messages"].as_array().unwrap();
        assert_eq!(msgs.len(), 3);
        assert_eq!(msgs[0]["id"], "u1");
        assert_eq!(msgs[1]["id"], "a1");
        assert_eq!(msgs[1]["content"], "desktop reply");
        assert_eq!(msgs[2]["id"], "u2");
        assert_eq!(merged["status"], "running");
        assert_eq!(merged["updatedAt"], 250);
        assert_eq!(merged["approvalMode"], "auto");
        assert_eq!(merged["allowedTools"], "Read, Edit");
    }

    #[test]
    fn mobile_write_preserves_closed_history_and_live_messages() {
        let live = Arc::new(json!({"tabs": [{"id": "t", "content": "streaming"}]}));
        let saved = json!({"tabs": [], "closedTabs": [{"id": "old"}]});
        let restored = workspace_for_write(Some(live.clone()), || Ok(Some(saved.to_string())))
            .unwrap().unwrap();
        assert_eq!(restored["tabs"], live["tabs"]);
        assert_eq!(restored["closedTabs"], saved["closedTabs"]);
        assert!(live.get("closedTabs").is_none());
        assert!(workspace_for_write(Some(live), || Ok(Some("invalid".into()))).is_err());

        let cleared = Arc::new(json!({"tabs": [], "closedTabs": []}));
        let result = workspace_for_write(Some(cleared.clone()), || panic!("unexpected disk read"));
        assert_eq!(result.unwrap().unwrap(), cleared);
    }

    #[test]
    fn merge_mobile_state_closes_tab_preserves_active_and_adds_new_items() {
        let desktop = json!({
            "version": 1,
            "activeTabId": "t1",
            "projects": [{ "id": "p1", "name": "DesktopProj" }],
            "tabs": [
                { "id": "t1", "updatedAt": 10, "messages": [] },
                { "id": "t2", "updatedAt": 10, "messages": [] }
            ]
        });
        let mobile = json!({
            "version": 1,
            "activeTabId": "t3",
            "projects": [
                { "id": "p1", "name": "OverwriteAttempt" },
                { "id": "p2", "name": "MobileProj" }
            ],
            "tabs": [
                { "id": "t1", "updatedAt": 5, "messages": [] },
                { "id": "t3", "updatedAt": 20, "messages": [{ "id": "u1", "role": "user" }] }
            ]
        });

        let merged = merge_mobile_state_with_desktop(&desktop, &mobile, Some("t2"));
        assert_eq!(merged["activeTabId"], "t1");
        let projects = merged["projects"].as_array().unwrap();
        assert_eq!(projects.len(), 2);
        assert_eq!(projects[0]["name"], "DesktopProj");
        assert_eq!(projects[1]["id"], "p2");

        let tabs = merged["tabs"].as_array().unwrap();
        let ids: Vec<&str> = tabs.iter().filter_map(tab_id_of).collect();
        assert_eq!(ids, vec!["t1", "t3"]);
    }

    #[test]
    fn patch_live_state_permission_updates_status_and_allowed_tools_without_broadcast() {
        let mgr = MobileServerManager::default();
        mgr.inner.lock().unwrap().running = true;
        mgr.running.store(true, Ordering::Release);
        let (tx, rx) = mpsc::sync_channel::<Arc<str>>(4);
        mgr.sse_clients.lock().unwrap().push((1, tx));
        mgr.sse_client_count.store(1, Ordering::Relaxed);

        let initial = json!({
            "tabs": [{
                "id": "t1",
                "allowedTools": "Read",
                "messages": [{
                    "id": "m1",
                    "permissionRequests": [
                        { "requestId": "r1", "toolName": "Bash", "status": "pending" },
                        { "requestId": "r2", "toolName": "Write", "status": "pending" }
                    ]
                }]
            }]
        });
        mgr.set_live_state(Some(initial), false);
        assert!(rx.try_recv().is_err());

        mgr.patch_live_state_permission("t1", "r1", "always_allow", "always_allowed", None);
        mgr.patch_live_state_permission("t1", "r2", "deny", "denied", Some("Write"));
        assert!(rx.try_recv().is_err());

        let live = mgr.get_live_state().unwrap();
        assert_eq!(
            live["tabs"][0]["messages"][0]["permissionRequests"][0]["status"],
            "always_allowed"
        );
        assert_eq!(
            live["tabs"][0]["messages"][0]["permissionRequests"][1]["status"],
            "denied"
        );
        assert_eq!(live["tabs"][0]["allowedTools"], "Read, Bash");
    }

    #[test]
    fn patch_live_state_cancelled_stops_stream_and_running_tools_without_broadcast() {
        let mgr = MobileServerManager::default();
        mgr.inner.lock().unwrap().running = true;
        mgr.running.store(true, Ordering::Release);
        let (tx, rx) = mpsc::sync_channel::<Arc<str>>(4);
        mgr.sse_clients.lock().unwrap().push((1, tx));
        mgr.sse_client_count.store(1, Ordering::Relaxed);

        let initial = json!({
            "tabs": [{
                "id": "t1",
                "status": "running",
                "messages": [{
                    "id": "m1",
                    "isStreaming": true,
                    "toolCalls": [
                        { "id": "tc1", "status": "running" },
                        { "id": "tc2", "status": "running", "output": "partial" },
                        { "id": "tc3", "status": "done", "output": "ok" }
                    ]
                }]
            }]
        });
        mgr.set_live_state(Some(initial), false);
        mgr.patch_live_state_cancelled("t1");
        assert!(rx.try_recv().is_err());

        let live = mgr.get_live_state().unwrap();
        let tab = &live["tabs"][0];
        assert_eq!(tab["status"], "idle");
        assert_eq!(tab["messages"][0]["isStreaming"], false);
        assert_eq!(tab["messages"][0]["toolCalls"][0]["status"], "done");
        assert_eq!(tab["messages"][0]["toolCalls"][0]["output"], "(cancelled)");
        assert_eq!(tab["messages"][0]["toolCalls"][1]["status"], "done");
        assert_eq!(tab["messages"][0]["toolCalls"][1]["output"], "partial");
        assert_eq!(tab["messages"][0]["toolCalls"][2]["status"], "done");
        assert_eq!(tab["messages"][0]["toolCalls"][2]["output"], "ok");
    }

    #[test]
    fn broadcast_event_drops_full_and_disconnected_clients() {
        let mgr = MobileServerManager::default();
        let (tx_ok, rx_ok) = mpsc::sync_channel::<Arc<str>>(4);
        let (tx_full, _rx_full) = mpsc::sync_channel::<Arc<str>>(1);
        let (tx_dead, rx_dead) = mpsc::sync_channel::<Arc<str>>(4);
        drop(rx_dead);
        tx_full.try_send(Arc::from("filler")).unwrap();

        {
            let mut clients = mgr.sse_clients.lock().unwrap();
            clients.push((1, tx_ok));
            clients.push((2, tx_full));
            clients.push((3, tx_dead));
            mgr.sse_client_count.store(clients.len(), Ordering::Relaxed);
        }

        mgr.broadcast_event("ping", &json!({ "ok": true }));

        let clients = mgr.sse_clients.lock().unwrap();
        assert_eq!(clients.len(), 1);
        assert_eq!(clients[0].0, 1);
        assert_eq!(mgr.sse_client_count.load(Ordering::Relaxed), 1);
        assert!(rx_ok.try_recv().unwrap().contains("event: ping"));
    }
}
