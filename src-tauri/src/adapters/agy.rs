use super::{NormalizedEvent, UsagePatch};
use serde_json::{json, Value};
use std::collections::HashMap;

pub struct AgyParseState {
    pub default_model: String,
    pub default_cwd: String,
    pub init_emitted: bool,
    pub streamed_text: String,
    pub tool_counter: u64,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub last_context_used: Option<u64>,
    pub step_tool_ids: HashMap<u64, String>,
}

impl AgyParseState {
    pub fn new(default_model: &str, default_cwd: &str) -> Self {
        Self {
            default_model: default_model.to_string(),
            default_cwd: default_cwd.to_string(),
            init_emitted: false,
            streamed_text: String::new(),
            tool_counter: 0,
            input_tokens: 0,
            output_tokens: 0,
            last_context_used: None,
            step_tool_ids: HashMap::new(),
        }
    }

    fn next_tool_id(&mut self) -> String {
        self.tool_counter += 1;
        format!("agy-tc-{}", self.tool_counter)
    }
}

pub fn build_run_args(
    prompt: &str,
    model: &str,
    session_id: Option<&str>,
    approval_mode: Option<&str>,
    allowed_tools: Option<&str>,
) -> Vec<String> {
    let mut args = vec![
        "-p".to_string(),
        prompt.to_string(),
        "--output-format".to_string(),
        "stream-json".to_string(),
    ];
    if !model.trim().is_empty() {
        args.push("--model".to_string());
        args.push(model.trim().to_string());
    }
    if let Some(sid) = session_id.filter(|s| !s.trim().is_empty()) {
        args.push("--conversation".to_string());
        args.push(sid.trim().to_string());
    }
    match approval_mode.unwrap_or("ask").trim() {
        "plan" => {
            args.push("--mode".to_string());
            args.push("plan".to_string());
        }
        "auto_edit" => {
            args.push("--mode".to_string());
            args.push("accept-edits".to_string());
        }
        "auto" => {
            args.push("--mode".to_string());
            args.push("auto".to_string());
        }
        "bypass" => {
            args.push("--dangerously-skip-permissions".to_string());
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
            args.push("--allowed-tools".to_string());
            args.push(cleaned.join(","));
        }
    }
    args
}

pub fn build_compact_args(model: &str, session_id: Option<&str>) -> Vec<String> {
    build_run_args("/compact", model, session_id, None, None)
}

pub fn parse_models_output(output: &str) -> Vec<super::ModelOption> {
    let mut models = Vec::new();
    for line in output.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Some((id_part, label_part)) = trimmed.split_once('\t') {
            let id = id_part.trim();
            let label = label_part.trim();
            if !id.is_empty() && !id.contains(' ') {
                models.push(super::ModelOption {
                    id: id.to_string(),
                    label: if label.is_empty() {
                        id.to_string()
                    } else {
                        label.to_string()
                    },
                    efforts: None,
                });
            }
        }
    }
    models
}

fn value_to_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Null => String::new(),
        other => serde_json::to_string_pretty(other).unwrap_or_else(|_| other.to_string()),
    }
}

