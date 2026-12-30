use crate::adapters;
use serde::Serialize;
use serde_json::Value;
use std::collections::VecDeque;
use std::env;
use std::fs;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PastConversation {
    pub id: String,
    pub harness: String,
    pub title: String,
    pub preview: String,
    pub project_path: Option<String>,
    pub updated_at: u64,
    pub size_bytes: Option<u64>,
    pub age_label: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptMessage {
    pub role: String,
    pub content: String,
    pub created_at: u64,
}

fn system_time_to_ms(t: SystemTime) -> u64 {
    t.duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn user_home_dir() -> Option<PathBuf> {
    env::var_os("USERPROFILE")
        .or_else(|| env::var_os("HOME"))
        .map(PathBuf::from)
}

fn claude_project_slug(path: &str) -> String {
    path.trim()
        .trim_end_matches(['\\', '/'])
        .chars()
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

fn is_safe_session_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn is_probe_prompt(text: &str) -> bool {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return true;
    }
    let lower = trimmed.to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        "/usage" | "/model" | "/models" | "/status" | "/compact" | "/help" | "/cost"
    ) {
        return true;
    }
    if lower.starts_with("<command-name>/usage</command-name>")
        || lower.starts_with("<command-name>/model</command-name>")
        || lower.starts_with("<local-command-stdout>")
        || lower.starts_with("<local-command-caveat>")
    {
        return true;
    }
    false
}

fn strip_peer_header(text: &str) -> String {
    let trimmed = text.trim_start();
    if trimmed.starts_with("[Peer sessions in this project") {
        if let Some(idx) = trimmed.find("\n\n") {
            return trimmed[idx + 2..].trim().to_string();
        }
    }
    text.trim().to_string()
}

fn extract_message_text(content: &Value) -> String {
    match content {
        Value::String(s) => s.clone(),
        Value::Array(arr) => {
            let mut parts = Vec::new();
            for item in arr {
                if item.get("type").and_then(Value::as_str) == Some("text") {
                    if let Some(t) = item.get("text").and_then(Value::as_str) {
                        if !t.trim().is_empty() {
                            parts.push(t);
                        }
                    }
                }
            }
            parts.join("\n")
        }
        _ => String::new(),
    }
}

fn truncate_title(raw: &str, max_chars: usize) -> String {
    let clean = raw
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .unwrap_or("");
    if max_chars == 0 {
        return String::new();
    }
    let mut chars = clean.char_indices();
    let Some((end, _)) = chars.nth(max_chars - 1) else {
        return clean.to_owned();
    };
    if chars.next().is_none() {
        return clean.to_owned();
    }
    format!("{}…", &clean[..end])
}

fn parse_claude_transcript_meta(path: &Path, session_id: &str) -> Option<PastConversation> {
    let meta = fs::metadata(path).ok()?;
    let size_bytes = meta.len();
    if size_bytes == 0 {
        return None;
    }
    let updated_at = meta.modified().ok().map(system_time_to_ms).unwrap_or(0);

    let file = fs::File::open(path).ok()?;
    let reader = BufReader::new(file);

    let mut summary: Option<String> = None;
    let mut first_user: Option<String> = None;
    let mut cwd: Option<String> = None;

    for line_res in reader.lines().take(121) {
        let Ok(line) = line_res else { break };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };

        if cwd.is_none() {
            if let Some(c) = val.get("cwd").and_then(Value::as_str) {
                if !c.trim().is_empty() {
                    cwd = Some(c.trim().to_string());
                }
            }
        }

        let rec_type = val.get("type").and_then(Value::as_str).unwrap_or("");
        match rec_type {
            "summary" => {
                if let Some(s) = val.get("summary").and_then(Value::as_str) {
                    let clean = s.trim();
                    if !clean.is_empty() {
                        summary = Some(clean.to_string());
                    }
                }
            }
            "user" if first_user.is_none() => {
                let raw_text = val
                    .get("message")
                    .and_then(|m| m.get("content"))
                    .map(extract_message_text)
                    .unwrap_or_default();
                let cleaned = strip_peer_header(&raw_text);
                if !is_probe_prompt(&cleaned) {
                    first_user = Some(cleaned);
                }
            }
            _ => {}
        }

        if summary.is_some() && first_user.is_some() && cwd.is_some() {
            break;
        }
    }

    if first_user.is_none() && summary.is_none() {
        return None;
    }

    let title_src = summary
        .as_deref()
        .or(first_user.as_deref())
        .unwrap_or(session_id);
    let preview_src = first_user.as_deref().unwrap_or(title_src);

    Some(PastConversation {
        id: session_id.to_string(),
        harness: "claude".to_string(),
        title: truncate_title(title_src, 64),
        preview: truncate_title(preview_src, 120),
        project_path: cwd,
        updated_at,
        size_bytes: Some(size_bytes),
        age_label: None,
    })
}

