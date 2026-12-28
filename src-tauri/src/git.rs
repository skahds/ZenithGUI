use crate::adapters::{build_command, resolve_cli, run_quick_command_in_dir, validate_cwd};
use serde::Serialize;
use std::io::{Read, Write};
use std::path::Path;
use std::process::{Command, Stdio};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitStatusSummary {
    pub is_repo: bool,
    pub branch: String,
    pub dirty_count: usize,
    pub ahead_count: usize,
    pub behind_count: usize,
    pub has_remote: bool,
    pub changed_files: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitActionResult {
    pub ok: bool,
    pub summary: String,
}

fn run_git(project_path: &str, args: &[&str]) -> Result<std::process::Output, String> {
    let dir = Path::new(project_path);
    if !dir.is_dir() {
        return Err(format!("Project directory does not exist: {}", project_path));
    }
    let mut cmd = Command::new("git");
    cmd.args(args).current_dir(dir);
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd.output()
        .map_err(|e| format!("Failed to run git: {}", e))
}

fn run_git_bounded(
    project_path: &str,
    args: &[&str],
    max_bytes: usize,
) -> Result<String, String> {
    let dir = Path::new(project_path);
    if !dir.is_dir() {
        return Err(format!("Project directory does not exist: {}", project_path));
    }
    let mut cmd = Command::new("git");
    cmd.args(args)
        .current_dir(dir)
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to run git: {}", e))?;

    let mut buf = Vec::with_capacity(max_bytes.min(64 * 1024));
    let mut hit_limit = false;
    if let Some(mut stdout) = child.stdout.take() {
        let mut chunk = [0u8; 8192];
        loop {
            let remaining = max_bytes.saturating_sub(buf.len());
            if remaining == 0 {
                hit_limit = true;
                break;
            }
            let to_read = remaining.min(chunk.len());
            match stdout.read(&mut chunk[..to_read]) {
                Ok(0) => break,
                Ok(n) => buf.extend_from_slice(&chunk[..n]),
                Err(_) => break,
            }
        }
    }
    if hit_limit {
        let _ = child.kill();
    }
    let _ = child.wait();
    Ok(String::from_utf8_lossy(&buf).trim().to_string())
}

#[tauri::command]
pub async fn git_status_summary(project_path: String) -> Result<GitStatusSummary, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let status_out = run_git(&project_path, &["status", "--porcelain=v2", "--branch"])?;
        if !status_out.status.success() {
            let err = String::from_utf8_lossy(&status_out.stderr).trim().to_string();
            if err.to_ascii_lowercase().contains("not a git repository") {
                return Ok(GitStatusSummary {
                    is_repo: false,
                    branch: String::new(),
                    dirty_count: 0,
                    ahead_count: 0,
                    behind_count: 0,
                    has_remote: false,
                    changed_files: Vec::new(),
                });
            }
            return Err(if err.is_empty() {
                "Failed to read git status".to_string()
            } else {
                err
            });
        }

        let text = String::from_utf8_lossy(&status_out.stdout);
        let mut branch = String::from("HEAD");
        let mut ahead_count = 0usize;
        let mut behind_count = 0usize;
        let mut has_remote = false;
        let mut changed_files = Vec::new();
        let mut dirty_count = 0usize;

        for line in text.lines() {
            if let Some(rest) = line.strip_prefix("# branch.head ") {
                branch = rest.trim().to_string();
            } else if line.starts_with("# branch.upstream ") {
                has_remote = true;
            } else if let Some(rest) = line.strip_prefix("# branch.ab ") {
                for part in rest.split_whitespace() {
                    if let Some(n) = part.strip_prefix('+') {
                        ahead_count = n.parse::<usize>().unwrap_or(0);
                    } else if let Some(n) = part.strip_prefix('-') {
                        behind_count = n.parse::<usize>().unwrap_or(0);
                    }
                }
            } else if !line.starts_with('#') && !line.trim().is_empty() {
                dirty_count += 1;
                if changed_files.len() < 30 {
                    // Porcelain v2: untracked lines start with "? <path>", renamed with "2 ...", ordinary with "1 ..."
                    let file_path = if let Some(p) = line.strip_prefix("? ") {
                        p.trim().to_string()
                    } else if let Some(p) = line.strip_prefix("! ") {
                        p.trim().to_string()
                    } else {
                        // Ordinary/changed: 8 space-separated fields, then path (or tab-separated for rename)
                        let parts: Vec<&str> = line.splitn(9, ' ').collect();
                        if parts.len() == 9 {
                            parts[8].split('\t').next().unwrap_or("").trim().to_string()
                        } else {
                            line.trim().to_string()
                        }
                    };
                    if !file_path.is_empty() {
                        changed_files.push(file_path);
                    }
                }
            }
        }

        if !has_remote {
            if let Ok(rem) = run_git(&project_path, &["remote"]) {
                if rem.status.success() {
                    has_remote = !String::from_utf8_lossy(&rem.stdout).trim().is_empty();
                }
            }
        }

        Ok(GitStatusSummary {
            is_repo: true,
            branch,
            dirty_count,
            ahead_count,
            behind_count,
            has_remote,
            changed_files,
        })
    })
    .await
    .map_err(|e| format!("Git status task failed: {}", e))?
}

