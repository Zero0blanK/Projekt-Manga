use super::*;

impl EngineManager {
    // â”€â”€â”€ Unified Anime + Manga APK Engine (ProMa-Engines) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

    pub async fn anime_engine_status(&self) -> Value {
        let dir = self.anime_dir();
        let rust_bin = find_proma_engines_bin(&dir);
        let jar_info = find_anime_jars(&dir);
        let installed = rust_bin.is_some() || jar_info.is_some();
        let cfg = self.load_anime_config();
        let external = env_var_pair("PROMA_ENGINES_URL", "ANIME_ENGINE_URL").is_some();
        let mut g = self.anime.lock().await;
        if let Some(ref mut child) = g.child {
            if matches!(child.try_wait(), Ok(Some(_))) {
                g.child = None;
                g.live_url = None;
                g.live_token = None;
                g.state = if installed { "stopped" } else { "not-installed" }.to_string();
            }
        } else if g.state == "not-installed" && installed {
            g.state = "stopped".to_string();
        }
        let disk_bytes = downloads::dir_size_bytes(&dir);
        let download = g.download_step.as_ref().map(|step| {
            json!({
                "step": step,
                "received": g.download_received,
                "total": g.download_total,
            })
        });
        let version = jar_info
            .as_ref()
            .map(|(_, _, ver, _)| ver.clone())
            .or_else(|| rust_bin.as_ref().map(|_| "0.4.2".to_string()));
        let runtime = if rust_bin.is_some() {
            Some("rust-proma-engines".to_string())
        } else {
            jar_info.as_ref().and_then(|(_, _, _, rt)| rt.clone())
        };
        let solver_status = self.solver.status_json().await;
        json!({
            "state": g.state,
            "supported": true,
            "external": external,
            "version": version,
            "runtime": runtime,
            "update": g.available_update,
            "download": download,
            "error": g.error,
            "lastLines": g.last_lines.iter().cloned().collect::<Vec<_>>(),
            "diskBytes": disk_bytes,
            "startWithServer": cfg.start_with_server,
            "autoUpdate": cfg.auto_update,
            "repository": ANIME_ENGINE_REPO,
            "cloudflareBypass": solver_status,
            "licenses": [
                {
                    "name": "ProMa-Engines",
                    "license": "MPL-2.0",
                    "url": format!("https://github.com/{ANIME_ENGINE_REPO}/blob/main/LICENSE"),
                },
                {
                    "name": "Suwayomi-Server",
                    "license": "MPL-2.0",
                    "url": "https://github.com/Suwayomi/Suwayomi-Server",
                },
                {
                    "name": "Aniyomi",
                    "license": "Apache-2.0",
                    "url": "https://github.com/aniyomiorg/aniyomi",
                },
                {
                    "name": "Mihon",
                    "license": "Apache-2.0",
                    "url": "https://github.com/mihonapp/mihon",
                },
                {
                    "name": "Eclipse Temurin",
                    "license": "GPL-2.0 with the Classpath Exception",
                    "url": "https://adoptium.net/about/",
                },
            ],
        })
    }

    pub async fn start_anime_engine(&self) -> Result<Value, String> {
        self.start_managed_engine(ManagedEngine::Anime).await?;
        Ok(self.anime_engine_status().await)
    }

