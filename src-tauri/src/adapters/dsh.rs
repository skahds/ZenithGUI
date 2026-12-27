use super::{NormalizedEvent, UsagePatch};
use serde_json::{json, Value};

/// Default context window for DeepSeek V4.1 Flash (1M tokens).
const DEFAULT_CONTEXT_LIMIT: u64 = 1_000_000;

pub struct DshParseState {
    pub session_id: String,
    pub model: String,
    pub cwd: String,
    pub emitted_init: bool,
    pub accumulated_text: String,
    pub total_input_tokens: u64,
    pub total_output_tokens: u64,
    pub last_step_input_tokens: u64,
    pub last_tool_names: std::collections::HashMap<String, String>,
}

impl DshParseState {
    pub fn new(model: &str, cwd: &str) -> Self {
        Self {
            session_id: String::new(),
            model: if model.trim().is_empty() {
                "deepseek-v4-1-flash-1214".to_string()
            } else {
                model.trim().to_string()
            },
            cwd: cwd.to_string(),
            emitted_init: false,
            accumulated_text: String::new(),
            total_input_tokens: 0,
            total_output_tokens: 0,
            last_step_input_tokens: 0,
            last_tool_names: std::collections::HashMap::new(),
        }
    }
}

/// Build safe subprocess arguments for `dsh --profile headless --json`.
/// Uses `-` to read the prompt from stdin so newlines and special characters
/// never go through shell escaping on Windows (`cmd.exe /C dsh.cmd`).
pub fn build_run_args(
    session_id: Option<&str>,
    approval_mode: Option<&str>,
) -> Vec<String> {
    let mut args = vec![
        "--profile".to_string(),
        "headless".to_string(),
        "--json".to_string(),
    ];

    if let Some(sid) = session_id.map(str::trim).filter(|s| !s.is_empty()) {
        args.push("--session-id".to_string());
        args.push(sid.to_string());
    }

    match approval_mode.unwrap_or("ask").trim() {
        "bypass" => {
            args.push("--permission-mode".to_string());
            args.push("danger-full-access".to_string());
            args.push("--approval-policy".to_string());
            args.push("never".to_string());
        }
        "auto" | "auto_edit" => {
            args.push("--permission-mode".to_string());
            args.push("workspace-write".to_string());
            args.push("--approval-policy".to_string());
            args.push("never".to_string());
        }
        "plan" => {
            args.push("--permission-mode".to_string());
            args.push("read-only".to_string());
            args.push("--approval-policy".to_string());
            args.push("ask".to_string());
        }
        _ => {
            args.push("--permission-mode".to_string());
            args.push("workspace-write".to_string());
            args.push("--approval-policy".to_string());
            args.push("ask".to_string());
        }
    }

    args.push("-".to_string());
    args
}

pub fn parse_line(line: &str, state: &mut DshParseState) -> Vec<NormalizedEvent> {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }

    let val: Value = match serde_json::from_str(trimmed) {
        Ok(v) => v,
        Err(_) => return Vec::new(),
    };

    let event_type = val.get("type").and_then(|v| v.as_str()).unwrap_or("");
    let mut out = Vec::new();

    match event_type {
        "session" => {
            let sid = val
                .get("sessionId")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let cwd = val
                .get("cwd")
                .and_then(|v| v.as_str())
                .unwrap_or(&state.cwd)
                .to_string();
            if !sid.is_empty() {
                state.session_id = sid.clone();
            }
            if !cwd.is_empty() {
                state.cwd = cwd.clone();
            }
            if !state.emitted_init {
                state.emitted_init = true;
                out.push(NormalizedEvent::Init {
                    session_id: state.session_id.clone(),
                    harness: "dsh".to_string(),
                    model: state.model.clone(),
                    cwd: state.cwd.clone(),
                });
            }
        }
        "thinking" => {
            if let Some(text) = val.get("text").and_then(|v| v.as_str()) {
                if !text.is_empty() {
                    out.push(NormalizedEvent::ThinkingDelta {
                        text: text.to_string(),
                    });
                }
            }
        }
        "text" => {
            if let Some(text) = val.get("text").and_then(|v| v.as_str()) {
                if !text.is_empty() {
                    state.accumulated_text.push_str(text);
                    out.push(NormalizedEvent::MessageDelta {
                        text: text.to_string(),
                    });
                }
            }
        }
        "tool_call" => {
            let id = val
                .get("callId")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let name = val
                .get("tool")
                .and_then(|v| v.as_str())
                .unwrap_or("tool")
                .to_string();
            let input = val.get("input").cloned().unwrap_or_else(|| json!({}));
            if !id.is_empty() {
                state.last_tool_names.insert(id.clone(), name.clone());
            }
            out.push(NormalizedEvent::ToolUse { id, name, input });
        }
        "tool_result" => {
            let id = val
                .get("callId")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let name = state
                .last_tool_names
                .get(&id)
                .cloned()
                .unwrap_or_else(|| "tool".to_string());
            let status = val.get("status").and_then(|v| v.as_str()).unwrap_or("");
            let is_error = status == "error" || val.get("error").is_some();
            let output = val
                .get("result")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string())
                .or_else(|| {
                    val.get("error")
                        .map(|e| serde_json::to_string_pretty(e).unwrap_or_else(|_| e.to_string()))
                })
                .unwrap_or_default();

            out.push(NormalizedEvent::ToolResult {
                id,
                name,
                output,
                is_error: if is_error { Some(true) } else { None },
            });
        }
        "status" => {
            let phase = val.get("phase").and_then(|v| v.as_str()).unwrap_or("");
            if phase == "step_end" {
                if let Some(usage) = val.get("usage") {
                    let input_tokens = usage.get("inputTokens").and_then(|v| v.as_u64()).unwrap_or(0);
                    let output_tokens = usage.get("outputTokens").and_then(|v| v.as_u64()).unwrap_or(0);
                    let cache_read = usage.get("cacheReadTokens").and_then(|v| v.as_u64()).unwrap_or(0);
                    let cache_write = usage.get("cacheWriteTokens").and_then(|v| v.as_u64()).unwrap_or(0);

                    state.total_input_tokens += input_tokens;
                    state.total_output_tokens += output_tokens;
                    state.last_step_input_tokens = input_tokens + cache_read + cache_write;

                    out.push(NormalizedEvent::Usage {
                        stats: UsagePatch {
                            input_tokens: Some(state.total_input_tokens),
                            output_tokens: Some(state.total_output_tokens),
                            context_used: Some(state.last_step_input_tokens + output_tokens),
                            context_limit: Some(DEFAULT_CONTEXT_LIMIT),
                            cost_usd: None,
                        },
                    });
                }
            } else if phase == "turn_end" {
                if let Some(reason) = val.get("reason") {
                    if let Some(message) = extract_error_reason(reason) {
                        out.push(NormalizedEvent::Error { message });
                    }
                }
            }
        }
        "final" => {
            if let Some(sid) = val.get("sessionId").and_then(|v| v.as_str()) {
                if !sid.is_empty() && state.session_id.is_empty() {
                    state.session_id = sid.to_string();
                }
            }
            let text = val
                .get("text")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            if state.accumulated_text.is_empty() && !text.is_empty() {
                state.accumulated_text = text.clone();
                out.push(NormalizedEvent::MessageDelta { text: text.clone() });
            }
            let final_text = if !text.is_empty() {
                text
            } else {
                state.accumulated_text.clone()
            };
            if !final_text.is_empty() {
                out.push(NormalizedEvent::MessageDone { text: final_text });
            }
        }
        _ => {}
    }

    out
}