fn list_claude_conversations(project_path: Option<&str>, limit: usize) -> Vec<PastConversation> {
    let Some(home) = user_home_dir() else {
        return Vec::new();
    };
    let projects_root = home.join(".claude").join("projects");
    if !projects_root.is_dir() {
        return Vec::new();
    }

    let target_slug = project_path
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(claude_project_slug);

    let Ok(dir_entries) = fs::read_dir(&projects_root) else {
        return Vec::new();
    };

    let mut candidate_files: Vec<(u64, PathBuf, String)> = Vec::new();
    for entry in dir_entries.flatten() {
        let dir_path = entry.path();
        if !dir_path.is_dir() {
            continue;
        }
        let name_lower = entry.file_name().to_string_lossy().to_ascii_lowercase();
        if let Some(ref slug) = target_slug {
            if name_lower != *slug {
                continue;
            }
        }
        if let Ok(files) = fs::read_dir(&dir_path) {
            for f in files.flatten() {
                let p = f.path();
                if p.extension().and_then(|e| e.to_str()) != Some("jsonl") {
                    continue;
                }
                let Some(stem) = p.file_stem().and_then(|s| s.to_str()).map(str::to_string) else {
                    continue;
                };
                if !is_safe_session_id(&stem) {
                    continue;
                }
                let mtime = f
                    .metadata()
                    .ok()
                    .and_then(|m| m.modified().ok())
                    .map(system_time_to_ms)
                    .unwrap_or(0);
                candidate_files.push((mtime, p, stem));
            }
        }
    }

    // Sort newest first and inspect up to limit * 4 files to skip probe transcripts efficiently.
    candidate_files.sort_by(|a, b| b.0.cmp(&a.0));

    let mut results = Vec::new();
    let max_scan = limit.saturating_mul(4).max(60);
    for (_, path, sid) in candidate_files.into_iter().take(max_scan) {
        if results.len() >= limit {
            break;
        }
        if let Some(item) = parse_claude_transcript_meta(&path, &sid) {
            results.push(item);
        }
    }
    results
}

fn looks_like_uuid(token: &str) -> bool {
    let parts: Vec<&str> = token.split('-').collect();
    parts.len() == 5
        && parts[0].len() == 8
        && parts[1].len() == 4
        && parts[2].len() == 4
        && parts[3].len() == 4
        && parts[4].len() == 12
        && parts
            .iter()
            .all(|p| p.chars().all(|c| c.is_ascii_hexdigit()))
}

fn is_date_token(tok: &str) -> bool {
    let b = tok.as_bytes();
    b.len() == 10
        && b[4] == b'-'
        && b[7] == b'-'
        && b[..4].iter().all(u8::is_ascii_digit)
        && b[5..7].iter().all(u8::is_ascii_digit)
        && b[8..10].iter().all(u8::is_ascii_digit)
}

fn is_time_token(tok: &str) -> bool {
    let b = tok.as_bytes();
    (b.len() == 5 || b.len() == 8)
        && b[2] == b':'
        && b[..2].iter().all(u8::is_ascii_digit)
        && b[3..5].iter().all(u8::is_ascii_digit)
        && (b.len() == 5 || (b[5] == b':' && b[6..8].iter().all(u8::is_ascii_digit)))
}

fn is_numeric_size_token(tok: &str) -> bool {
    let tl = tok.to_ascii_lowercase();
    if tl.ends_with("mb") || tl.ends_with("kb") || tl.ends_with("gb") {
        let num = &tl[..tl.len() - 2];
        return !num.is_empty() && num.chars().all(|c| c.is_ascii_digit() || c == '.');
    }
    if tl.ends_with('b') && tl.len() > 1 {
        let num = &tl[..tl.len() - 1];
        return num.chars().all(|c| c.is_ascii_digit() || c == '.');
    }
    // Plain numeric column like "480.0" or "3.2"
    !tl.is_empty()
        && tl.chars().all(|c| c.is_ascii_digit() || c == '.')
        && tl.contains('.')
}

fn is_status_token(tok: &str) -> bool {
    matches!(
        tok.to_ascii_lowercase().as_str(),
        "idle" | "running" | "active" | "waiting" | "done" | "error" | "paused" | "completed"
    )
}