    pub(super) async fn run_anime_start(
        &self,
        startup: &Startup,
        gate: &Mutex<()>,
    ) -> Result<(String, Option<String>), String> {
        let process_guard = gate.lock().await;
        if !self.anime.lock().await.is_current_start(startup) {
            return Err("Anime engine startup was stopped.".to_string());
        }
        let dir = self.anime_dir();
        let rust_bin = find_proma_engines_bin(&dir);
        let jar_info = find_anime_jars(&dir);
        if rust_bin.is_none() && jar_info.is_none() {
            return Err("ProMa-Engines is not installed yet.".to_string());
        }

        let data_root = dir.join("data");
        let _ = std::fs::create_dir_all(&data_root);
        cleanup_stale_pid_file(&dir.join("anime-engine.pid"));
        let token = random_hex_token();
        let (configured_provider, configured_url, solver_timeout, configured_fallback) =
            self.solver.ensure_active_solver().await;
        let clearance_url = self.clearance.start().await.ok();
        let (solver_provider, solver_url, solver_fallback) = if let Some(ref bridge_url) = clearance_url {
            if configured_provider == "off" || configured_url.is_none() {
                ("flaresolverr".to_string(), Some(bridge_url.clone()), false)
            } else {
                (configured_provider, Some(bridge_url.clone()), configured_fallback)
            }
        } else {
            (configured_provider, configured_url, configured_fallback)
        };

        let build_jvm_cmd = |engine_jar: &Path, libs_jar: &Option<PathBuf>| -> Result<Command, String> {
            let java = self
                .resolve_java(&dir, &self.suwayomi_dir())
                .ok_or("Java 21 runtime not found. Reinstall ProMa-Engines to download Java 21.")?;
            let mut c = Command::new(&java);
            c.args([
                "-Xms32m",
                "-Xmx256m",
                "-Xss4m",
                "-XX:+UseZGC",
                "-XX:+ZGenerational",
                "-XX:+ZUncommit",
                "-XX:ZUncommitDelay=30",
                "-XX:MaxMetaspaceSize=128m",
            ]);
            if let Some(ref libs) = libs_jar {
                let sep = if cfg!(windows) { ";" } else { ":" };
                let cp = format!("{}{sep}{}", engine_jar.display(), libs.display());
                c.args(["-cp", &cp, "engine.MainKt"]);
            } else {
                c.arg("-jar").arg(engine_jar);
            }
            Ok(c)
        };

        let configure_cmd = |cmd: &mut Command| {
            cmd.current_dir(&dir)
                .env("PROMA_ENGINES_TOKEN", &token)
                .env("ANIME_ENGINE_TOKEN", &token)
                .env("PROMA_ENGINES_DATA", &data_root)
                .env("ANIME_ENGINE_DATA", &data_root)
                .env("PROMA_ENGINES_PORT", "0")
                .env("ANIME_ENGINE_PORT", "0")
                .env("PROMA_ENGINES_SOLVER_PROVIDER", &solver_provider)
                .env("PROMA_ENGINES_SOLVER_TIMEOUT_SECS", solver_timeout.to_string())
                .env(
                    "PROMA_ENGINES_SOLVER_AS_FALLBACK",
                    if solver_fallback { "true" } else { "false" },
                )
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .kill_on_drop(true);
            if let Some(ref url) = solver_url {
                cmd.env("PROMA_ENGINES_SOLVER_URL", url);
            } else {
                cmd.env_remove("PROMA_ENGINES_SOLVER_URL");
            }
            #[cfg(windows)]
            {
                const CREATE_NO_WINDOW: u32 = 0x0800_0000;
                cmd.creation_flags(CREATE_NO_WINDOW);
            }
        };

        let mut candidates: Vec<Command> = Vec::new();
        if let Some(ref bin) = rust_bin {
            let mut c = Command::new(bin);
            if let Some(java) = self.resolve_java(&dir, &self.suwayomi_dir()) {
                c.env("PROMA_ENGINES_JAVA_BIN", &java)
                    .env("ANIME_ENGINE_JAVA_BIN", &java);
            }
            if let Some((ref engine_jar, Some(ref libs_jar), _, _)) = jar_info {
                c.env("PROMA_ENGINES_WORKER_JAR", engine_jar)
                    .env("ANIME_ENGINE_WORKER_JAR", engine_jar)
                    .env("PROMA_ENGINES_LIBS_JAR", libs_jar)
                    .env("ANIME_ENGINE_LIBS_JAR", libs_jar);
            }
            configure_cmd(&mut c);
            candidates.push(c);
        }
        if let Some((ref engine_jar, ref libs_jar, _, _)) = jar_info {
            match build_jvm_cmd(engine_jar, libs_jar) {
                Ok(mut c) => {
                    configure_cmd(&mut c);
                    candidates.push(c);
                }
                Err(err) if candidates.is_empty() => return Err(err),
                Err(_) => {}
            }
        }
        if candidates.is_empty() {
            return Err("ProMa-Engines is not installed yet.".to_string());
        }

        drop(process_guard);
        let mut last_err = String::new();
        let total_candidates = candidates.len();
        for (idx, mut cmd) in candidates.into_iter().enumerate() {
            let _attempt_guard = gate.lock().await;
            let (ready_tx, ready_rx) = tokio::sync::oneshot::channel::<u16>();
            let ready_tx = Arc::new(Mutex::new(Some(ready_tx)));
            {
                let mut g = self.anime.lock().await;
                if !g.is_current_start(startup) {
                    return Err("Anime engine startup was stopped.".to_string());
                }
                match cmd.spawn() {
                    Ok(mut child) => {
                        if let Some(pid) = child.id() {
                            let _ = std::fs::write(dir.join("anime-engine.pid"), pid.to_string());
                        }
                        if let Some(stdout) = child.stdout.take() {
                            drain_engine_lines(
                                stdout,
                                self.anime.clone(),
                                startup.clone(),
                                Some(ready_tx.clone()),
                            );
                        }
                        if let Some(stderr) = child.stderr.take() {
                            drain_engine_lines(
                                stderr,
                                self.anime.clone(),
                                startup.clone(),
                                Some(ready_tx.clone()),
                            );
                        }
                        g.child = Some(child);
                        g.live_token = Some(token.clone());
                    }
                    Err(e) => {
                        last_err = format!("Failed to start ProMa-Engines: {e}");
                        if idx + 1 < total_candidates {
                            continue;
                        }
                        return Err(last_err);
                    }
                }
            }
            drop(_attempt_guard);

            let outcome: Result<u16, String> = tokio::select! {
                result = tokio::time::timeout(Duration::from_secs(60), ready_rx) => {
                    match result {
                        Ok(Ok(port)) => Ok(port),
                        _ => {
                            let tail = self.anime.lock().await.last_lines.back().cloned().unwrap_or_default();
                            Err(if tail.is_empty() {
                                "The anime engine took too long to start".to_string()
                            } else {
                                format!("Anime engine failed to start: {tail}")
                            })
                        }
                    }
                }
                error = watch_starting_child(&self.anime, startup) => Err(error),
                result = wait_start(startup.subscribe()) => {
                    return result.and(Err("Anime engine startup was stopped.".to_string()));
                }
            };

            match outcome {
                Ok(port) => return Ok((format!("http://127.0.0.1:{port}"), Some(token))),
                Err(err) => {
                    let prev_child = self.anime.lock().await.child.take();
                    stop_engine_child(prev_child).await;
                    last_err = err;
                    if idx + 1 < total_candidates {
                        // Native binary failed (e.g., incompatible Linux glibc); retry with JVM host fallback.
                        continue;
                    }
                }
            }
        }
        Err(last_err)
    }

