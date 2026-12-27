use super::{NormalizedEvent, UsagePatch};
use serde_json::{json, Value};

pub struct ClaudeParseState {
    pub default_model: String,
    pub default_cwd: String,
    pub init_emitted: bool,
    pub saw_partial_delta: bool,
    pub saw_thinking_delta: bool,
    pub streamed_text: String,
    pub last_tool_names: std::collections::HashMap<String, String>,
}

impl ClaudeParseState {
    pub fn new(default_model: &str, default_cwd: &str) -> Self {
        Self {
            default_model: default_model.to_string(),
            default_cwd: default_cwd.to_string(),
            init_emitted: false,
            saw_partial_delta: false,
            saw_thinking_delta: false,
            streamed_text: String::new(),
            last_tool_names: std::collections::HashMap::new(),
        }
    }
}

pub fn build_interactive_user_message(prompt: &str) -> String {
    serde_json::to_string(&json!({
        "type": "user",
        "message": {
            "role": "user",
            "content": prompt
        }
    }))
    .unwrap_or_default()
}

pub fn build_control_response(
    request_id: &str,
    decision: &str,
    original_input: &Value,
) -> String {
    let response_body = if decision == "deny" {
        json!({
            "behavior": "deny",
            "message": "User declined permission."
        })
    } else {
        json!({
            "behavior": "allow",
            "updatedInput": original_input
        })
    };
    serde_json::to_string(&json!({
        "type": "control_response",
        "response": {
            "subtype": "success",
            "request_id": request_id,
            "response": response_body
        }
    }))
    .unwrap_or_default()
}

pub fn build_run_args(
    _prompt: &str,
    model: &str,
    session_id: Option<&str>,
    approval_mode: Option<&str>,
    allowed_tools: Option<&str>,
    effort: Option<&str>,
) -> Vec<String> {
    let mut args = vec![
        "-p".to_string(),
        "--input-format".to_string(),
        "stream-json".to_string(),
        "--output-format".to_string(),
        "stream-json".to_string(),
        "--permission-prompts".to_string(),
        "host".to_string(),
        "--verbose".to_string(),
        "--include-partial-messages".to_string(),
    ];
    if !model.trim().is_empty() {
        args.push("--model".to_string());
        args.push(model.trim().to_string());
    }
    if let Some(level) = effort.map(str::trim).filter(|s| !s.is_empty()) {
        args.push("--effort".to_string());
        args.push(level.to_string());
    }
    if let Some(sid) = session_id.filter(|s| !s.trim().is_empty()) {
        args.push("--resume".to_string());
        args.push(sid.trim().to_string());
    }
    match approval_mode.unwrap_or("ask").trim() {
        "plan" => {
            args.push("--permission-mode".to_string());
            args.push("plan".to_string());
        }
        "auto_edit" => {
            args.push("--permission-mode".to_string());
            args.push("acceptEdits".to_string());
        }
        "auto" => {
            args.push("--permission-mode".to_string());
            args.push("auto".to_string());
        }
        "bypass" => {
            args.push("--permission-mode".to_string());
            args.push("bypassPermissions".to_string());
        }
        _ => {}
    }
    if let Some(tools) = allowed_tools {
        let cleaned: Vec<&str> = tools
            .split([',', '\n'])
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect();
        if !cleaned.is_empty() {
            args.push("--allowedTools".to_string());
            args.push(cleaned.join(","));
        }
    }
    args
}

pub fn build_compact_args(model: &str, session_id: Option<&str>) -> Vec<String> {
    let mut args = vec![
        "-p".to_string(),
        "/compact".to_string(),
        "--output-format".to_string(),
        "stream-json".to_string(),
        "--verbose".to_string(),
    ];
    if !model.trim().is_empty() {
        args.push("--model".to_string());
        args.push(model.trim().to_string());
    }
    if let Some(sid) = session_id.filter(|s| !s.trim().is_empty()) {
        args.push("--resume".to_string());
        args.push(sid.trim().to_string());
    }
    args
}