#[tauri::command]
pub async fn git_commit_all(
    project_path: String,
    message: String,
) -> Result<GitActionResult, String> {
    let trimmed = message.trim().to_string();
    if trimmed.is_empty() {
        return Err("Commit message cannot be empty.".to_string());
    }

    tauri::async_runtime::spawn_blocking(move || {
        let add_out = run_git(&project_path, &["add", "-A"])?;
        if !add_out.status.success() {
            let err = String::from_utf8_lossy(&add_out.stderr).trim().to_string();
            return Err(if err.is_empty() {
                "git add failed".to_string()
            } else {
                err
            });
        }

        let commit_out = run_git(&project_path, &["commit", "-m", &trimmed])?;
        let stdout = String::from_utf8_lossy(&commit_out.stdout).trim().to_string();
        let stderr = String::from_utf8_lossy(&commit_out.stderr).trim().to_string();
        if !commit_out.status.success() {
            let msg = if !stderr.is_empty() { stderr } else { stdout };
            return Err(if msg.is_empty() {
                "git commit failed".to_string()
            } else {
                msg
            });
        }

        let summary = stdout
            .lines()
            .next()
            .unwrap_or("Committed changes")
            .to_string();
        Ok(GitActionResult { ok: true, summary })
    })
    .await
    .map_err(|e| format!("Git commit task failed: {}", e))?
}

#[tauri::command]
pub async fn git_push(project_path: String) -> Result<GitActionResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let push_out = run_git(&project_path, &["push"])?;
        if push_out.status.success() {
            let stderr = String::from_utf8_lossy(&push_out.stderr).trim().to_string();
            let stdout = String::from_utf8_lossy(&push_out.stdout).trim().to_string();
            let summary = if !stderr.is_empty() {
                stderr.lines().last().unwrap_or("Pushed").to_string()
            } else if !stdout.is_empty() {
                stdout.lines().last().unwrap_or("Pushed").to_string()
            } else {
                "Pushed to remote".to_string()
            };
            return Ok(GitActionResult { ok: true, summary });
        }

        let stderr = String::from_utf8_lossy(&push_out.stderr).trim().to_string();
        if stderr.contains("has no upstream branch") {
            let branch_out = run_git(&project_path, &["rev-parse", "--abbrev-ref", "HEAD"])?;
            let branch = String::from_utf8_lossy(&branch_out.stdout).trim().to_string();
            if !branch.is_empty() && branch != "HEAD" {
                let upstream_out =
                    run_git(&project_path, &["push", "--set-upstream", "origin", &branch])?;
                if upstream_out.status.success() {
                    return Ok(GitActionResult {
                        ok: true,
                        summary: format!("Pushed & set upstream origin/{}", branch),
                    });
                }
                let u_err = String::from_utf8_lossy(&upstream_out.stderr)
                    .trim()
                    .to_string();
                return Err(if u_err.is_empty() {
                    "git push failed".to_string()
                } else {
                    u_err
                });
            }
        }

        Err(if stderr.is_empty() {
            "git push failed".to_string()
        } else {
            stderr
        })
    })
    .await
    .map_err(|e| format!("Git push task failed: {}", e))?
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    if s.chars().count() <= max_chars {
        return s.to_string();
    }
    let mut out: String = s.chars().take(max_chars).collect();
    out.push_str("\n...[truncated]");
    out
}

fn clean_generated_commit_msg(raw: &str) -> String {
    let first_line = raw
        .lines()
        .map(|l| l.trim())
        .find(|l| !l.is_empty() && !l.starts_with("```"))
        .unwrap_or("")
        .trim_matches(|c| c == '"' || c == '\'' || c == '`')
        .trim();
    if first_line.chars().count() > 100 {
        first_line.chars().take(100).collect()
    } else {
        first_line.to_string()
    }
}