fn extract_usage_from_obj(u: &Value, state: &mut AgyParseState, is_step: bool) -> Option<UsagePatch> {
    if !u.is_object() {
        return None;
    }

    let in_tok = u
        .get("input_tokens")
        .or_else(|| u.get("inputTokens"))
        .or_else(|| u.get("prompt_tokens"))
        .and_then(Value::as_u64);
    let cache_read = u
        .get("cache_read_tokens")
        .or_else(|| u.get("cache_read_input_tokens"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let out_tok = u
        .get("output_tokens")
        .or_else(|| u.get("outputTokens"))
        .or_else(|| u.get("completion_tokens"))
        .and_then(Value::as_u64);
    let ctx_used = u
        .get("context_used")
        .or_else(|| u.get("contextUsed"))
        .or_else(|| u.get("total_tokens"))
        .or_else(|| u.get("totalTokens"))
        .and_then(Value::as_u64);
    let ctx_limit = u
        .get("context_limit")
        .or_else(|| u.get("contextLimit"))
        .or_else(|| u.get("max_context_tokens"))
        .and_then(Value::as_u64);
    let cost = u
        .get("cost_usd")
        .or_else(|| u.get("costUsd"))
        .or_else(|| u.get("total_cost_usd"))
        .and_then(Value::as_f64);

    let total_in = in_tok.map(|i| i + cache_read);
    if is_step {
        if let Some(i) = total_in {
            state.input_tokens = state.input_tokens.saturating_add(i);
        }
        if let Some(o) = out_tok {
            state.output_tokens = state.output_tokens.saturating_add(o);
        }
        // Step usage reflects the actual active context window for this step.
        let step_ctx = match (total_in, out_tok) {
            (Some(i), Some(o)) => Some(i + o),
            (Some(i), None) => Some(i),
            _ => ctx_used,
        };
        if let Some(c) = step_ctx {
            state.last_context_used = Some(c);
        }
    } else {
        if let Some(i) = total_in {
            state.input_tokens = i;
        }
        if let Some(o) = out_tok {
            state.output_tokens = o;
        }
    }

    let context_used = if is_step {
        state.last_context_used.or(ctx_used)
    } else {
        state.last_context_used.or(ctx_used).or_else(|| {
            if total_in.is_some() || out_tok.is_some() {
                Some(state.input_tokens + state.output_tokens)
            } else {
                None
            }
        })
    };

    if total_in.is_none()
        && out_tok.is_none()
        && context_used.is_none()
        && ctx_limit.is_none()
        && cost.is_none()
    {
        return None;
    }

    Some(UsagePatch {
        input_tokens: Some(state.input_tokens).filter(|_| in_tok.is_some() || is_step),
        output_tokens: Some(state.output_tokens).filter(|_| out_tok.is_some() || is_step),
        context_used,
        context_limit: ctx_limit,
        cost_usd: cost,
    })
}

fn extract_usage(val: &Value, state: &mut AgyParseState) -> Option<UsagePatch> {
    let u = val.get("usage").or_else(|| val.get("stats"))?;
    extract_usage_from_obj(u, state, false)
}

pub fn parse_line(line: &str, state: &mut AgyParseState) -> Vec<NormalizedEvent> {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }

    let val: Value = match serde_json::from_str(trimmed) {
        Ok(v) => v,
        Err(_) => {
            // Non-JSON diagnostic line; stream as text delta only if clearly prose.
            state.streamed_text.push_str(trimmed);
            state.streamed_text.push('\n');
            return vec![NormalizedEvent::MessageDelta {
                text: format!("{trimmed}\n"),
            }];
        }
    };

    let mut events = Vec::new();
    let ev_type = val
        .get("type")
        .or_else(|| val.get("event"))
        .and_then(Value::as_str)
        .unwrap_or("");

    // Emit init once we observe a session / conversation ID.
    if !state.init_emitted {
        let init_obj = val.get("init").filter(|v| v.is_object());
        let step_obj = val.get("step_update").filter(|v| v.is_object());
        let res_obj = val.get("result").filter(|v| v.is_object());
        let sid_opt = val
            .get("session_id")
            .or_else(|| val.get("conversation_id"))
            .or_else(|| val.get("conversationId"))
            .or_else(|| val.get("sessionId"))
            .or_else(|| step_obj.and_then(|s| s.get("conversation_id")))
            .or_else(|| res_obj.and_then(|r| r.get("conversation_id")))
            .and_then(Value::as_str);

        if let Some(sid) = sid_opt {
            if !sid.is_empty() {
                state.init_emitted = true;
                let model = init_obj
                    .and_then(|o| o.get("model"))
                    .or_else(|| val.get("model"))
                    .and_then(Value::as_str)
                    .unwrap_or(&state.default_model)
                    .to_string();
                let cwd = init_obj
                    .and_then(|o| o.get("cwd"))
                    .or_else(|| val.get("cwd"))
                    .and_then(Value::as_str)
                    .unwrap_or(&state.default_cwd)
                    .to_string();
                events.push(NormalizedEvent::Init {
                    session_id: sid.to_string(),
                    harness: "agy".to_string(),
                    model,
                    cwd,
                });
            }
        }
    }

    match ev_type {
        "init" | "system" | "session" => {
            if !state.init_emitted {
                let init_obj = val.get("init").filter(|v| v.is_object());
                let sid = val
                    .get("session_id")
                    .or_else(|| val.get("conversation_id"))
                    .or_else(|| val.get("id"))
                    .and_then(Value::as_str)
                    .unwrap_or("agy-session")
                    .to_string();
                state.init_emitted = true;
                events.push(NormalizedEvent::Init {
                    session_id: sid,
                    harness: "agy".to_string(),
                    model: init_obj
                        .and_then(|o| o.get("model"))
                        .or_else(|| val.get("model"))
                        .and_then(Value::as_str)
                        .unwrap_or(&state.default_model)
                        .to_string(),
                    cwd: init_obj
                        .and_then(|o| o.get("cwd"))
                        .or_else(|| val.get("cwd"))
                        .and_then(Value::as_str)
                        .unwrap_or(&state.default_cwd)
                        .to_string(),
                });
            }
        }
        "step_update" => {
            if let Some(su) = val.get("step_update").filter(|v| v.is_object()) {
                let step_type = su.get("step_type").and_then(Value::as_str).unwrap_or("");
                let step_state = su.get("state").and_then(Value::as_str).unwrap_or("");
                let step_index = su.get("step_index").and_then(Value::as_u64);

                if let Some(think) = su
                    .get("thinking_delta")
                    .or_else(|| su.get("thinking"))
                    .and_then(Value::as_str)
                {
                    if !think.is_empty() {
                        events.push(NormalizedEvent::ThinkingDelta {
                            text: think.to_string(),
                        });
                    }
                }

                match step_type {
                    "agent_response" => {
                        if let Some(delta) = su
                            .get("text_delta")
                            .or_else(|| su.get("delta"))
                            .or_else(|| su.get("text"))
                            .and_then(Value::as_str)
                        {
                            if !delta.is_empty() {
                                state.streamed_text.push_str(delta);
                                events.push(NormalizedEvent::MessageDelta {
                                    text: delta.to_string(),
                                });
                            }
                        }
                    }
                    "tool" => {
                        let tool_info = su.get("tool_info").filter(|v| v.is_object());
                        let name = su
                            .get("tool_name")
                            .or_else(|| tool_info.and_then(|ti| ti.get("name")))
                            .and_then(Value::as_str)
                            .unwrap_or("tool")
                            .to_string();
                        let input = tool_info
                            .and_then(|ti| ti.get("parameters").or_else(|| ti.get("input")))
                            .cloned()
                            .unwrap_or_else(|| json!({}));

                        let existing_id =
                            step_index.and_then(|idx| state.step_tool_ids.get(&idx).cloned());

                        if step_state.eq_ignore_ascii_case("ACTIVE") {
                            let id = existing_id.unwrap_or_else(|| {
                                let new_id = state.next_tool_id();
                                if let Some(idx) = step_index {
                                    state.step_tool_ids.insert(idx, new_id.clone());
                                }
                                new_id
                            });
                            events.push(NormalizedEvent::ToolUse { id, name, input });
                        } else if step_state.eq_ignore_ascii_case("DONE")
                            || step_state.eq_ignore_ascii_case("ERROR")
                            || step_state.eq_ignore_ascii_case("FAILED")
                        {
                            let id = if let Some(idx) = step_index {
                                state.step_tool_ids.remove(&idx)
                            } else {
                                None
                            };
                            let id = if let Some(id) = id {
                                id
                            } else {
                                let new_id = state.next_tool_id();
                                events.push(NormalizedEvent::ToolUse {
                                    id: new_id.clone(),
                                    name: name.clone(),
                                    input,
                                });
                                new_id
                            };
                            let output = tool_info
                                .and_then(|ti| {
                                    ti.get("output")
                                        .or_else(|| ti.get("result"))
                                        .or_else(|| ti.get("error"))
                                })
                                .map(value_to_string)
                                .unwrap_or_default();
                            let is_error = step_state.eq_ignore_ascii_case("ERROR")
                                || step_state.eq_ignore_ascii_case("FAILED")
                                || tool_info
                                    .and_then(|ti| ti.get("error"))
                                    .map(|e| !e.is_null())
                                    .unwrap_or(false)
                                || tool_info
                                    .and_then(|ti| ti.get("is_error"))
                                    .and_then(Value::as_bool)
                                    .unwrap_or(false);
                            events.push(NormalizedEvent::ToolResult {
                                id,
                                name,
                                output,
                                is_error: if is_error { Some(true) } else { None },
                            });
                        }
                    }
                    "error" => {
                        let msg = su
                            .get("error")
                            .or_else(|| su.get("message"))
                            .map(value_to_string)
                            .unwrap_or_else(|| "agy step error".to_string());
                        events.push(NormalizedEvent::Error { message: msg });
                    }
                    _ => {}
                }

                if let Some(u) = su.get("usage") {
                    if let Some(stats) = extract_usage_from_obj(u, state, true) {
                        events.push(NormalizedEvent::Usage { stats });
                    }
                }
            }
            return events;
        }
        "thinking" | "thinking_delta" | "reasoning" | "reasoning_delta" => {
            if let Some(text) = val
                .get("text")
                .or_else(|| val.get("thinking"))
                .or_else(|| val.get("delta"))
                .or_else(|| val.get("content"))
                .and_then(Value::as_str)
            {
                if !text.is_empty() {
                    events.push(NormalizedEvent::ThinkingDelta {
                        text: text.to_string(),
                    });
                }
            }
        }
        "permission_request" | "control_request" => {
            let req = val.get("request").unwrap_or(&val);
            let request_id = val
                .get("request_id")
                .or_else(|| val.get("id"))
                .and_then(Value::as_str)
                .unwrap_or("agy-perm")
                .to_string();
            let tool_name = req
                .get("tool_name")
                .or_else(|| req.get("name"))
                .or_else(|| req.get("tool"))
                .and_then(Value::as_str)
                .unwrap_or("tool")
                .to_string();
            let input = req
                .get("input")
                .or_else(|| req.get("args"))
                .cloned()
                .unwrap_or_else(|| json!({}));
            let reason = req
                .get("reason")
                .or_else(|| req.get("description"))
                .and_then(Value::as_str)
                .map(str::to_string);
            events.push(NormalizedEvent::PermissionRequest {
                request_id,
                tool_name,
                input,
                reason,
            });
        }
        "message_delta" | "delta" | "text_delta" | "content_delta" => {
            if let Some(text) = val
                .get("text")
                .or_else(|| val.get("delta"))
                .or_else(|| val.get("content"))
                .and_then(Value::as_str)
            {
                if !text.is_empty() {
                    state.streamed_text.push_str(text);
                    events.push(NormalizedEvent::MessageDelta {
                        text: text.to_string(),
                    });
                }
            }
        }
        "message_done" | "assistant" | "message" => {
            if let Some(text) = val
                .get("text")
                .or_else(|| val.get("content"))
                .or_else(|| val.get("message").and_then(|m| m.get("content")))
                .and_then(Value::as_str)
            {
                if !text.is_empty() {
                    if state.streamed_text.is_empty() {
                        events.push(NormalizedEvent::MessageDone {
                            text: text.to_string(),
                        });
                    }
                    state.streamed_text = text.to_string();
                }
            } else if let Some(blocks) = val
                .get("message")
                .and_then(|m| m.get("content"))
                .or_else(|| val.get("content"))
                .and_then(Value::as_array)
            {
                let mut combined = String::new();
                for block in blocks {
                    let btype = block.get("type").and_then(Value::as_str).unwrap_or("");
                    match btype {
                        "thinking" => {
                            if let Some(t) = block
                                .get("thinking")
                                .or_else(|| block.get("text"))
                                .and_then(Value::as_str)
                            {
                                if !t.is_empty() {
                                    events.push(NormalizedEvent::ThinkingDelta {
                                        text: t.to_string(),
                                    });
                                }
                            }
                        }
                        "text" => {
                            if let Some(t) = block.get("text").and_then(Value::as_str) {
                                combined.push_str(t);
                            }
                        }
                        "tool_use" => {
                            let id = block
                                .get("id")
                                .and_then(Value::as_str)
                                .map(str::to_string)
                                .unwrap_or_else(|| state.next_tool_id());
                            let name = block
                                .get("name")
                                .and_then(Value::as_str)
                                .unwrap_or("tool")
                                .to_string();
                            let input = block.get("input").cloned().unwrap_or_else(|| json!({}));
                            events.push(NormalizedEvent::ToolUse { id, name, input });
                        }
                        _ => {}
                    }
                }
                if !combined.is_empty() && state.streamed_text.is_empty() {
                    state.streamed_text = combined.clone();
                    events.push(NormalizedEvent::MessageDone { text: combined });
                }
            }
        }
        "tool_use" | "tool_call" => {
            let id = val
                .get("id")
                .or_else(|| val.get("call_id"))
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or_else(|| state.next_tool_id());
            let name = val
                .get("name")
                .or_else(|| val.get("tool"))
                .and_then(Value::as_str)
                .unwrap_or("tool")
                .to_string();
            let input = val
                .get("input")
                .or_else(|| val.get("args"))
                .or_else(|| val.get("parameters"))
                .cloned()
                .unwrap_or_else(|| json!({}));
            events.push(NormalizedEvent::ToolUse { id, name, input });
        }
        "tool_result" | "tool_output" => {
            let id = val
                .get("id")
                .or_else(|| val.get("tool_use_id"))
                .or_else(|| val.get("call_id"))
                .and_then(Value::as_str)
                .unwrap_or("agy-tc")
                .to_string();
            let name = val
                .get("name")
                .or_else(|| val.get("tool"))
                .and_then(Value::as_str)
                .unwrap_or("tool")
                .to_string();
            let output = val
                .get("output")
                .or_else(|| val.get("content"))
                .or_else(|| val.get("result"))
                .map(value_to_string)
                .unwrap_or_default();
            let is_error = val
                .get("is_error")
                .or_else(|| val.get("isError"))
                .and_then(Value::as_bool);
            events.push(NormalizedEvent::ToolResult {
                id,
                name,
                output,
                is_error,
            });
        }
        "result" => {
            if let Some(res_obj) = val.get("result").filter(|v| v.is_object()) {
                let status = res_obj.get("status").and_then(Value::as_str).unwrap_or("");
                let failed = (!status.is_empty()
                    && !status.eq_ignore_ascii_case("SUCCESS")
                    && !status.eq_ignore_ascii_case("OK"))
                    || res_obj
                        .get("is_error")
                        .or_else(|| res_obj.get("isError"))
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                let res_text = res_obj
                    .get("error")
                    .or_else(|| res_obj.get("response"))
                    .or_else(|| res_obj.get("text"))
                    .and_then(Value::as_str)
                    .unwrap_or("");

                if failed {
                    let msg = if !res_text.is_empty() {
                        res_text.to_string()
                    } else if !status.is_empty() {
                        format!("agy finished with status {}", status)
                    } else {
                        "Unknown agy error".to_string()
                    };
                    events.push(NormalizedEvent::Error { message: msg });
                } else if !res_text.is_empty() && state.streamed_text.trim().is_empty() {
                    state.streamed_text = res_text.to_string();
                    events.push(NormalizedEvent::MessageDone {
                        text: res_text.to_string(),
                    });
                }

                if let Some(u) = res_obj.get("usage") {
                    if let Some(stats) = extract_usage_from_obj(u, state, false) {
                        events.push(NormalizedEvent::Usage { stats });
                    }
                }
            } else {
                let is_error = val
                    .get("is_error")
                    .or_else(|| val.get("isError"))
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                if let Some(res_text) = val
                    .get("result")
                    .or_else(|| val.get("response"))
                    .or_else(|| val.get("text"))
                    .and_then(Value::as_str)
                {
                    if is_error {
                        events.push(NormalizedEvent::Error {
                            message: res_text.to_string(),
                        });
                    } else if !res_text.is_empty() && state.streamed_text.is_empty() {
                        state.streamed_text = res_text.to_string();
                        events.push(NormalizedEvent::MessageDone {
                            text: res_text.to_string(),
                        });
                    }
                }
            }
        }
        "error" => {
            let msg = val
                .get("message")
                .or_else(|| val.get("error").and_then(|e| e.get("message")))
                .or_else(|| val.get("error"))
                .map(value_to_string)
                .unwrap_or_else(|| "Unknown agy error".to_string());
            events.push(NormalizedEvent::Error { message: msg });
        }
        "usage" | "stats" => {
            if let Some(stats) = extract_usage(&val, state) {
                events.push(NormalizedEvent::Usage { stats });
            }
            return events;
        }
        "done" => {
            // Final Done is emitted when the subprocess finishes cleanly.
        }
        _ => {
            // Fallback for simple { "text": "..." } or { "response": "..." } lines
            if let Some(text) = val
                .get("text")
                .or_else(|| val.get("response"))
                .and_then(Value::as_str)
            {
                if !text.is_empty() {
                    state.streamed_text.push_str(text);
                    events.push(NormalizedEvent::MessageDelta {
                        text: text.to_string(),
                    });
                }
            }
        }
    }

    if let Some(stats) = extract_usage(&val, state) {
        events.push(NormalizedEvent::Usage { stats });
    }

    events
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_run_args_with_model_and_resume() {
        let args = build_run_args(
            "hello",
            "gemini-2.5-pro",
            Some("conv-123"),
            Some("plan"),
            Some("read_file, search_files"),
        );
        assert_eq!(
            args,
            vec![
                "-p",
                "hello",
                "--output-format",
                "stream-json",
                "--model",
                "gemini-2.5-pro",
                "--conversation",
                "conv-123",
                "--mode",
                "plan",
                "--allowed-tools",
                "read_file,search_files"
            ]
        );
    }

    #[test]
    fn parses_init_delta_tool_and_usage() {
        let mut st = AgyParseState::new("gemini-2.5-pro", "D:\\proj");
        let e1 = parse_line(
            r#"{"type":"init","conversation_id":"c-42","model":"gemini-2.5-pro"}"#,
            &mut st,
        );
        assert!(matches!(e1.first(), Some(NormalizedEvent::Init { session_id, .. }) if session_id == "c-42"));

        let e2 = parse_line(r#"{"type":"delta","text":"Hi "}"#, &mut st);
        assert!(matches!(e2.first(), Some(NormalizedEvent::MessageDelta { text }) if text == "Hi "));

        let e3 = parse_line(
            r#"{"type":"tool_use","id":"t1","name":"read_file","input":{"path":"README.md"}}"#,
            &mut st,
        );
        assert!(matches!(e3.first(), Some(NormalizedEvent::ToolUse { name, .. }) if name == "read_file"));

        let e4 = parse_line(
            r#"{"type":"result","result":"done","usage":{"input_tokens":120,"output_tokens":45,"cost_usd":0.002}}"#,
            &mut st,
        );
        assert!(e4.iter().any(|ev| matches!(ev, NormalizedEvent::Usage { stats } if stats.input_tokens == Some(120) && stats.output_tokens == Some(45))));
    }

    #[test]
    fn builds_accept_edits_mode_flag() {
        let args = build_run_args("hi", "model-default", None, Some("auto_edit"), None);
        assert!(args.windows(2).any(|w| w == ["--mode", "accept-edits"]));
    }

    #[test]
    fn builds_auto_mode_flag() {
        let args = build_run_args("hi", "model-default", None, Some("auto"), None);
        assert!(args.windows(2).any(|w| w == ["--mode", "auto"]));
    }

    #[test]
    fn parses_agy_models_output() {
        let sample = "Fetching available models...\nmodel-alpha-high\tModel Alpha (High)\nmodel-alpha-medium\tModel Alpha (Medium)\nmodel-beta-high\tModel Beta (High)\n";
        let parsed = parse_models_output(sample);
        assert_eq!(parsed.len(), 3);
        assert_eq!(parsed[0].id, "model-alpha-high");
        assert_eq!(parsed[0].label, "Model Alpha (High)");
        assert_eq!(parsed[2].id, "model-beta-high");
        assert_eq!(parsed[2].label, "Model Beta (High)");
    }

    #[test]
    fn parses_thinking_and_permission_request() {
        let mut st = AgyParseState::new("model-default", "D:\\proj");
        let e1 = parse_line(r#"{"type":"thinking_delta","text":"Checking files..."}"#, &mut st);
        assert!(matches!(e1.first(), Some(NormalizedEvent::ThinkingDelta { text }) if text == "Checking files..."));

        let e2 = parse_line(
            r#"{"type":"permission_request","request_id":"req-1","tool_name":"run_command","input":{"cmd":"ls"}}"#,
            &mut st,
        );
        assert!(matches!(e2.first(), Some(NormalizedEvent::PermissionRequest { request_id, tool_name, .. }) if request_id == "req-1" && tool_name == "run_command"));
    }

    #[test]
    fn parses_live_agy_stream_json_events() {
        let mut st = AgyParseState::new("model-alpha-medium", "D:\\fallback");

        let e_init = parse_line(
            r#"{"event":"init","conversation_id":"conv-test-1","init":{"model":"model-alpha-medium","cwd":"D:\\sample-project","permission_mode":"request-review"}}"#,
            &mut st,
        );
        assert!(matches!(
            e_init.first(),
            Some(NormalizedEvent::Init { session_id, cwd, .. })
                if session_id == "conv-test-1" && cwd == "D:\\sample-project"
        ));

        let e_tool_start = parse_line(
            r#"{"event":"step_update","step_update":{"conversation_id":"conv-test-1","step_index":2,"state":"ACTIVE","step_type":"tool","tool_name":"run_command","tool_info":{"name":"run_command","parameters":{"CommandLine":"ls"}}}}"#,
            &mut st,
        );
        let tool_id = match e_tool_start.first() {
            Some(NormalizedEvent::ToolUse { id, name, .. }) if name == "run_command" => id.clone(),
            other => panic!("Expected ToolUse, got {:?}", other),
        };

        let e_tool_done = parse_line(
            r#"{"event":"step_update","step_update":{"conversation_id":"conv-test-1","step_index":2,"state":"DONE","step_type":"tool","tool_name":"run_command","tool_info":{"name":"run_command","parameters":{"CommandLine":"ls"},"output":"ok"}}}"#,
            &mut st,
        );
        assert!(matches!(
            e_tool_done.first(),
            Some(NormalizedEvent::ToolResult { id, output, is_error, .. })
                if id == &tool_id && output == "ok" && is_error.is_none()
        ));

        let e_delta = parse_line(
            r#"{"event":"step_update","step_update":{"conversation_id":"conv-test-1","step_index":3,"state":"ACTIVE","step_type":"agent_response","text_delta":"Hello world"}}"#,
            &mut st,
        );
        assert!(matches!(
            e_delta.first(),
            Some(NormalizedEvent::MessageDelta { text }) if text == "Hello world"
        ));

        let e_step_done = parse_line(
            r#"{"event":"step_update","step_update":{"conversation_id":"conv-test-1","step_index":3,"state":"DONE","step_type":"agent_response","text_delta":"!","usage":{"input_tokens":2553,"output_tokens":189,"cache_read_tokens":11347,"total_tokens":2742}}}"#,
            &mut st,
        );
        assert!(e_step_done.iter().any(|ev| matches!(
            ev,
            NormalizedEvent::Usage { stats } if stats.context_used == Some(2553 + 11347 + 189)
        )));

        let e_res = parse_line(
            r#"{"event":"result","result":{"conversation_id":"conv-test-1","status":"SUCCESS","response":"Hello world!","usage":{"input_tokens":16108,"output_tokens":407,"cache_read_tokens":11347,"total_tokens":16515}}}"#,
            &mut st,
        );
        assert!(e_res.iter().any(|ev| matches!(
            ev,
            NormalizedEvent::Usage { stats }
                if stats.input_tokens == Some(16108 + 11347)
                    && stats.output_tokens == Some(407)
                    && stats.context_used == Some(2553 + 11347 + 189)
        )));
    }
}