fn content_to_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Array(arr) => arr
            .iter()
            .filter_map(|item| item.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join("\n"),
        Value::Null => String::new(),
        other => serde_json::to_string_pretty(other).unwrap_or_else(|_| other.to_string()),
    }
}

fn parse_usage_obj(u: &Value, total_cost_usd: Option<f64>) -> Option<UsagePatch> {
    let input = u.get("input_tokens").and_then(Value::as_u64);
    let cache_read = u.get("cache_read_input_tokens").and_then(Value::as_u64).unwrap_or(0);
    let cache_create = u
        .get("cache_creation_input_tokens")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let output = u.get("output_tokens").and_then(Value::as_u64);

    let total_in = input.map(|i| i + cache_read + cache_create);
    let context_used = match (total_in, output) {
        (Some(i), Some(o)) => Some(i + o),
        (Some(i), None) => Some(i),
        _ => None,
    };

    if total_in.is_none() && output.is_none() && total_cost_usd.is_none() {
        return None;
    }

    Some(UsagePatch {
        input_tokens: total_in,
        output_tokens: output,
        context_used,
        context_limit: Some(300_000),
        cost_usd: total_cost_usd,
    })
}

pub fn format_model_label(model_id: &str) -> String {
    let trimmed = model_id.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let parts: Vec<&str> = trimmed.split('-').collect();
    let mut words: Vec<String> = Vec::new();
    let mut nums: Vec<&str> = Vec::new();

    for part in parts {
        // Skip trailing YYYYMMDD date stamps
        if part.len() == 8 && part.chars().all(|c| c.is_ascii_digit()) {
            continue;
        }
        if part.chars().all(|c| c.is_ascii_digit()) && !part.is_empty() {
            nums.push(part);
        } else {
            if !nums.is_empty() {
                words.push(nums.join("."));
                nums.clear();
            }
            let mut chars = part.chars();
            if let Some(first) = chars.next() {
                words.push(format!("{}{}", first.to_ascii_uppercase(), chars.as_str()));
            }
        }
    }
    if !nums.is_empty() {
        words.push(nums.join("."));
    }
    if words.is_empty() {
        trimmed.to_string()
    } else {
        words.join(" ")
    }
}

pub fn parse_effort_levels(help_output: &str) -> Vec<String> {
    let lines: Vec<&str> = help_output.lines().collect();
    for (idx, line) in lines.iter().enumerate() {
        if line.contains("--effort ") {
            let mut combined = line.to_string();
            for next in lines.iter().skip(idx + 1).take(3) {
                let t = next.trim();
                if t.is_empty() || t.starts_with('-') {
                    break;
                }
                combined.push(' ');
                combined.push_str(t);
            }
            if let (Some(start), Some(end)) = (combined.find('('), combined.rfind(')')) {
                if end > start {
                    let levels: Vec<String> = combined[start + 1..end]
                        .split(',')
                        .map(|s| s.trim().to_ascii_lowercase())
                        .filter(|s| !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '-'))
                        .collect();
                    if !levels.is_empty() {
                        return levels;
                    }
                }
            }
        }
    }
    Vec::new()
}

pub fn extract_init_model(output: &str) -> Option<String> {
    for line in output.lines() {
        let trimmed = line.trim();
        if !trimmed.starts_with('{') {
            continue;
        }
        if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
            if val.get("type").and_then(Value::as_str) == Some("system")
                && val.get("subtype").and_then(Value::as_str) == Some("init")
            {
                if let Some(m) = val.get("model").and_then(Value::as_str) {
                    let clean = m.trim();
                    if !clean.is_empty() {
                        return Some(clean.to_string());
                    }
                }
            }
        }
    }
    None
}

pub fn is_result_line(line: &str) -> bool {
    serde_json::from_str::<Value>(line.trim())
        .ok()
        .and_then(|v| v.get("type").and_then(Value::as_str).map(|t| t == "result"))
        .unwrap_or(false)
}