fn run_commit_summary(
    project_path: &str,
    preferred_harness: Option<&str>,
    prompt: String,
) -> Result<String, String> {
    let cwd = validate_cwd(project_path)?;
    let dir = cwd.as_path();
    // Never fall back to another provider for repository contents.
    let harness = preferred_harness.unwrap_or_default();
    if harness == "codex" {
        let exe = resolve_cli("codex").ok_or("Codex CLI not found.")?;
        let args = ["exec", "--ephemeral", "--sandbox", "read-only", "--skip-git-repo-check", "-"]
            .map(String::from);
        let mut child = build_command(&exe, &args, dir)
            .stdin(Stdio::piped())
            .spawn()
            .map_err(|err| err.to_string())?;
        let mut stdin = child.stdin.take().ok_or("Could not open Codex input.")?;
        let writer = std::thread::spawn(move || stdin.write_all(prompt.as_bytes()));
        let output = child.wait_with_output().map_err(|err| err.to_string())?;
        writer.join().map_err(|_| "Codex input thread failed.")?.map_err(|err| err.to_string())?;
        if !output.status.success() {
            return Err(String::from_utf8_lossy(&output.stderr).trim().to_owned());
        }
        return Ok(String::from_utf8_lossy(&output.stdout).into_owned());
    }
    if harness == "claude" {
        run_quick_command_in_dir(
            "claude",
            &[
                "-p".to_string(),
                prompt,
                "--model".to_string(),
                "haiku".to_string(),
                "--tools".to_string(),
                String::new(),
                "--output-format".to_string(),
                "text".to_string(),
                "--no-session-persistence".to_string(),
            ],
            dir,
        )
    } else if harness == "agy" {
        run_quick_command_in_dir(
            "agy",
            &[
                "-p".to_string(),
                prompt,
                "--model".to_string(),
                "gemini-helium-low".to_string(),
                "--output-format".to_string(),
                "text".to_string(),
            ],
            dir,
        )
    } else {
        Err("AI commit summaries are unavailable for the selected provider.".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unavailable_summary_provider_does_not_route_to_another_cli() {
        let dir = std::env::current_dir().unwrap();
        for harness in [None, Some("mock"), Some("dsh")] {
            let err = run_commit_summary(dir.to_str().unwrap(), harness, String::new()).unwrap_err();
            assert!(err.contains("selected provider"));
        }
    }
}

#[tauri::command]
pub async fn git_generate_commit_message(
    project_path: String,
    preferred_harness: Option<String>,
    task_hint: Option<String>,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let status_out = run_git(&project_path, &["status", "--short"])?;
        let status_text = String::from_utf8_lossy(&status_out.stdout).trim().to_string();
        if status_text.is_empty() {
            return Err("No uncommitted changes to summarize.".to_string());
        }

        let diff_stat = run_git_bounded(&project_path, &["diff", "HEAD", "--stat"], 600 * 4 + 4096)
            .unwrap_or_default();

        let diff_max_bytes = 2200usize.saturating_mul(4).saturating_add(4096);
        let diff_body = run_git_bounded(&project_path, &["diff", "HEAD"], diff_max_bytes)
            .ok()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| {
                run_git_bounded(&project_path, &["diff"], diff_max_bytes).unwrap_or_default()
            });

        let mut prompt = String::from(
            "Write a single-line git commit message (<= 72 chars, imperative mood, no quotes or markdown) for these changes.\n",
        );
        if let Some(hint) = task_hint.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            prompt.push_str(&format!("Task context: {}\n", truncate_chars(hint, 140)));
        }
        prompt.push_str(&format!("\nChanged files:\n{}\n", truncate_chars(&status_text, 800)));
        if !diff_stat.is_empty() {
            prompt.push_str(&format!("\nDiff stat:\n{}\n", truncate_chars(&diff_stat, 600)));
        }
        if !diff_body.is_empty() {
            prompt.push_str(&format!("\nDiff:\n{}\n", truncate_chars(&diff_body, 2200)));
        }

        let raw = run_commit_summary(&project_path, preferred_harness.as_deref(), prompt)?;

        let cleaned = clean_generated_commit_msg(&raw);
        if cleaned.is_empty() {
            Err("CLI returned an empty commit message.".to_string())
        } else {
            Ok(cleaned)
        }
    })
    .await
    .map_err(|e| format!("Commit summary task failed: {}", e))?
}

#[tauri::command]
pub async fn git_diff_summary(project_path: String, max_chars: Option<usize>) -> Result<String, String> {
    let limit = max_chars.unwrap_or(6000).clamp(500, 20000);
    tauri::async_runtime::spawn_blocking(move || {
        let status_out = run_git(&project_path, &["status", "--short"])?;
        if !status_out.status.success() {
            return Ok(String::new());
        }
        let status_text = String::from_utf8_lossy(&status_out.stdout).trim().to_string();

        let diff_stat = run_git_bounded(&project_path, &["diff", "HEAD", "--stat"], 800 * 4 + 4096)
            .unwrap_or_default();

        let diff_max_bytes = limit.saturating_mul(4).saturating_add(4096);
        let diff_body = run_git_bounded(&project_path, &["diff", "HEAD"], diff_max_bytes)
            .ok()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| {
                run_git_bounded(&project_path, &["diff"], diff_max_bytes).unwrap_or_default()
            });

        if status_text.is_empty() && diff_body.is_empty() {
            return Ok(String::new());
        }

        let mut out = String::new();
        if !status_text.is_empty() {
            out.push_str("Changed files:\n");
            out.push_str(&truncate_chars(&status_text, 1000));
            out.push_str("\n\n");
        }
        if !diff_stat.is_empty() {
            out.push_str("Diff stat:\n");
            out.push_str(&truncate_chars(&diff_stat, 800));
            out.push_str("\n\n");
        }
        if !diff_body.is_empty() {
            out.push_str("Diff:\n");
            out.push_str(&truncate_chars(&diff_body, limit));
        }

        Ok(out.trim().to_string())
    })
    .await
    .map_err(|e| format!("Git diff summary task failed: {}", e))?
}
