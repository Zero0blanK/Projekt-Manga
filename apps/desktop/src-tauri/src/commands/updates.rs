//! GitHub Releases auto-updater IPC commands.

use crate::commands::desktop::locked_json;
use crate::state::ShellState;
use serde_json::{json, Value};
use tauri::{AppHandle, State};
// â”€â”€â”€ GitHub Releases Updater Commands â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

#[tauri::command]
pub(crate) async fn desktop_update_get_state(state: State<'_, ShellState>) -> Result<Value, String> {
    if state.lock.is_locked() {
        return Ok(locked_json());
    }
    Ok(json!({ "success": true, "data": state.updater.state_json().await }))
}

#[tauri::command]
pub(crate) async fn desktop_update_check(state: State<'_, ShellState>) -> Result<Value, String> {
    if state.lock.is_locked() {
        return Ok(locked_json());
    }
    Ok(json!({ "success": true, "data": state.updater.check().await }))
}

#[tauri::command]
pub(crate) async fn desktop_update_download(state: State<'_, ShellState>) -> Result<Value, String> {
    if state.lock.is_locked() {
        return Ok(locked_json());
    }
    Ok(json!({ "success": true, "data": state.updater.download().await }))
}

#[tauri::command]
pub(crate) async fn desktop_update_install_now(
    app: AppHandle,
    state: State<'_, ShellState>,
) -> Result<Value, String> {
    if state.lock.is_locked() {
        return Ok(locked_json());
    }
    match state.updater.install_now().await {
        Ok(()) => {
            state.shutdown_and_exit_async(&app).await;
            Ok(json!({ "success": true, "data": Value::Null }))
        }
        Err(msg) => Ok(json!({ "success": false, "message": msg })),
    }
}

#[tauri::command]
pub(crate) async fn desktop_update_now(
    state: State<'_, ShellState>,
) -> Result<Value, String> {
    if state.lock.is_locked() {
        return Ok(locked_json());
    }
    // Match Electron updater.ts: download in the background, stop at `status: "downloaded"` so
    // AppUpdateDial lets the user choose "Restart to update" or "Later", and arm install-on-quit.
    let st = state.updater.download().await;
    if st.get("status").and_then(|v| v.as_str()) == Some("downloaded") {
        state.updater.arm_install_on_quit().await;
    }
    Ok(json!({ "success": true, "data": st }))
}

#[tauri::command]
pub(crate) async fn desktop_update_dismiss(
    state: State<'_, ShellState>,
    choice: String,
) -> Result<Value, String> {
    if state.lock.is_locked() {
        return Ok(locked_json());
    }
    Ok(json!({ "success": true, "data": state.updater.dismiss(&choice).await }))
}