    pub async fn install_anime_engine(&self) -> Result<Value, String> {
        let dir = self.anime_dir();
        let sibling_dir = self.suwayomi_dir();
        let _ = std::fs::create_dir_all(&dir);
        let cancel = {
            let mut g = self.anime.lock().await;
            match g.reserve_install("engine")? {
                Some(flag) => flag,
                None => {
                    drop(g);
                    return Ok(self.anime_engine_status().await);
                }
            }
        };

        let http = self.public_http.clone();
        let dl_http = self.download_http.clone();
        let ani_ref = Arc::clone(&self.anime);
        let mgr = self.clone();

        tokio::spawn(async move {
            let res: Result<(), String> = async {
                let rel: Value = http
                    .get(ANIME_RELEASES_API)
                    .header("Accept", "application/vnd.github+json")
                    .send()
                    .await
                    .map_err(|e| format!("Fetch anime engine release: {e}"))?
                    .json()
                    .await
                    .map_err(|e| format!("Parse anime engine release: {e}"))?;
                let tag = sanitize_version_segment(
                    rel.get("tag_name")
                        .and_then(|v| v.as_str())
                        .ok_or("Missing release tag_name")?,
                )?;
                let assets = rel
                    .get("assets")
                    .and_then(|v| v.as_array())
                    .ok_or("Release has no assets")?;

                // Download native Rust ProMa-Engines host binary when published for this platform.
                if let Some(bin_asset_name) = platform_proma_asset_name() {
                    if let Some(bin_asset) = assets.iter().find(|a| {
                        a.get("name")
                            .and_then(|n| n.as_str())
                            .is_some_and(|n| n == bin_asset_name)
                    }) {
                        if let Some(bin_url) =
                            bin_asset.get("browser_download_url").and_then(|v| v.as_str())
                        {
                            let expected_sha =
                                resolve_github_asset_sha256(&http, assets, bin_asset).await;
                            let bin_dest = dir.join("bin").join(bin_asset_name);
                            stream_download_to_file(
                                &dl_http, bin_url, &bin_dest, "engine", &ani_ref, &cancel,
                            )
                            .await?;
                            if let Some(ref sha) = expected_sha {
                                verify_file_sha256(&bin_dest, sha, bin_asset_name)?;
                            }
                            #[cfg(unix)]
                            {
                                use std::os::unix::fs::PermissionsExt;
                                let _ = std::fs::set_permissions(
                                    &bin_dest,
                                    std::fs::Permissions::from_mode(0o755),
                                );
                            }
                        }
                    }
                }

                let engine_asset = find_proma_engine_jar_asset(assets)
                    .ok_or("No ProMa-Engines worker jar found in latest ProMa-Engines release")?;
                let engine_url = engine_asset
                    .get("browser_download_url")
                    .and_then(|v| v.as_str())
                    .ok_or("Missing engine jar URL")?;
                let engine_sha = resolve_github_asset_sha256(&http, assets, engine_asset).await;

                let jar_dest = dir.join("engine").join(&tag).join("proma-engines.jar");
                stream_download_to_file(&dl_http, engine_url, &jar_dest, "engine", &ani_ref, &cancel)
                    .await?;
                if let Some(ref sha) = engine_sha {
                    verify_file_sha256(&jar_dest, sha, "proma-engines.jar")?;
                }

                let mut libs_sha: Option<String> = None;
                if let Some(libs_asset) = find_proma_libs_jar_asset(assets) {
                    if let Some(libs_url) =
                        libs_asset.get("browser_download_url").and_then(|v| v.as_str())
                    {
                        let expected_libs_sha =
                            resolve_github_asset_sha256(&http, assets, libs_asset).await;
                        let tmp_libs = dir.join("libs").join("proma-engines-libs.jar");
                        stream_download_to_file(
                            &dl_http, libs_url, &tmp_libs, "libs", &ani_ref, &cancel,
                        )
                        .await?;
                        if let Some(ref sha) = expected_libs_sha {
                            verify_file_sha256(&tmp_libs, sha, "proma-engines-libs.jar")?;
                        }
                        if let Some(sha) = file_sha256_hex(&tmp_libs) {
                            let short = &sha[..sha.len().min(16)];
                            let final_libs = dir
                                .join("libs")
                                .join(short)
                                .join("proma-engines-libs.jar");
                            if let Some(p) = final_libs.parent() {
                                let _ = tokio::fs::create_dir_all(p).await;
                            }
                            let _ = tokio::fs::rename(&tmp_libs, &final_libs).await;
                            libs_sha = Some(sha);
                        }
                    }
                }

                let runtime_ver =
                    ensure_bundled_jre(&http, &dl_http, &dir, &sibling_dir, &ani_ref, &cancel)
                        .await?;

                let rec = json!({
                    "version": tag,
                    "runtime": runtime_ver,
                    "libsSha256": libs_sha,
                    "startWithServer": true,
                    "autoUpdate": true,
                    "memoryMb": 256,
                });
                let _ = tokio::fs::write(
                    dir.join("anime-engine.json"),
                    serde_json::to_string_pretty(&rec).unwrap_or_default(),
                )
                .await;
                Ok(())
            }
            .await;

            let installed =
                find_proma_engines_bin(&dir).is_some() || find_anime_jars(&dir).is_some();
            let startup = ani_ref.lock().await.finish_install(res, installed);
            if let Some(startup) = startup {
                mgr.launch_managed_engine(ManagedEngine::Anime, startup);
            }
        });

        Ok(self.anime_engine_status().await)
    }

