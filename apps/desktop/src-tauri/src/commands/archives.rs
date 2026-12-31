//! Local comic archive (CBZ/CBR/PDF/folder) IPC commands.

use crate::archives;
use crate::state::ShellState;
use serde_json::{json, Value};
use std::path::PathBuf;
use tauri::State;
// â”€â”€â”€ Local Comic Archives Commands â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

pub(crate) fn archive_data_dir(state: &ShellState) -> Result<PathBuf, String> {
    if state.lock.is_locked() {
        return Err("App is locked".into());
    }
    let user = pm_server::legacy_profile::active_user_id(&state.db_path)
        .map_err(|error| format!("Resolve local comic profile: {error}"))?;
    Ok(archives::profile_dir(&state.data_dir, user.as_deref()))
}

#[tauri::command]
pub(crate) fn desktop_archives_list(state: State<'_, ShellState>) -> Result<Vec<archives::LocalArchiveRecord>, String> {
    Ok(archives::list_archives(&archive_data_dir(&state)?))
}

#[tauri::command]
pub(crate) async fn desktop_archives_import(
    state: State<'_, ShellState>,
    kind: Option<String>,
) -> Result<Option<archives::LocalArchiveRecord>, String> {
    let is_folder = kind.as_deref() == Some("folder");
    let data_dir = archive_data_dir(&state)?;
    tokio::task::spawn_blocking(move || {
        let picked = if is_folder {
            rfd::FileDialog::new()
                .set_title("Choose a comic folder")
                .pick_folder()
        } else {
            rfd::FileDialog::new()
                .set_title("Choose a comic archive")
                .add_filter("Comic archives", &["cbz", "zip", "epub"])
                .pick_file()
        };
        let Some(path) = picked else {
            return Ok(None);
        };
        archives::import_path(&data_dir, &path, !is_folder).map(Some)
    })
    .await
    .map_err(|e| format!("Task error: {e}"))?
}

#[tauri::command]
pub(crate) async fn desktop_archives_open_pending(
    state: State<'_, ShellState>,
) -> Result<Option<archives::LocalArchiveRecord>, String> {
    let pending = state.pending_open.lock().unwrap().pop_front();
    let Some(path) = pending else {
        return Ok(None);
    };
    let data_dir = archive_data_dir(&state)?;
    let copy_in = path.is_file();
    tokio::task::spawn_blocking(move || archives::import_path(&data_dir, &path, copy_in).map(Some))
        .await
        .map_err(|e| format!("Task error: {e}"))?
}

#[tauri::command]
pub(crate) async fn desktop_archives_import_dropped(
    state: State<'_, ShellState>,
    file_path: String,
) -> Result<archives::LocalArchiveRecord, String> {
    let data_dir = archive_data_dir(&state)?;
    let trimmed = file_path.trim();
    let canonical = if !trimmed.is_empty() {
        let requested = PathBuf::from(trimmed);
        let canon = std::fs::canonicalize(&requested)
            .map_err(|_| "Dropped file does not exist or cannot be accessed".to_string())?;
        let authorized = {
            let mut drops = state.allowed_drops.lock().unwrap();
            drops.remove(&canon) || drops.remove(&requested)
        };
        if !authorized {
            return Err("File was not dropped onto the application window".to_string());
        }
        canon
    } else {
        // WebView2 DOM File objects omit `.path`; fall back to the OS path captured by
        // Tauri's native `DragDropEvent::Drop` listener.
        let mut drops = state.allowed_drops.lock().unwrap();
        let next = drops
            .iter()
            .next()
            .cloned()
            .ok_or_else(|| "File was not dropped onto the application window".to_string())?;
        drops.remove(&next);
        std::fs::canonicalize(&next)
            .map_err(|_| "Dropped file does not exist or cannot be accessed".to_string())?
    };
    let copy_in = canonical.is_file();
    tokio::task::spawn_blocking(move || archives::import_path(&data_dir, &canonical, copy_in))
        .await
        .map_err(|e| format!("Task error: {e}"))?
}

#[tauri::command]
pub(crate) fn desktop_archives_library_folders(state: State<'_, ShellState>) -> Result<Vec<String>, String> {
    Ok(archives::library_folders(&archive_data_dir(&state)?))
}

#[tauri::command]
pub(crate) async fn desktop_archives_add_library_folder(state: State<'_, ShellState>) -> Result<Value, String> {
    let data_dir = archive_data_dir(&state)?;
    tokio::task::spawn_blocking(move || {
        let Some(folder) = rfd::FileDialog::new()
            .set_title("Add local comic library folder")
            .pick_folder()
        else {
            return Ok(Value::Null);
        };
        let (folders, scan) =
            archives::add_library_folder(&data_dir, folder.to_string_lossy().to_string())?;
        Ok(json!({
            "folders": folders,
            "added": scan.added,
            "removed": scan.removed,
            "failed": scan.failed,
        }))
    })
    .await
    .map_err(|e| format!("Task error: {e}"))?
}

#[tauri::command]
pub(crate) async fn desktop_archives_remove_library_folder(
    state: State<'_, ShellState>,
    folder: String,
) -> Result<Value, String> {
    let data_dir = archive_data_dir(&state)?;
    tokio::task::spawn_blocking(move || {
        let (folders, scan) = archives::remove_library_folder(&data_dir, &folder)?;
        Ok(json!({
            "folders": folders,
            "added": scan.added,
            "removed": scan.removed,
            "failed": scan.failed,
        }))
    })
    .await
    .map_err(|e| format!("Task error: {e}"))?
}

#[tauri::command]
pub(crate) async fn desktop_archives_rescan(state: State<'_, ShellState>) -> Result<archives::LibraryScan, String> {
    let data_dir = archive_data_dir(&state)?;
    tokio::task::spawn_blocking(move || archives::rescan_library_folders(&data_dir))
        .await
        .map_err(|e| format!("Task error: {e}"))?
}

#[tauri::command]
pub(crate) async fn desktop_archives_page(
    state: State<'_, ShellState>,
    id: String,
    index: usize,
) -> Result<archives::ArchivePagePayload, String> {
    let data_dir = archive_data_dir(&state)?;
    let profile = data_dir.clone();
    let page = tokio::task::spawn_blocking(move || archives::read_archive_page(&data_dir, &id, index))
        .await
        .map_err(|e| format!("Task error: {e}"))??;
    if archive_data_dir(&state)? != profile {
        return Err("The account changed. Please try again.".into());
    }
    Ok(page)
}

#[tauri::command]
pub(crate) fn desktop_archives_remove(state: State<'_, ShellState>, id: String) -> Result<bool, String> {
    archives::remove_archive(&archive_data_dir(&state)?, &id)
}