pub fn parse_line(line: &str, state: &mut ClaudeParseState) -> Vec<NormalizedEvent> {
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
        "system" => {
            let subtype = val.get("subtype").and_then(Value::as_str).unwrap_or("");
            if subtype == "init" || !state.init_emitted {
                if let Some(sid) = val.get("session_id").and_then(Value::as_str) {
                    state.init_emitted = true;
                    events.push(NormalizedEvent::Init {
                        session_id: sid.to_string(),
                        harness: "claude".to_string(),
                        model: val
                            .get("model")
                            .and_then(Value::as_str)
                            .unwrap_or(&state.default_model)
                            .to_string(),
                        cwd: val
                            .get("cwd")
                            .and_then(Value::as_str)
                            .unwrap_or(&state.default_cwd)
                            .to_string(),
                    });
                }
            }
        }
        "stream_event" => {
            if let Some(inner) = val.get("event") {
                let inner_type = inner.get("type").and_then(Value::as_str).unwrap_or("");
                if inner_type == "content_block_delta" {
                    if let Some(delta) = inner.get("delta") {
                        match delta.get("type").and_then(Value::as_str) {
                            Some("text_delta") => {
                                if let Some(text) = delta.get("text").and_then(Value::as_str) {
                                    if !text.is_empty() {
                                        state.saw_partial_delta = true;
                                        state.streamed_text.push_str(text);
                                        events.push(NormalizedEvent::MessageDelta {
                                            text: text.to_string(),
                                        });
                                    }
                                }
                            }
                            Some("thinking_delta") => {
                                if let Some(text) = delta.get("thinking").and_then(Value::as_str) {
                                    if !text.is_empty() {
                                        state.saw_thinking_delta = true;
                                        events.push(NormalizedEvent::ThinkingDelta {
                                            text: text.to_string(),
                                        });
                                    }
                                }
                            }
                            _ => {}
                        }
                    }
                }
            }
        }
        "control_request" => {
            let request_id = val
                .get("request_id")
                .and_then(Value::as_str)
                .unwrap_or("claude-perm")
                .to_string();
            if let Some(req) = val.get("request") {
                if req.get("subtype").and_then(Value::as_str) == Some("can_use_tool") {
                    let tool_name = req
                        .get("tool_name")
                        .and_then(Value::as_str)
                        .unwrap_or("tool")
                        .to_string();
                    let input = req.get("input").cloned().unwrap_or_else(|| json!({}));
                    let reason = req
                        .get("description")
                        .or_else(|| req.get("reason"))
                        .and_then(Value::as_str)
                        .map(str::to_string);
                    events.push(NormalizedEvent::PermissionRequest {
                        request_id,
                        tool_name,
                        input,
                        reason,
                    });
                }
            }
        }
        "assistant" => {
            if let Some(msg) = val.get("message") {
                if let Some(blocks) = msg.get("content").and_then(Value::as_array) {
                    for block in blocks {
                        let btype = block.get("type").and_then(Value::as_str).unwrap_or("");
                        match btype {
                            "thinking" => {
                                if !state.saw_thinking_delta {
                                    if let Some(text) = block.get("thinking").and_then(Value::as_str) {
                                        if !text.is_empty() {
                                            events.push(NormalizedEvent::ThinkingDelta {
                                                text: text.to_string(),
                                            });
                                        }
                                    }
                                }
                            }
                            "text" => {
                                if !state.saw_partial_delta {
                                    if let Some(text) = block.get("text").and_then(Value::as_str) {
                                        if !text.is_empty() {
                                            state.streamed_text.push_str(text);
                                            events.push(NormalizedEvent::MessageDelta {
                                                text: text.to_string(),
                                            });
                                        }
                                    }
                                }
                            }
                            "tool_use" => {
                                let id = block
                                    .get("id")
                                    .and_then(Value::as_str)
                                    .unwrap_or("claude-tc")
                                    .to_string();
                                let name = block
                                    .get("name")
                                    .and_then(Value::as_str)
                                    .unwrap_or("tool")
                                    .to_string();
                                let input = block.get("input").cloned().unwrap_or_else(|| json!({}));
                                state.last_tool_names.insert(id.clone(), name.clone());
                                events.push(NormalizedEvent::ToolUse { id, name, input });
                            }
                            _ => {}
                        }
                    }
                }
                if let Some(usage) = msg.get("usage") {
                    if let Some(stats) = parse_usage_obj(usage, None) {
                        events.push(NormalizedEvent::Usage { stats });
                    }
                }
            }
        }
        "user" => {
            if let Some(blocks) = val
                .get("message")
                .and_then(|m| m.get("content"))
                .and_then(Value::as_array)
            {
                for block in blocks {
                    if block.get("type").and_then(Value::as_str) == Some("tool_result") {
                        let id = block
                            .get("tool_use_id")
                            .and_then(Value::as_str)
                            .unwrap_or("claude-tc")
                            .to_string();
                        let name = state
                            .last_tool_names
                            .get(&id)
                            .cloned()
                            .unwrap_or_else(|| "tool".to_string());
                        let output = block
                            .get("content")
                            .map(content_to_string)
                            .unwrap_or_default();
                        let is_error = block.get("is_error").and_then(Value::as_bool);
                        events.push(NormalizedEvent::ToolResult {
                            id,
                            name,
                            output,
                            is_error,
                        });
                    }
                }
            }
        }
        "result" => {
            let is_error = val.get("is_error").and_then(Value::as_bool).unwrap_or(false);
            let result_text = val.get("result").and_then(Value::as_str).unwrap_or("");
            if is_error {
                events.push(NormalizedEvent::Error {
                    message: if !result_text.is_empty() {
                        result_text.to_string()
                    } else {
                        "Claude Code returned an error.".to_string()
                    },
                });
            } else if !state.streamed_text.is_empty() {
                events.push(NormalizedEvent::MessageDone {
                    text: state.streamed_text.clone(),
                });
            } else if !result_text.is_empty() {
                events.push(NormalizedEvent::MessageDone {
                    text: result_text.to_string(),
                });
            }

            let cost = val.get("total_cost_usd").and_then(Value::as_f64);
            if let Some(usage) = val.get("usage") {
                if let Some(stats) = parse_usage_obj(usage, cost) {
                    events.push(NormalizedEvent::Usage { stats });
                }
            } else if cost.is_some() {
                events.push(NormalizedEvent::Usage {
                    stats: UsagePatch {
                        cost_usd: cost,
                        ..Default::default()
                    },
                });
            }
        }
        "error" => {
            let msg = val
                .get("error")
                .and_then(|e| e.get("message"))
                .or_else(|| val.get("message"))
                .and_then(Value::as_str)
                .unwrap_or("Claude Code stream error")
                .to_string();
            events.push(NormalizedEvent::Error { message: msg });
        }
        _ => {}
    }

    events
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_claude_args_with_verbose_and_resume() {
        let args = build_run_args(
            "explain main.rs",
            "claude-sonnet-4-6",
            Some("sid-abc"),
            Some("auto_edit"),
            Some("Read, Edit, Bash(git status)"),
            None,
        );
        assert_eq!(
            args,
            vec![
                "-p",
                "--input-format",
                "stream-json",
                "--output-format",
                "stream-json",
                "--permission-prompts",
                "host",
                "--verbose",
                "--include-partial-messages",
                "--model",
                "claude-sonnet-4-6",
                "--resume",
                "sid-abc",
                "--permission-mode",
                "acceptEdits",
                "--allowedTools",
                "Read,Edit,Bash(git status)"
            ]
        );
    }

    #[test]
    fn parses_claude_stream_json_sequence() {
        let mut st = ClaudeParseState::new("claude-sonnet-4-6", "D:\\proj");

        let e1 = parse_line(
            r#"{"type":"system","subtype":"init","session_id":"sess-1","model":"claude-sonnet-4-6","cwd":"D:\\proj"}"#,
            &mut st,
        );
        assert!(matches!(e1.first(), Some(NormalizedEvent::Init { session_id, .. }) if session_id == "sess-1"));

        let e2 = parse_line(
            r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"Hello"}}}"#,
            &mut st,
        );
        assert!(matches!(e2.first(), Some(NormalizedEvent::MessageDelta { text }) if text == "Hello"));

        let e3 = parse_line(
            r#"{"type":"assistant","message":{"content":[{"type":"tool_use","id":"tu_1","name":"Bash","input":{"command":"ls"}}]}}"#,
            &mut st,
        );
        assert!(matches!(e3.first(), Some(NormalizedEvent::ToolUse { id, name, .. }) if id == "tu_1" && name == "Bash"));

        let e4 = parse_line(
            r#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"tu_1","content":"src\nREADME.md","is_error":false}]}}"#,
            &mut st,
        );
        assert!(matches!(e4.first(), Some(NormalizedEvent::ToolResult { name, output, .. }) if name == "Bash" && output.contains("README.md")));

        let e5 = parse_line(
            r#"{"type":"result","is_error":false,"result":"Hello","total_cost_usd":0.0123,"usage":{"input_tokens":500,"output_tokens":80}}"#,
            &mut st,
        );
        assert!(e5.iter().any(|ev| matches!(ev, NormalizedEvent::Usage { stats } if stats.cost_usd == Some(0.0123) && stats.input_tokens == Some(500))));
    }

    #[test]
    fn builds_claude_auto_permission_mode_flag() {
        let args = build_run_args("hi", "sonnet", None, Some("auto"), None, None);
        assert!(args.windows(2).any(|w| w == ["--permission-mode", "auto"]));
    }

    #[test]
    fn builds_claude_effort_flag_and_parses_help_levels() {
        let args = build_run_args("hi", "claude-opus-5-6", None, None, None, Some("xhigh"));
        assert!(args.windows(2).any(|w| w == ["--effort", "xhigh"]));

        let help = "  --effort <level>                      Effort level for the current session\n                                        (low, medium, high, xhigh, max)\n  --env <var>                           Env var\n";
        assert_eq!(
            parse_effort_levels(help),
            vec!["low", "medium", "high", "xhigh", "max"]
        );
    }

    #[test]
    fn parses_thinking_delta_and_control_request() {
        let mut st = ClaudeParseState::new("sonnet", "D:\\proj");
        let e1 = parse_line(
            r#"{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"Planning steps"}}}"#,
            &mut st,
        );
        assert!(matches!(e1.first(), Some(NormalizedEvent::ThinkingDelta { text }) if text == "Planning steps"));

        let e2 = parse_line(
            r#"{"type":"control_request","request_id":"req-99","request":{"subtype":"can_use_tool","tool_name":"Bash","input":{"command":"npm test"}}}"#,
            &mut st,
        );
        assert!(matches!(e2.first(), Some(NormalizedEvent::PermissionRequest { request_id, tool_name, .. }) if request_id == "req-99" && tool_name == "Bash"));
    }

    #[test]
    fn detects_claude_result_line_for_stdin_close() {
        assert!(is_result_line(r#"{"type":"result","is_error":false,"result":"OK"}"#));
        assert!(!is_result_line(r#"{"type":"stream_event","event":{"type":"message_stop"}}"#));
        assert!(!is_result_line("not json"));
    }

    #[test]
    fn formats_claude_model_ids_and_extracts_init_model() {
        assert_eq!(format_model_label("claude-alpha-1-2"), "Claude Alpha 1.2");
        assert_eq!(
            format_model_label("claude-beta-3-5-20260101"),
            "Claude Beta 3.5"
        );
        let sample = r#"{"type":"system","subtype":"init","model":"claude-gamma-2-0"}"#;
        assert_eq!(
            extract_init_model(sample).as_deref(),
            Some("claude-gamma-2-0")
        );
    }
}