    pub async fn stop_anime_engine(&self) -> Value {
        self.stop_managed_engine(ManagedEngine::Anime, false).await;
        self.anime_engine_status().await
    }

    pub async fn cancel_anime_engine_download(&self) -> Value {
        let mut g = self.anime.lock().await;
        if let Some(ref flag) = g.cancel_download {
            flag.store(true, Ordering::Relaxed);
        }
        if g.state == "downloading" {
            g.download_step = None;
            g.state = if find_proma_engines_bin(&self.anime_dir()).is_some()
                || find_anime_jars(&self.anime_dir()).is_some()
            {
                "stopped"
            } else {
                "not-installed"
            }
            .to_string();
        }
        drop(g);
        self.anime_engine_status().await
    }

    pub async fn check_anime_engine_updates(&self) -> Value {
        let dir = self.anime_dir();
        let current_ver = read_json_file(&dir.join("anime-engine.json"))
            .and_then(|v| v.get("version").and_then(|x| x.as_str()).map(ToString::to_string))
            .or_else(|| find_anime_jars(&dir).map(|(_, _, ver, _)| ver));
        if let Ok(resp) = self
            .public_http
            .get(ANIME_RELEASES_API)
            .header("Accept", "application/vnd.github+json")
            .send()
            .await
        {
            if let Ok(rel) = resp.json::<Value>().await {
                if let Some(tag) = rel.get("tag_name").and_then(|v| v.as_str()) {
                    let norm_tag = tag.trim_start_matches('v');
                    let update = match current_ver.as_deref() {
                        Some(cur) if cur.trim_start_matches('v') != norm_tag => {
                            Some(json!({ "version": tag }))
                        }
                        _ => None,
                    };
                    self.anime.lock().await.available_update = update;
                }
            }
        }
        self.anime_engine_status().await
    }