fn extract_error_reason(reason: &Value) -> Option<String> {
    let kind = reason.get("kind").and_then(|v| v.as_str()).unwrap_or("");
    if kind != "error" && kind != "failed" {
        return None;
    }

    if let Some(msg) = reason.get("message").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
        return Some(msg.to_string());
    }

    if let Some(err) = reason.get("error") {
        if let Some(msg) = err.as_str().filter(|s| !s.is_empty()) {
            return Some(msg.to_string());
        }
        if err.is_object() {
            let code = err.get("code").and_then(|v| v.as_str()).filter(|s| !s.is_empty());
            let msg = err.get("message").and_then(|v| v.as_str()).filter(|s| !s.is_empty());
            match (code, msg) {
                (Some(c), Some(m)) => return Some(format!("{}: {}", c, m)),
                (None, Some(m)) => return Some(m.to_string()),
                _ => return Some(err.to_string()),
            }
        }
    }

    Some(format!("dsh turn ended with status: {}", kind))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_bypass_args_with_danger_full_access() {
        let args = build_run_args(Some("sid-123"), Some("bypass"));
        assert!(args
            .windows(2)
            .any(|w| w == ["--permission-mode", "danger-full-access"]));
        assert!(args
            .windows(2)
            .any(|w| w == ["--approval-policy", "never"]));
        assert!(args.windows(2).any(|w| w == ["--session-id", "sid-123"]));
        let pm_idx = args
            .iter()
            .position(|a| a == "--permission-mode")
            .unwrap();
        let ap_idx = args
            .iter()
            .position(|a| a == "--approval-policy")
            .unwrap();
        assert!(pm_idx < ap_idx);
        assert_eq!(args.last().map(String::as_str), Some("-"));
    }

    #[test]
    fn builds_other_approval_modes() {
        let auto_args = build_run_args(None, Some("auto"));
        assert!(auto_args
            .windows(2)
            .any(|w| w == ["--permission-mode", "workspace-write"]));
        assert!(auto_args
            .windows(2)
            .any(|w| w == ["--approval-policy", "never"]));

        let plan_args = build_run_args(None, Some("plan"));
        assert!(plan_args
            .windows(2)
            .any(|w| w == ["--permission-mode", "read-only"]));
        assert!(plan_args
            .windows(2)
            .any(|w| w == ["--approval-policy", "ask"]));

        let ask_args = build_run_args(None, None);
        assert!(ask_args
            .windows(2)
            .any(|w| w == ["--permission-mode", "workspace-write"]));
        assert!(ask_args
            .windows(2)
            .any(|w| w == ["--approval-policy", "ask"]));
    }

    #[test]
    fn parses_nested_turn_end_error_object() {
        let mut state = DshParseState::new("deepseek-v4-1-flash-1214", ".");
        let line = r#"{"type":"status","phase":"turn_end","turn":1,"reason":{"kind":"error","error":{"message":"no credential for provider route \"kenari\"","code":"MISSING_CREDENTIAL"}}}"#;
        let events = parse_line(line, &mut state);
        assert_eq!(events.len(), 1);
        match &events[0] {
            NormalizedEvent::Error { message } => {
                assert!(message.contains("MISSING_CREDENTIAL"));
                assert!(message.contains("kenari"));
            }
            _ => panic!("expected Error event"),
        }
    }
}
