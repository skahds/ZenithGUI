use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::{
    AppHandle, Manager, PhysicalPosition, PhysicalSize, Position, Size, WebviewWindow, WindowEvent,
};

const STATE_FILENAME: &str = "window-state.json";
const MIN_VALID_WIDTH: u32 = 400;
const MIN_VALID_HEIGHT: u32 = 300;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WindowState {
    pub width: u32,
    pub height: u32,
    pub x: Option<i32>,
    pub y: Option<i32>,
    pub maximized: bool,
}

#[derive(Default)]
pub struct WindowStateManager {
    state: Mutex<Option<WindowState>>,
    dirty: Mutex<bool>,
}

fn state_file_path(app: &AppHandle) -> Option<PathBuf> {
    let dir = app.path().app_data_dir().ok()?;
    if !dir.exists() {
        fs::create_dir_all(&dir).ok()?;
    }
    Some(dir.join(STATE_FILENAME))
}

fn load_from_disk(app: &AppHandle) -> Option<WindowState> {
    let path = state_file_path(app)?;
    let raw = fs::read_to_string(path).ok()?;
    serde_json::from_str(&raw).ok()
}

fn save_to_disk(app: &AppHandle, state: &WindowState) {
    let Some(path) = state_file_path(app) else {
        return;
    };
    let Ok(json) = serde_json::to_string_pretty(state) else {
        return;
    };
    let tmp = path.with_extension("json.tmp");
    if fs::write(&tmp, json.as_bytes()).is_ok() {
        let _ = fs::rename(&tmp, &path);
    }
}

fn is_position_on_any_monitor(window: &WebviewWindow, x: i32, y: i32, width: u32) -> bool {
    let Ok(monitors) = window.available_monitors() else {
        return true;
    };
    if monitors.is_empty() {
        return true;
    }
    // Require at least a small horizontal slice of the titlebar to intersect a monitor.
    let probe_right = x.saturating_add(width.min(200) as i32);
    let probe_bottom = y.saturating_add(40);
    monitors.iter().any(|m| {
        let pos = m.position();
        let size = m.size();
        let left = pos.x;
        let top = pos.y;
        let right = left.saturating_add(size.width as i32);
        let bottom = top.saturating_add(size.height as i32);
        probe_right > left && x < right && probe_bottom > top && y < bottom
    })
}

pub fn restore(app: &AppHandle) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };

    if let Some(saved) = load_from_disk(app) {
        if saved.width >= MIN_VALID_WIDTH && saved.height >= MIN_VALID_HEIGHT {
            let _ = window.set_size(Size::Physical(PhysicalSize::new(saved.width, saved.height)));
        }
        if let (Some(x), Some(y)) = (saved.x, saved.y) {
            if is_position_on_any_monitor(&window, x, y, saved.width) {
                let _ = window.set_position(Position::Physical(PhysicalPosition::new(x, y)));
            }
        }
        if saved.maximized {
            let _ = window.maximize();
        }
        let manager = app.state::<WindowStateManager>();
        if let Ok(mut guard) = manager.state.lock() {
            *guard = Some(saved);
        };
    }

    let _ = window.show();
}

pub fn handle_window_event(window: &tauri::Window, event: &WindowEvent) {
    if window.label() != "main" {
        return;
    }

    match event {
        WindowEvent::Resized(_) | WindowEvent::Moved(_) => {
            capture(window);
        }
        WindowEvent::CloseRequested { .. } => {
            capture(window);
            flush(window.app_handle());
        }
        _ => {}
    }
}

fn capture(window: &tauri::Window) {
    if window.is_minimized().unwrap_or(false) {
        return;
    }

    let maximized = window.is_maximized().unwrap_or(false);
    let manager = window.app_handle().state::<WindowStateManager>();
    let Ok(mut guard) = manager.state.lock() else {
        return;
    };

    let current = guard.get_or_insert(WindowState {
        width: 1280,
        height: 820,
        x: None,
        y: None,
        maximized,
    });

    if maximized {
        if !current.maximized {
            current.maximized = true;
            if let Ok(mut dirty) = manager.dirty.lock() {
                *dirty = true;
            }
        }
        return;
    }

    let mut changed = false;
    if current.maximized {
        current.maximized = false;
        changed = true;
    }
    if let Ok(size) = window.inner_size() {
        if size.width >= MIN_VALID_WIDTH && size.height >= MIN_VALID_HEIGHT {
            if current.width != size.width || current.height != size.height {
                current.width = size.width;
                current.height = size.height;
                changed = true;
            }
        }
    }
    if let Ok(pos) = window.outer_position() {
        if current.x != Some(pos.x) || current.y != Some(pos.y) {
            current.x = Some(pos.x);
            current.y = Some(pos.y);
            changed = true;
        }
    }

    if changed {
        if let Ok(mut dirty) = manager.dirty.lock() {
            *dirty = true;
        }
    }
}

pub fn flush(app: &AppHandle) {
    let manager = app.state::<WindowStateManager>();
    let should_save = match manager.dirty.lock() {
        Ok(mut dirty) => {
            if *dirty {
                *dirty = false;
                true
            } else {
                false
            }
        }
        Err(_) => false,
    };
    if !should_save {
        return;
    }
    let snapshot = manager.state.lock().ok().and_then(|g| g.clone());
    if let Some(state) = snapshot {
        save_to_disk(app, &state);
    }
}