    /// Hot-pushes the current FlareSolverr/Byparr configuration to a running ProMa-Engines host
    /// (which recycles its ephemeral micro-JVM worker so the change applies immediately).
    pub async fn sync_solver_to_running_proma(&self) {
        let (configured_provider, configured_url, timeout_secs, configured_fallback) =
            self.solver.ensure_active_solver().await;
        let Some((base, token)) = self.anime_engine_connection().await else {
            return;
        };
        let clearance_url = self.clearance.start().await.ok();
        let (provider, url, as_response_fallback) = if let Some(ref bridge_url) = clearance_url {
            if configured_provider == "off" || configured_url.is_none() {
                ("flaresolverr".to_string(), Some(bridge_url.clone()), false)
            } else {
                (configured_provider, Some(bridge_url.clone()), configured_fallback)
            }
        } else {
            (configured_provider, configured_url, configured_fallback)
        };
        let payload = if provider == "off" || url.is_none() {
            json!({
                "provider": "off",
                "timeoutSecs": timeout_secs,
                "asResponseFallback": as_response_fallback,
            })
        } else {
            json!({
                "provider": provider,
                "url": url,
                "timeoutSecs": timeout_secs,
                "asResponseFallback": as_response_fallback,
            })
        };
        let _ = self
            .http
            .put(format!("{base}/config/solver"))
            .bearer_auth(&token)
            .timeout(Duration::from_secs(10))
            .json(&payload)
            .send()
            .await;
    }

    pub async fn remove_anime_engine(&self, keep_data: bool) -> Value {
        let _ = self.stop_anime_engine().await;
        let dir = self.anime_dir();
        if keep_data {
            for part in ["bin", "engine", "libs", "runtime", "logs", "anime-engine.json"] {
                let p = dir.join(part);
                if p.is_dir() {
                    let _ = std::fs::remove_dir_all(&p);
                } else if p.is_file() {
                    let _ = std::fs::remove_file(&p);
                }
            }
        } else {
            let _ = std::fs::remove_dir_all(&dir);
        }
        let mut g = self.anime.lock().await;
        g.state = "not-installed".to_string();
        g.error = None;
        drop(g);
        self.solver.stop_managed_flaresolverr().await;
        self.anime_engine_status().await
    }

    pub async fn anime_engine_connection(&self) -> Option<(String, String)> {
        if let (Some(u), Some(t)) = (
            env_var_pair("PROMA_ENGINES_URL", "ANIME_ENGINE_URL"),
            env_var_pair("PROMA_ENGINES_TOKEN", "ANIME_ENGINE_TOKEN"),
        ) {
            return Some((u.trim_end_matches('/').to_string(), t));
        }
        let installed = self.managed_installed(ManagedEngine::Anime);
        let mut g = self.anime.lock().await;
        if g.refresh_child(installed) {
            let _ = std::fs::remove_file(self.anime_dir().join("anime-engine.pid"));
        }
        if g.state == "running" {
            g.touch_used();
            if let (Some(u), Some(t)) = (g.live_url.clone(), g.live_token.clone()) {
                return Some((u, t));
            }
        }
        None
    }

    pub(super) async fn probe_anime_engine(&self, base: &str, token: &str) -> bool {
        matches!(
            self.http
                .get(format!("{base}/health"))
                .bearer_auth(token)
                .timeout(Duration::from_millis(1500))
                .send()
                .await,
            Ok(resp) if !resp.status().is_server_error()
        )
    }

    /// Returns an active ProMa-Engines connection, auto-starting (or restarting if unresponsive)
    /// the installed engine whenever any operation calls it.
    pub async fn ensure_anime_engine_connection(&self) -> Result<(String, String), String> {
        let external = env_var_pair("PROMA_ENGINES_URL", "ANIME_ENGINE_URL").is_some();
        if let Some((u, t)) = self.anime_engine_connection().await {
            if external || self.probe_anime_engine(&u, &t).await {
                if !external {
                    let g = self.anime.lock().await;
                    if g.state == "running" {
                        g.touch_used();
                    }
                }
                return Ok((u, t));
            }
            // Stale or crashed loopback child: stop cleanly and fall through to restart,
            // guarding on `startup.is_none()` so concurrent callers never cancel an active boot.
            let stale_running = {
                let g = self.anime.lock().await;
                g.state == "running" && g.startup.is_none()
            };
            if stale_running {
                self.stop_managed_engine(ManagedEngine::Anime, false).await;
            }
        }
        if !self.managed_installed(ManagedEngine::Anime) {
            return Err("ProMa-Engines isn't installed yet. Install it in Settings â†’ Extensions first.".to_string());
        }
        self.start_anime_engine().await?;
        self.anime_engine_connection()
            .await
            .ok_or_else(|| "ProMa-Engines started but isn't accepting connections yet.".to_string())
    }

