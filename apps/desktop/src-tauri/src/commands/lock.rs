//! App PIN lock IPC commands.

use crate::commands::desktop::locked_json;
use crate::state::ShellState;
use serde_json::{json, Value};
use tauri::{AppHandle, State};
// â”€â”€â”€ App PIN Lock Commands â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[tauri::command]
pub(crate) fn desktop_lock_get_state(state: State<'_, ShellState>) -> Value {
    json!({ "success": true, "data": state.lock.state_json() })
}

#[tauri::command]
pub(crate) fn desktop_lock_set(
    state: State<'_, ShellState>,
    current_pin: Option<String>,
    new_pin: String,
    idle_minutes: u64,
) -> Value {
    if state.lock.is_locked() {
        return locked_json();
    }
    match state
        .lock
        .set_lock(current_pin.as_deref(), &new_pin, idle_minutes)
    {
        Ok(data) => json!({ "success": true, "data": data }),
        Err(msg) => json!({ "success": false, "message": msg }),
    }
}

#[tauri::command]
pub(crate) fn desktop_lock_clear(state: State<'_, ShellState>, current_pin: String) -> Value {
    if state.lock.is_locked() {
        return locked_json();
    }
    match state.lock.clear_lock(&current_pin) {
        Ok(data) => json!({ "success": true, "data": data }),
        Err(msg) => json!({ "success": false, "message": msg }),
    }
}

#[tauri::command]
pub(crate) fn desktop_lock_now(app: AppHandle, state: State<'_, ShellState>) -> Value {
    json!({ "success": true, "data": state.lock.lock_now(&app) })
}

#[tauri::command]
pub(crate) fn desktop_lock_unlock(app: AppHandle, state: State<'_, ShellState>, pin: String) -> Value {
    state.lock.unlock(&app, &pin)
}