pub fn parse_agy_conversations_output(output: &str, now_ms: u64) -> Vec<PastConversation> {
    let mut items = Vec::new();
    let mut order_idx: u64 = 0;

    for line in output.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let lower = trimmed.to_ascii_lowercase();
        if lower.starts_with("id ") || lower.starts_with("conversation") || lower.starts_with("---") {
            continue;
        }

        // Split into whitespace tokens so we handle both fixed-width table and TSV rows.
        let cols: Vec<&str> = trimmed.split_whitespace().collect();

        let Some(uuid_pos) = cols.iter().position(|c| looks_like_uuid(c)) else {
            continue;
        };
        let id = cols[uuid_pos].to_string();

        // Collect all tokens after the UUID first (standard table layout: ID SIZE DATE TIME STATUS TITLE...).
        let rest: Vec<&str> = if uuid_pos + 1 < cols.len() {
            cols[uuid_pos + 1..].to_vec()
        } else {
            cols[..uuid_pos].to_vec()
        };

        let mut i = 0usize;
        let mut date_part: Option<&str> = None;
        let mut time_part: Option<&str> = None;
        let mut age_label: Option<String> = None;

        // Parse leading structured columns (size, date, time, relative age, status) before the title.
        while i < rest.len() {
            let tok = rest[i];
            if is_numeric_size_token(tok) {
                i += 1;
                continue;
            }
            if date_part.is_none() && is_date_token(tok) {
                date_part = Some(tok);
                i += 1;
                continue;
            }
            if time_part.is_none() && is_time_token(tok) {
                time_part = Some(tok);
                i += 1;
                continue;
            }
            if is_status_token(tok) {
                i += 1;
                continue;
            }
            if tok.eq_ignore_ascii_case("ago") {
                i += 1;
                continue;
            }
            if i + 1 < rest.len() && rest[i + 1].eq_ignore_ascii_case("ago") {
                age_label = Some(format!("{} ago", tok));
                i += 2;
                continue;
            }
            break;
        }

        if age_label.is_none() {
            age_label = match (date_part, time_part) {
                (Some(d), Some(t)) => Some(format!("{} {}", d, t)),
                (Some(d), None) => Some(d.to_string()),
                (None, Some(t)) => Some(t.to_string()),
                (None, None) => None,
            };
        }

        let title_raw = rest[i..].join(" ");
        let title = if title_raw.trim().is_empty() {
            format!("agy {}", &id[..id.len().min(8)])
        } else {
            truncate_title(&title_raw, 80)
        };

        // Preserve CLI sort order when exact timestamps aren't parsed.
        let synthetic_ts = now_ms.saturating_sub(order_idx);
        order_idx += 1;

        items.push(PastConversation {
            id,
            harness: "agy".to_string(),
            title,
            preview: title_raw.trim().to_string(),
            project_path: None,
            updated_at: synthetic_ts,
            size_bytes: None,
            age_label,
        });
    }

    items
}

fn list_agy_conversations(limit: usize) -> Vec<PastConversation> {
    let args = vec![
        "conversations".to_string(),
        "list".to_string(),
        "--sort".to_string(),
        "age".to_string(),
        "--limit".to_string(),
        limit.to_string(),
    ];
    let Ok(output) = adapters::run_quick_command("agy", &args) else {
        return Vec::new();
    };
    let now_ms = system_time_to_ms(SystemTime::now());
    parse_agy_conversations_output(&output, now_ms)
}

#[tauri::command]
pub async fn list_past_conversations(
    project_path: Option<String>,
    harness: Option<String>,
    limit: Option<usize>,
) -> Vec<PastConversation> {
    let max_items = limit.unwrap_or(30).clamp(1, 100);
    tauri::async_runtime::spawn_blocking(move || {
        let filter = harness.as_deref().unwrap_or("all");
        let mut items = Vec::new();
        if filter == "all" || filter == "claude" {
            items.extend(list_claude_conversations(project_path.as_deref(), max_items));
        }
        if filter == "all" || filter == "agy" {
            items.extend(list_agy_conversations(max_items));
        }
        items.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
        items.truncate(max_items.saturating_mul(2));
        items
    })
    .await
    .unwrap_or_default()
}