    pub async fn list_anime_extensions(&self, db_path: &Path) -> Value {
        self.wake_if_installed(true);
        let conn_opt = self.anime_engine_connection().await;
        let engine_available = conn_opt.is_some()
            || find_proma_engines_bin(&self.anime_dir()).is_some()
            || find_anime_jars(&self.anime_dir()).is_some();

        // Fetch installed packages from the running Anime Engine (falling back to on-disk metadata
        // in `data/extensions/*.json` when the engine is stopped/standby).
        let mut installed: Vec<Value> = if let Some((ref base, ref token)) = conn_opt {
            match self
                .http
                .get(format!("{base}/extensions"))
                .bearer_auth(token)
                .send()
                .await
            {
                Ok(r) if r.status().is_success() => {
                    let val: Value = r.json().await.unwrap_or_else(|_| json!([]));
                    val.as_array()
                        .cloned()
                        .or_else(|| val.get("extensions").and_then(|v| v.as_array()).cloned())
                        .unwrap_or_default()
                }
                _ => vec![],
            }
        } else {
            vec![]
        };
        if installed.is_empty() {
            installed = read_disk_anime_extensions(&self.anime_dir());
        }

        let installed_by_pkg: std::collections::HashMap<String, &Value> = installed
            .iter()
            .filter_map(|ext| {
                let pkg = ext.get("pkg").and_then(|v| v.as_str())?;
                Some((pkg.to_string(), ext))
            })
            .collect();
        let origins = load_extension_origins(&self.anime_dir());

        // Load all enabled anime extension repositories from SQLite and merge their indices.
        let db_p = db_path.to_path_buf();
        let repos: Vec<(String, String, String)> = tokio::task::spawn_blocking(move || {
            let Ok(conn) = db::open_db(&db_p) else {
                return vec![];
            };
            let Ok(mut stmt) = conn.prepare(
                "SELECT id, COALESCE(name, url), url FROM extension_repositories WHERE format = 'aniyomi' AND enabled = 1",
            ) else {
                return vec![];
            };
            stmt.query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            })
            .ok()
            .into_iter()
            .flatten()
            .filter_map(Result::ok)
            .collect()
        })
        .await
        .unwrap_or_default();

        let mut repo_fetch_failed = false;
        let mut offers_by_pkg: std::collections::HashMap<String, Vec<(String, String, String, Value)>> =
            std::collections::HashMap::new();
        let mut pkg_order: Vec<String> = Vec::new();
        for (repo_id, repo_name, repo_url) in &repos {
            let Ok(entries) = extensions::fetch_apk_index(&self.public_http, repo_url).await else {
                repo_fetch_failed = true;
                continue;
            };
            for entry in entries {
                let Some(pkg) = entry.get("pkg").and_then(|v| v.as_str()) else {
                    continue;
                };
                if !offers_by_pkg.contains_key(pkg) {
                    pkg_order.push(pkg.to_string());
                }
                offers_by_pkg.entry(pkg.to_string()).or_default().push((
                    repo_id.clone(),
                    repo_name.clone(),
                    repo_url.clone(),
                    entry,
                ));
            }
        }

        let mut seen = std::collections::HashSet::<String>::new();
        let mut available: Vec<Value> = Vec::new();
        for pkg in pkg_order {
            if !seen.insert(pkg.clone()) {
                continue;
            }
            let Some(offers) = offers_by_pkg.get(&pkg) else {
                continue;
            };
            let origin_key = format!("anime:{pkg}");
            let recorded_origin = origins.get(&origin_key).cloned();
            let chosen_idx = recorded_origin
                .as_deref()
                .and_then(|orig| offers.iter().position(|(_, _, u, _)| u == orig))
                .unwrap_or(0);
            let (repo_id, repo_name, repo_url, entry) = &offers[chosen_idx];
            let duplicate_repos: Vec<String> = offers
                .iter()
                .enumerate()
                .filter(|(i, _)| *i != chosen_idx)
                .map(|(_, (_, _, u, _))| u.clone())
                .collect();

            let raw_name = entry.get("name").and_then(|v| v.as_str()).unwrap_or(&pkg);
            let name = raw_name
                .strip_prefix("Aniyomi:")
                .map(str::trim)
                .unwrap_or(raw_name);
            let version = entry
                .get("version")
                .and_then(|v| {
                    v.as_str()
                        .map(ToString::to_string)
                        .or_else(|| Some(v.to_string()))
                })
                .unwrap_or_default();
            let lang = entry
                .get("lang")
                .and_then(|v| v.as_str())
                .unwrap_or("en")
                .to_string();
            let nsfw = entry
                .get("nsfw")
                .map(|v| v.as_bool() == Some(true) || v.as_i64() == Some(1))
                .unwrap_or(false);
            let obsolete = entry_is_obsolete(entry);
            let incompatible = entry_is_incompatible(entry);
            let icon_url = extensions::resolve_apk_icon_url(repo_url, entry, &pkg)
                .unwrap_or_default();
            let installed_ext = installed_by_pkg.get(&pkg).copied();
            let inst_ver = installed_ext
                .and_then(|e| e.get("version").and_then(|v| v.as_str()))
                .map(ToString::to_string);
            let is_installed = installed_ext.is_some();
            let has_update = is_installed
                && extension_has_update(
                    inst_ver.as_deref().unwrap_or(""),
                    &version,
                    installed_ext.and_then(|e| e.get("code").and_then(|v| v.as_i64())),
                    entry.get("code").and_then(|v| v.as_i64()),
                );
            let sub_sources = extract_extension_sub_sources(entry, installed_ext, "aniyomi-");
            let status = resolve_extension_lifecycle_status(
                is_installed,
                has_update,
                false,
                obsolete,
                incompatible,
            );
            let display_repo_name =
                extensions::normalize_repository_display_name(Some(repo_name.as_str()), repo_url);
            available.push(json!({
                "repository_id": repo_id,
                "repository_name": display_repo_name,
                "repository_url": repo_url,
                "icon_url": icon_url,
                "pkg": pkg,
                "name": name,
                "version": version,
                "available_version": if version.is_empty() { Value::Null } else { json!(version) },
                "lang": lang,
                "nsfw": nsfw,
                "installed_version": inst_ver,
                "has_update": has_update,
                "obsolete": obsolete,
                "orphaned": false,
                "repo_offline": false,
                "incompatible": incompatible,
                "unverified": true,
                "status": status,
                "source_count": sub_sources.len(),
                "sources": sub_sources,
                "installed_repo": recorded_origin,
                "duplicate_repos": duplicate_repos,
            }));
        }

        // Retain installed anime extensions that are no longer listed in any active repository
        // so orphaned packages stay visible for migration and removal.
        for ext in &installed {
            let Some(pkg) = ext.get("pkg").and_then(|v| v.as_str()) else {
                continue;
            };
            if !seen.insert(pkg.to_string()) {
                continue;
            }
            let origin_key = format!("anime:{pkg}");
            let recorded_origin = origins.get(&origin_key).cloned();
            let orphaned = !repo_fetch_failed;
            let version = ext
                .get("version")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let sub_sources = extract_extension_sub_sources(&Value::Null, Some(ext), "aniyomi-");
            let status = resolve_extension_lifecycle_status(true, false, orphaned, false, false);
            available.push(json!({
                "repository_id": "",
                "repository_name": recorded_origin.as_deref().map(extensions::repository_name_from_url).unwrap_or_default(),
                "repository_url": recorded_origin,
                "icon_url": "",
                "pkg": pkg,
                "name": ext.get("name").and_then(|v| v.as_str()).unwrap_or(pkg),
                "version": version,
                "available_version": Value::Null,
                "lang": ext.pointer("/sources/0/lang").and_then(|v| v.as_str()).unwrap_or("all"),
                "nsfw": ext.get("nsfw").and_then(|v| v.as_bool()).unwrap_or(false),
                "installed_version": if version.is_empty() { json!("0") } else { json!(version) },
                "has_update": false,
                "obsolete": false,
                "orphaned": orphaned,
                "repo_offline": repo_fetch_failed,
                "incompatible": false,
                "unverified": true,
                "status": status,
                "source_count": sub_sources.len(),
                "sources": sub_sources,
                "installed_repo": recorded_origin,
                "duplicate_repos": [],
            }));
        }

        json!({
            "engine": engine_available,
            "available": available,
            "installed": installed,
        })
    }

    async fn post_anime_extension(
        &self,
        base: &str,
        token: &str,
        apk_url: &str,
        pkg: &str,
    ) -> Result<Value, (bool, String)> {
        let resp = self
            .http
            .post(format!("{base}/extensions"))
            .bearer_auth(token)
            .timeout(Duration::from_secs(180))
            .json(&json!({ "apkUrl": apk_url, "pkg": pkg }))
            .send()
            .await
            .map_err(|e| (true, format!("Anime engine install failed: {e}")))?;
        let status = resp.status();
        let body: Value = resp.json().await.unwrap_or(Value::Null);
        if !status.is_success() {
            let msg = body
                .get("error")
                .and_then(|v| v.as_str())
                .unwrap_or("Anime engine rejected extension install");
            return Err((false, msg.to_string()));
        }
        Ok(body)
    }

    pub async fn install_anime_extension(
        &self,
        db_path: &Path,
        repository_id: &str,
        pkg: &str,
    ) -> Result<Value, String> {
        if !is_safe_pkg_name(pkg) {
            return Err("Invalid extension package name".to_string());
        }
        let _activity = self.begin_activity(ManagedEngine::Anime).await;
        let db_p = db_path.to_path_buf();
        let rid = repository_id.to_string();
        let repo_url: String = tokio::task::spawn_blocking(move || -> Option<String> {
            let conn = db::open_db(&db_p).ok()?;
            conn.query_row(
                "SELECT url FROM extension_repositories WHERE id = ?1 AND format = 'aniyomi'",
                rusqlite::params![&rid],
                |r| r.get(0),
            )
            .ok()
        })
        .await
        .ok()
        .flatten()
        .ok_or("Aniyomi repository not found")?;

        let entries = extensions::fetch_apk_index(&self.public_http, &repo_url).await?;
        let entry = entries
            .into_iter()
            .find(|e| e.get("pkg").and_then(|v| v.as_str()) == Some(pkg))
            .ok_or_else(|| format!("The repository has no package {pkg}"))?;
        let apk_url = extensions::resolve_apk_download_url(&repo_url, &entry).await?;

        let (base, token) = self.ensure_anime_engine_connection().await?;
        let res = match self.post_anime_extension(&base, &token, &apk_url, pkg).await {
            Ok(v) => Ok(v),
            Err((true, _)) => {
                let (retry_base, retry_token) = self.ensure_anime_engine_connection().await?;
                self.post_anime_extension(&retry_base, &retry_token, &apk_url, pkg)
                    .await
                    .map_err(|(_, msg)| msg)
            }
            Err((false, err)) if is_windows_file_lock_err(&err) => {
                // Windows locks loaded extension JARs inside the JVM; stop engine, clear the old JAR,
                // restart cleanly, and retry the install once.
                let _ = self.stop_anime_engine().await;
                remove_anime_ext_files(&self.anime_dir(), pkg);
                let (new_base, new_token) = self.ensure_anime_engine_connection().await?;
                self.post_anime_extension(&new_base, &new_token, &apk_url, pkg)
                    .await
                    .map_err(|(_, msg)| msg)
            }
            Err((_, err)) => Err(err),
        };
        if res.is_ok() {
            save_extension_origin(&self.anime_dir(), "anime", pkg, &repo_url);
            self.clear_filter_cache();
        }
        res
    }

    pub async fn remove_anime_extension(&self, pkg: &str) -> Result<(), String> {
        if !is_safe_pkg_name(pkg) {
            return Err("Invalid extension package name".to_string());
        }
        let _activity = self.begin_activity(ManagedEngine::Anime).await;
        let (base, token) = self.ensure_anime_engine_connection().await?;
        let resp = match self
            .http
            .delete(format!("{base}/extensions/{}", urlencoding_seg(pkg)))
            .bearer_auth(&token)
            .send()
            .await
        {
            Ok(r) => r,
            Err(_) => {
                let (retry_base, retry_token) = self.ensure_anime_engine_connection().await?;
                self.http
                    .delete(format!("{retry_base}/extensions/{}", urlencoding_seg(pkg)))
                    .bearer_auth(&retry_token)
                    .send()
                    .await
                    .map_err(|e| format!("Remove anime extension failed: {e}"))?
            }
        };
        if resp.status().is_success() {
            remove_extension_origin(&self.anime_dir(), "anime", pkg);
            self.clear_filter_cache();
            return Ok(());
        }
        let status_code = resp.status().as_u16();
        let body: Value = resp.json().await.unwrap_or(Value::Null);
        let msg = body
            .get("error")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        if is_windows_file_lock_err(&msg) || status_code == 500 {
            let _ = self.stop_anime_engine().await;
            remove_anime_ext_files(&self.anime_dir(), pkg);
            remove_extension_origin(&self.anime_dir(), "anime", pkg);
            let _ = self.start_anime_engine().await;
            return Ok(());
        }
        Err(if msg.is_empty() {
            format!("Anime engine answered HTTP {status_code}")
        } else {
            msg
        })
    }

}
