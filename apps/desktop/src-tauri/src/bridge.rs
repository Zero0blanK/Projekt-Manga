//! Renderer `window.desktop` preload bridge script injected into Tauri WebViews.
pub(crate) fn build_bridge_init_script(port: u16) -> String {
    format!(
        r#"(function() {{
  if (window.top !== window || window.location.origin !== 'http://127.0.0.1:{port}') return;
  window.__PROJEKT_MANGA_RUNTIME__ = {{ shell: 'tauri-2', backend: 'rust-axum', port: {port} }};
  const invoke = (cmd, args) => {{
    const api = window.__TAURI_INTERNALS__ || (window.__TAURI__ && window.__TAURI__.core);
    if (!api || typeof api.invoke !== 'function') {{
      return Promise.reject(new Error('Tauri IPC unavailable'));
    }}
    return api.invoke(cmd, args || {{}});
  }};
  const b64ToBytes = (b64) => {{
    const bin = atob(b64);
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return arr;
  }};
  const commandListeners = new Set();
  window.__PM_DISPATCH_COMMAND__ = (cmd) => {{
    for (const fn of commandListeners) {{
      try {{ fn(cmd); }} catch {{}}
    }}
  }};
  // Intentionally omit `window.desktop.data` so @projekt-manga/api-client uses the
  // embedded in-process Rust SQLite server on 127.0.0.1:{port} directly (zero dual-DB RAM).
  window.desktop = {{
    apiBaseUrl: 'http://127.0.0.1:{port}/api',
    openPath: (targetPath) => invoke('desktop_open_path', {{ targetPath }}),
    pickFolder: (title) => invoke('desktop_pick_folder', {{ title: title || null }}),
    clipboard: {{
      writeText: (text) => invoke('desktop_clipboard_write_text', {{ text: String(text || '') }}),
    }},
    init: {{
      getState: () => invoke('desktop_init_get_state'),
    }},
    diagnostics: {{
      collect: () => invoke('desktop_diagnostics_collect'),
    }},
    update: {{
      getState: () => invoke('desktop_update_get_state'),
      check: () => invoke('desktop_update_check'),
      download: () => invoke('desktop_update_download'),
      installNow: () => invoke('desktop_update_install_now'),
      updateNow: () => invoke('desktop_update_now'),
      dismiss: (choice) => invoke('desktop_update_dismiss', {{ choice: String(choice || 'later') }}),
    }},
    startupBackground: {{
      getState: () => invoke('desktop_startup_background_get'),
      setEnabled: (enabled) => invoke('desktop_startup_background_set', {{ enabled: !!enabled }}),
    }},
    closeToTray: {{
      getState: () => invoke('desktop_close_to_tray_get'),
      setEnabled: (enabled) => invoke('desktop_close_to_tray_set', {{ enabled: !!enabled }}),
    }},
    storage: {{
      getState: () => invoke('desktop_storage_get_state'),
      setShared: (shared) => invoke('desktop_storage_set_shared', {{ shared: !!shared }}),
      relaunch: () => invoke('desktop_app_relaunch'),
    }},
    source: {{
      openBrowser: (sourceId, options) => invoke('desktop_source_open_browser', {{
        sourceId,
        closeWhenPassed: !!(options && options.closeWhenPassed),
        show: options && options.show !== undefined ? !!options.show : true,
      }}),
    }},
    notifications: {{
      show: (input) => invoke('desktop_notify', {{
        title: String((input && input.title) || ''),
        body: String((input && input.body) || ''),
        tag: input && input.tag ? String(input.tag) : null,
        destination: input && input.destination ? String(input.destination) : null,
      }}),
    }},
    trackers: {{
      openAuthorize: (url) => invoke('desktop_open_oauth_popup', {{ url: String(url || '') }}),
    }},
    window: {{
      getAlwaysOnTop: () => invoke('desktop_window_get_always_on_top'),
      setAlwaysOnTop: (enabled) => invoke('desktop_window_set_always_on_top', {{ enabled: !!enabled }}),
      setProgress: (fraction) => invoke('desktop_window_set_progress', {{
        fraction: typeof fraction === 'number' ? fraction : null,
      }}),
      setBadge: (count, dataUrl) => invoke('desktop_window_set_badge', {{
        count: Math.max(0, Math.floor(Number(count) || 0)),
        dataUrl: typeof dataUrl === 'string' ? dataUrl : null,
      }}),
    }},
    lock: {{
      getState: () => invoke('desktop_lock_get_state'),
      set: (input) => invoke('desktop_lock_set', {{
        currentPin: input && input.currentPin ? String(input.currentPin) : null,
        newPin: String((input && input.newPin) || ''),
        idleMinutes: Number((input && input.idleMinutes) || 0),
      }}),
      clear: (input) => invoke('desktop_lock_clear', {{
        currentPin: String((input && input.currentPin) || ''),
      }}),
      lockNow: () => invoke('desktop_lock_now'),
    }},
    capture: {{
      getHidden: () => invoke('desktop_capture_get_hidden'),
      setHidden: (hidden) => invoke('desktop_capture_set_hidden', {{ hidden: !!hidden }}),
    }},
    archives: {{
      list: () => invoke('desktop_archives_list'),
      import: (kind) => invoke('desktop_archives_import', {{ kind: kind || 'file' }}),
      openPending: () => invoke('desktop_archives_open_pending'),
      importDropped: (file) => invoke('desktop_archives_import_dropped', {{
        filePath: (file && file.path) || '',
      }}),
      libraryFolders: () => invoke('desktop_archives_library_folders'),
      addLibraryFolder: () => invoke('desktop_archives_add_library_folder'),
      removeLibraryFolder: (folder) => invoke('desktop_archives_remove_library_folder', {{ folder }}),
      rescan: () => invoke('desktop_archives_rescan'),
      page: (id, index) => invoke('desktop_archives_page', {{ id, index }}).then((p) => ({{
        bytes: b64ToBytes(p.bytesBase64),
        mime: p.mime,
      }})),
      remove: (id) => invoke('desktop_archives_remove', {{ id }}),
    }},
    commands: {{
      subscribe: (listener) => {{
        if (typeof listener !== 'function') return () => {{}};
        commandListeners.add(listener);
        return () => {{ commandListeners.delete(listener); }};
      }},
    }},
    auth: {{
      clearCachedSession: () => Promise.resolve({{ success: true }}),
      syncCachedSession: () => Promise.resolve({{ success: true }}),
    }},
  }};

  // Global desktop keyboard accelerators matching Electron's app-menu.ts.
  window.addEventListener('keydown', (e) => {{
    const mod = e.ctrlKey || e.metaKey;
    if (e.key === 'F11' && !mod && !e.altKey) {{
      e.preventDefault();
      invoke('desktop_window_toggle_fullscreen').catch(() => {{}});
      return;
    }}
    if (e.altKey && !mod && !e.shiftKey) {{
      if (e.key === 'ArrowLeft') {{ e.preventDefault(); history.back(); return; }}
      if (e.key === 'ArrowRight') {{ e.preventDefault(); history.forward(); return; }}
    }}
    if (!mod || e.altKey) return;
    if (e.shiftKey && e.key.toLowerCase() === 'p') {{
      e.preventDefault();
      window.__PM_DISPATCH_COMMAND__({{ type: 'command-palette' }});
      return;
    }}
    if (e.shiftKey) return;
    const routes = {{ '1': '/', '2': '/discover', '3': '/history', '4': '/downloads', '5': '/upcoming', ',': '/settings' }};
    const dest = routes[e.key];
    if (dest) {{
      e.preventDefault();
      window.__PM_DISPATCH_COMMAND__({{ type: 'navigate', path: dest }});
    }}
  }}, true);
}})();"#
    )
}