fn find_claude_transcript_path(session_id: &str, project_path: Option<&str>) -> Option<PathBuf> {
    let home = user_home_dir()?;
    let projects_root = home.join(".claude").join("projects");
    let filename = format!("{}.jsonl", session_id);

    if let Some(proj) = project_path.map(str::trim).filter(|s| !s.is_empty()) {
        let slug = claude_project_slug(proj);
        if let Ok(dirs) = fs::read_dir(&projects_root) {
            for d in dirs.flatten() {
                if d.file_name().to_string_lossy().to_ascii_lowercase() == slug {
                    let candidate = d.path().join(&filename);
                    if candidate.is_file() {
                        return Some(candidate);
                    }
                }
            }
        }
    }

    if let Ok(dirs) = fs::read_dir(&projects_root) {
        for d in dirs.flatten() {
            let candidate = d.path().join(&filename);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

#[tauri::command]
pub async fn load_claude_transcript(
    session_id: String,
    project_path: Option<String>,
) -> Result<Vec<TranscriptMessage>, String> {
    if !is_safe_session_id(&session_id) {
        return Err("Invalid session ID.".to_string());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let Some(path) = find_claude_transcript_path(&session_id, project_path.as_deref()) else {
            return Err(format!("Transcript not found for session '{}'.", session_id));
        };
        let file =
            fs::File::open(&path).map_err(|e| format!("Failed to open transcript: {}", e))?;
        let reader = BufReader::new(file);
        let fallback_ts = fs::metadata(&path)
            .ok()
            .and_then(|m| m.modified().ok())
            .map(system_time_to_ms)
            .unwrap_or(0);

        let mut messages: VecDeque<TranscriptMessage> = VecDeque::with_capacity(200);
        for line in reader.lines().map_while(Result::ok) {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
                continue;
            };
            let rec_type = val.get("type").and_then(Value::as_str).unwrap_or("");
            if rec_type != "user" && rec_type != "assistant" {
                continue;
            }
            let raw_text = val
                .get("message")
                .and_then(|m| m.get("content"))
                .map(extract_message_text)
                .unwrap_or_default();
            let text = if rec_type == "user" {
                strip_peer_header(&raw_text)
            } else {
                raw_text.trim().to_string()
            };
            if text.is_empty() || (rec_type == "user" && is_probe_prompt(&text)) {
                continue;
            }
            if let Some(last) = messages.back_mut() {
                if last.role == rec_type && last.content == text {
                    continue;
                }
            }
            // Keep at most the most recent 200 messages while streaming so old entries are evicted immediately.
            if messages.len() >= 200 {
                messages.pop_front();
            }
            messages.push_back(TranscriptMessage {
                role: rec_type.to_string(),
                content: text,
                created_at: fallback_ts,
            });
        }

        Ok(messages.into_iter().collect())
    })
    .await
    .map_err(|e| format!("Transcript load task failed: {}", e))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn truncates_titles_at_character_boundaries() {
        assert_eq!(truncate_title("  \n友達🙂", 3), "友達🙂");
        assert_eq!(truncate_title("友達🙂!", 3), "友達…");
        assert_eq!(truncate_title("hello", 0), "");
    }

    #[test]
    fn keeps_short_transcripts_but_filters_probes() {
        let path = env::temp_dir().join(format!("zenith_history_{}.jsonl", std::process::id()));
        fs::write(&path, r#"{"type":"user","message":{"content":"Hi"}}"#).unwrap();
        let item = parse_claude_transcript_meta(&path, "test").unwrap();
        assert_eq!(item.title, "Hi");
        fs::write(&path, r#"{"type":"user","message":{"content":"/usage"}}"#).unwrap();
        assert!(parse_claude_transcript_meta(&path, "test").is_none());
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn filters_probe_prompts() {
        assert!(is_probe_prompt("/usage"));
        assert!(is_probe_prompt(" /MODEL "));
        assert!(is_probe_prompt("<command-name>/usage</command-name>"));
        assert!(!is_probe_prompt("Please fix the button margins"));
    }

    #[test]
    fn parses_agy_conversations_list_lines() {
        let sample = "\
ID\tSIZE\tAGE\tTITLE
12345678-1234-1234-1234-1234567890ab\t12KB\t2h ago\tFix sidebar layout
abcdef01-2345-6789-abcd-ef0123456789\t480.0\t2026-12-26 19:01\tidle\tReply with JSON
";
        let items = parse_agy_conversations_output(sample, 1_000_000);
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].id, "12345678-1234-1234-1234-1234567890ab");
        assert_eq!(items[0].title, "Fix sidebar layout");
        assert_eq!(items[0].age_label.as_deref(), Some("2h ago"));
        assert_eq!(items[1].id, "abcdef01-2345-6789-abcd-ef0123456789");
        assert_eq!(items[1].title, "Reply with JSON");
        assert_eq!(items[1].age_label.as_deref(), Some("2026-12-26 19:01"));
    }

    #[test]
    fn rejects_unsafe_session_ids() {
        assert!(is_safe_session_id("60df1795-f066-4aac-9444-ae6f0efb9d4b"));
        assert!(!is_safe_session_id("../secret"));
        assert!(!is_safe_session_id("a/b"));
        assert!(!is_safe_session_id(""));
    }
}
