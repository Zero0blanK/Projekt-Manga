use super::*;

impl EngineManager {
    pub async fn start_suwayomi(&self) -> Result<Value, String> {
        self.start_managed_engine(ManagedEngine::Suwayomi).await?;
        Ok(self.suwayomi_engine_status().await)
    }

    async fn wait_for_peer_suwayomi(
        &self,
        dir: &Path,
        startup: &Startup,
        max_wait: Duration,
        require_pid_alive: bool,
    ) -> Option<String> {
        let deadline = Instant::now() + max_wait;
        let mut tick = tokio::time::interval(Duration::from_millis(500));
        loop {
            tick.tick().await;
            if !self.suwayomi.lock().await.is_current_start(startup) {
                return None;
            }
            let poll_port = read_suwayomi_conf_port(dir).unwrap_or(SUWAYOMI_PORT);
            let base = format!("http://127.0.0.1:{poll_port}");
            let auth = read_suwayomi_conf_auth(dir);
            if self.probe_suwayomi_endpoint(&base, auth.as_ref()).await {
                return Some(base);
            }
            if Instant::now() >= deadline || (require_pid_alive && !suwayomi_peer_pid_alive(dir)) {
                return None;
            }
        }
    }

    pub(super) async fn run_suwayomi_start(&self, startup: &Startup, gate: &Mutex<()>) -> Result<(String, Option<String>), String> {
        let process_guard = gate.lock().await;
        if !self.suwayomi.lock().await.is_current_start(startup) {
            return Err("Suwayomi startup was stopped.".to_string());
        }
        let dir = self.suwayomi_dir();
        let (jar, _, _) = find_suwayomi_jar(&dir).ok_or("Suwayomi engine is not installed yet.")?;
        let java = self
            .resolve_java(&dir, &self.anime_dir())
            .ok_or("Java 21 runtime not found. Reinstall the engine to download Java 21.")?;

        // Persist mode="built-in" so GraphQL endpoints and Node server know the built-in engine is active.
        let mut settings = self.load_suwayomi_settings();
        if settings.mode != "built-in" && settings.mode != "engine" {
            settings.mode = "built-in".to_string();
            settings.url = format!("http://127.0.0.1:{SUWAYOMI_PORT}");
            self.save_suwayomi_settings(&settings);
        }

        let data_root = dir.join("data");
        let _ = std::fs::create_dir_all(&data_root);
        let conf_auth = read_suwayomi_conf_auth(&dir);
        let target_port = read_suwayomi_conf_port(&dir).unwrap_or(SUWAYOMI_PORT);

        // If another local server (e.g., Node in `npm run dev:all`) already started or is booting
        // Suwayomi on this shared data folder, adopt that live loopback endpoint instead of
        // spawning a second JVM that collides on H2 `database.mv.db` (exit code 8 / LocalSourceSetupFailure).
        let existing_base = format!("http://127.0.0.1:{target_port}");
        if self.probe_suwayomi_endpoint(&existing_base, conf_auth.as_ref()).await {
            return Ok((existing_base, None));
        }
        if suwayomi_peer_pid_alive(&dir) {
            drop(process_guard);
            if let Some(peer_base) = self
                .wait_for_peer_suwayomi(&dir, startup, Duration::from_secs(35), true)
                .await
            {
                return Ok((peer_base, None));
            }
            if !self.suwayomi.lock().await.is_current_start(startup) {
                return Err("Suwayomi startup was stopped.".to_string());
            }
            // Peer exited before answering; re-acquire the gate and start our own JVM below.
            let re_guard = gate.lock().await;
            return self
                .spawn_suwayomi_child(
                    startup,
                    re_guard,
                    &dir,
                    &data_root,
                    &jar,
                    &java,
                    &settings,
                    conf_auth,
                )
                .await;
        }

        self.spawn_suwayomi_child(
            startup,
            process_guard,
            &dir,
            &data_root,
            &jar,
            &java,
            &settings,
            conf_auth,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn spawn_suwayomi_child(
        &self,
        startup: &Startup,
        process_guard: tokio::sync::MutexGuard<'_, ()>,
        dir: &Path,
        data_root: &Path,
        jar: &Path,
        java: &Path,
        settings: &SuwayomiSettings,
        conf_auth: Option<(String, String)>,
    ) -> Result<(String, Option<String>), String> {
        let target_port = read_suwayomi_conf_port(dir).unwrap_or(SUWAYOMI_PORT);
        let enable_kcef = settings.cloudflare_bypass && !cfg!(target_os = "macos");
        let clearance_url = self.clearance.start().await.ok();
        let xmx_flag = format!(
            "-Xmx{}m",
            settings.memory_mb.clamp(MIN_SUWAYOMI_MEMORY_MB, MAX_SUWAYOMI_MEMORY_MB)
        );
        let mut cmd = Command::new(java);
        cmd.current_dir(data_root)
            .args([
                "-Xms32m",
                xmx_flag.as_str(),
                "-XX:+UseZGC",
                "-XX:+ZGenerational",
                "-XX:+ZUncommit",
                "-XX:ZUncommitDelay=30",
                "-XX:MaxMetaspaceSize=128m",
            ]);
        if !enable_kcef {
            cmd.arg("-Djava.awt.headless=true");
        }
        cmd.args([
                &format!("-Dsuwayomi.tachidesk.config.server.rootDir={}", data_root.display()),
                &format!("-Dsuwayomi.tachidesk.config.server.port={target_port}"),
                "-Dsuwayomi.tachidesk.config.server.ip=127.0.0.1",
                "-Dsuwayomi.tachidesk.config.server.webUIEnabled=false",
                "-Dsuwayomi.tachidesk.config.server.systemTrayEnabled=false",
                "-Dsuwayomi.tachidesk.config.server.initialOpenInBrowserEnabled=false",
                &format!("-Dsuwayomi.tachidesk.config.server.kcefEnabled={enable_kcef}"),
            ]);
        if let Some(ref url) = clearance_url {
            cmd.args([
                "-Dsuwayomi.tachidesk.config.server.flareSolverrEnabled=true",
                &format!("-Dsuwayomi.tachidesk.config.server.flareSolverrUrl={url}"),
                "-Dsuwayomi.tachidesk.config.server.flareSolverrTimeout=120",
            ]);
        }
        cmd.arg("-jar")
            .arg(jar)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        #[cfg(windows)]
        {
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let spawned_pid: Option<u32>;
        {
            let mut g = self.suwayomi.lock().await;
            if !g.is_current_start(startup) {
                return Err("Suwayomi startup was stopped.".to_string());
            }
            let mut child = cmd.spawn().map_err(|e| format!("Failed to start Suwayomi JVM: {e}"))?;
            spawned_pid = child.id();
            if let Some(stdout) = child.stdout.take() {
                drain_engine_lines(stdout, self.suwayomi.clone(), startup.clone(), None);
            }
            if let Some(stderr) = child.stderr.take() {
                drain_engine_lines(stderr, self.suwayomi.clone(), startup.clone(), None);
            }
            g.child = Some(child);
        }
        drop(process_guard);

        let ready = async {
            let mut tick = tokio::time::interval(Duration::from_millis(500));
            loop {
                tick.tick().await;
                let poll_port = read_suwayomi_conf_port(dir).unwrap_or(target_port);
                let base = format!("http://127.0.0.1:{poll_port}");
                let url = format!("{base}/api/graphql");
                let auth = read_suwayomi_conf_auth(dir).or_else(|| conf_auth.clone());
                let mut req = self.http.post(&url)
                    .timeout(Duration::from_secs(3))
                    .json(&json!({ "query": "{ aboutServer { name version } }" }));
                if let Some((ref user, ref password)) = auth {
                    req = req.basic_auth(user, Some(password));
                }
                if let Ok(resp) = req.send().await {
                    if resp.status().is_success() || resp.status().as_u16() == 401 {
                        return Ok((base, None));
                    }
                }
            }
        };
        let outcome = tokio::select! {
            result = tokio::time::timeout(Duration::from_secs(90), ready) => {
                result.map_err(|_| "Suwayomi took too long to start".to_string())?
            }
            error = watch_starting_child(&self.suwayomi, startup) => Err(error),
            result = wait_start(startup.subscribe()) => {
                result.and(Err("Suwayomi startup was stopped.".to_string()))
            }
        };

        // Write `engine.pid` only after our child actually won startup and is answering, so we
        // never clobber a peer server's live PID on an H2 database lock race.
        if outcome.is_ok() {
            if let Some(pid) = spawned_pid {
                let pid_payload = json!({
                    "pid": pid,
                    "jar": jar.to_string_lossy(),
                    "dataDir": data_root.to_string_lossy(),
                });
                if let Ok(raw) = serde_json::to_string(&pid_payload) {
                    let _ = std::fs::write(dir.join("engine.pid"), raw);
                }
            }
        }

        // Race-condition recovery: if a peer server started Suwayomi on the same data dir right as
        // we spawned, our child exits with code 8 (LocalSourceSetupFailure) because H2 locked
        // `database.mv.db`. Clear our dead child and adopt the live peer once it finishes booting.
        if let Err(ref err_msg) = outcome {
            let lock_exit = err_msg.contains("exit code: 8")
                || err_msg.contains("LocalSourceSetupFailure")
                || err_msg.contains("database.mv.db");
            if lock_exit {
                {
                    let mut g = self.suwayomi.lock().await;
                    let _ = g.child.take();
                }
                if let Some(peer_base) = self
                    .wait_for_peer_suwayomi(dir, startup, Duration::from_secs(20), false)
                    .await
                {
                    return Ok((peer_base, None));
                }
            }
        }

        outcome
    }

    pub async fn stop_suwayomi(&self) -> Value {
        self.stop_managed_engine(ManagedEngine::Suwayomi, false).await;
        self.suwayomi_engine_status().await
    }

    pub async fn cancel_suwayomi_download(&self) -> Value {
        let mut g = self.suwayomi.lock().await;
        if let Some(ref flag) = g.cancel_download {
            flag.store(true, Ordering::Relaxed);
        }
        if g.state == "downloading" {
            g.download_step = None;
            g.state = if find_suwayomi_jar(&self.suwayomi_dir()).is_some() {
                "stopped"
            } else {
                "not-installed"
            }
            .to_string();
        }
        drop(g);
        self.suwayomi_engine_status().await
    }

    pub async fn check_suwayomi_updates(&self) -> Value {
        let current_ver = find_suwayomi_jar(&self.suwayomi_dir()).map(|(_, ver, _)| ver);
        if let Ok(resp) = self
            .public_http
            .get(SUWAYOMI_RELEASES_API)
            .header("Accept", "application/vnd.github+json")
            .send()
            .await
        {
            if let Ok(rel) = resp.json::<Value>().await {
                if let Some(tag) = rel.get("tag_name").and_then(|v| v.as_str()) {
                    let norm_tag = tag.trim_start_matches('v');
                    let update = match current_ver.as_deref() {
                        Some(cur) if cur.trim_start_matches('v') != norm_tag => {
                            Some(json!({ "server": tag, "version": tag }))
                        }
                        _ => None,
                    };
                    self.suwayomi.lock().await.available_update = update;
                }
            }
        }
        self.suwayomi_engine_status().await
    }

    pub async fn set_suwayomi_cloudflare_bypass(&self, enabled: bool) -> Value {
        let mut s = self.load_suwayomi_settings();
        s.cloudflare_bypass = enabled;
        self.save_suwayomi_settings(&s);
        self.suwayomi_engine_status().await
    }

    pub async fn install_suwayomi(&self) -> Result<Value, String> {
        let dir = self.suwayomi_dir();
        let sibling_dir = self.anime_dir();
        let _ = std::fs::create_dir_all(&dir);
        let cancel = {
            let mut g = self.suwayomi.lock().await;
            match g.reserve_install("server")? {
                Some(flag) => flag,
                None => {
                    drop(g);
                    return Ok(self.suwayomi_engine_status().await);
                }
            }
        };
        let http = self.public_http.clone();
        let dl_http = self.download_http.clone();
        let suw_ref = Arc::clone(&self.suwayomi);
        let mgr = self.clone();

        tokio::spawn(async move {
            let res: Result<(), String> = async {
                let rel: Value = http
                    .get(SUWAYOMI_RELEASES_API)
                    .header("Accept", "application/vnd.github+json")
                    .send()
                    .await
                    .map_err(|e| format!("Fetch release: {e}"))?
                    .json()
                    .await
                    .map_err(|e| format!("Parse release: {e}"))?;
                let tag = sanitize_version_segment(
                    rel.get("tag_name")
                        .and_then(|v| v.as_str())
                        .ok_or("Missing release tag_name")?,
                )?;
                let assets = rel
                    .get("assets")
                    .and_then(|v| v.as_array())
                    .ok_or("Release has no assets")?;
                let asset = assets
                    .iter()
                    .find(|a| {
                        a.get("name")
                            .and_then(|n| n.as_str())
                            .is_some_and(|n| n.ends_with(".jar"))
                    })
                    .ok_or("No Suwayomi .jar asset found in latest release")?;
                let dl_url = asset
                    .get("browser_download_url")
                    .and_then(|v| v.as_str())
                    .ok_or("Missing download URL")?;
                let expected_sha = resolve_github_asset_sha256(&http, assets, asset).await;

                let jar_dest = dir.join("server").join(&tag).join("Suwayomi-Server.jar");
                stream_download_to_file(&dl_http, dl_url, &jar_dest, "server", &suw_ref, &cancel)
                    .await?;
                if let Some(ref sha) = expected_sha {
                    verify_file_sha256(&jar_dest, sha, "Suwayomi-Server.jar")?;
                }

                let runtime_ver =
                    ensure_bundled_jre(&http, &dl_http, &dir, &sibling_dir, &suw_ref, &cancel)
                        .await?;

                let rec = json!({
                    "active": { "server": tag, "runtime": runtime_ver },
                    "previous": Value::Null,
                    "memoryMb": 256,
                    "startWithServer": true,
                    "autoUpdate": true,
                });
                let _ = tokio::fs::write(
                    dir.join("engine.json"),
                    serde_json::to_string_pretty(&rec).unwrap_or_default(),
                )
                .await;
                Ok(())
            }
            .await;

            let installed = find_suwayomi_jar(&dir).is_some();
            let startup = suw_ref.lock().await.finish_install(res, installed);
            if let Some(startup) = startup {
                mgr.launch_managed_engine(ManagedEngine::Suwayomi, startup);
            }
        });
        Ok(self.suwayomi_engine_status().await)
    }

    pub async fn remove_suwayomi(&self, keep_data: bool) -> Value {
        let _ = self.stop_suwayomi().await;
        let dir = self.suwayomi_dir();
        if keep_data {
            for part in ["server", "runtime", "logs", "engine.json"] {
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
        let mut g = self.suwayomi.lock().await;
        g.state = "not-installed".to_string();
        g.error = None;
        drop(g);
        self.suwayomi_engine_status().await
    }

    pub async fn test_suwayomi_connection(&self) -> Result<Value, String> {
        let (base, user, pass) = self.ensure_suwayomi_endpoint().await?;
        let mut req = self
            .http
            .post(format!("{base}/api/graphql"))
            .json(&json!({
                "query": "query { aboutServer { name version } sources { nodes { id } } }"
            }));
        if let (Some(u), Some(p)) = (user, pass) {
            req = req.basic_auth(u, Some(p));
        }
        let resp = req
            .send()
            .await
            .map_err(|e| format!("Cannot reach Suwayomi at {base}: {e}"))?;
        if !resp.status().is_success() {
            return Err(format!("Suwayomi returned HTTP {}", resp.status().as_u16()));
        }
        let data: Value = resp
            .json()
            .await
            .map_err(|e| format!("Invalid GraphQL JSON: {e}"))?;
        let name = data
            .pointer("/data/aboutServer/name")
            .and_then(|v| v.as_str())
            .unwrap_or("Suwayomi");
        let version = data
            .pointer("/data/aboutServer/version")
            .and_then(|v| v.as_str())
            .unwrap_or("unknown");
        let sources = data
            .pointer("/data/sources/nodes")
            .and_then(|v| v.as_array())
            .map(|a| a.len())
            .unwrap_or(0);
        Ok(json!({
            "name": name,
            "version": version,
            "sources": sources,
        }))
    }

    pub fn use_proma_for_manga(&self) -> bool {
        let s = self.load_suwayomi_settings();
        if s.mode == "external" && !s.url.trim().is_empty() {
            return false;
        }
        if (s.mode == "built-in" || s.mode == "engine")
            && find_suwayomi_jar(&self.suwayomi_dir()).is_some()
        {
            return false;
        }
        env_var_pair("PROMA_ENGINES_URL", "ANIME_ENGINE_URL").is_some()
            || find_proma_engines_bin(&self.anime_dir()).is_some()
            || find_anime_jars(&self.anime_dir()).is_some()
            || self.anime_dir().join("data").join("engine.db").is_file()
    }

    pub async fn list_suwayomi_extensions(&self, db_path: &Path) -> Vec<Value> {
        if self.use_proma_for_manga() || self.active_suwayomi_endpoint().is_none() {
            self.wake_if_installed(true);
            return self.list_proma_manga_extensions(db_path).await;
        }
        let built_in_mode = matches!(
            self.load_suwayomi_settings().mode.as_str(),
            "built-in" | "engine"
        );
        if built_in_mode {
            self.wake_if_installed(false);
        }
        let Some((base, user, pass)) = self.active_suwayomi_endpoint() else {
            return vec![];
        };
        let mut req = self.http.post(format!("{base}/api/graphql")).json(&json!({
            "query": "query { extensions { nodes { pkgName name lang versionName iconUrl isInstalled hasUpdate isObsolete isNsfw storeIndexUrl } } }"
        }));
        if let (Some(u), Some(p)) = (user, pass) {
            req = req.basic_auth(u, Some(p));
        }
        let Ok(resp) = req.send().await else {
            if built_in_mode {
                let cached = read_cached_suwayomi_extensions(&self.suwayomi_dir());
                if !cached.is_empty() {
                    return cached;
                }
                return self.list_proma_manga_extensions(db_path).await;
            }
            return vec![];
        };
        let Ok(data) = resp.json::<Value>().await else {
            if built_in_mode {
                let cached = read_cached_suwayomi_extensions(&self.suwayomi_dir());
                if !cached.is_empty() {
                    return cached;
                }
                return self.list_proma_manga_extensions(db_path).await;
            }
            return vec![];
        };
        let list: Vec<Value> = data
            .pointer("/data/extensions/nodes")
            .and_then(|v| v.as_array())
            .map(|nodes| {
                nodes
                    .iter()
                    .filter_map(|n| format_suwayomi_graphql_ext(n, &base))
                    .collect()
            })
            .unwrap_or_default();
        if !list.is_empty() && built_in_mode {
            write_standby_json(
                &self.suwayomi_dir().join("cached-extensions.json"),
                &Value::Array(list.clone()),
            );
        }
        if list.is_empty() && built_in_mode {
            let cached = read_cached_suwayomi_extensions(&self.suwayomi_dir());
            if !cached.is_empty() {
                return cached;
            }
            return self.list_proma_manga_extensions(db_path).await;
        }
        list
    }

    async fn list_proma_manga_extensions(&self, db_path: &Path) -> Vec<Value> {
        // 1. Fetch installed manga extensions from running ProMa-Engines (or SQLite engine.db when asleep).
        let mut installed: Vec<Value> = if let Some((base, token)) = self.anime_engine_connection().await {
            match self
                .http
                .get(format!("{base}/manga/extensions"))
                .bearer_auth(&token)
                .send()
                .await
            {
                Ok(r) if r.status().is_success() => r.json::<Vec<Value>>().await.unwrap_or_default(),
                _ => vec![],
            }
        } else {
            vec![]
        };
        if installed.is_empty() {
            installed = read_disk_proma_extensions(&self.anime_dir(), "manga");
        }

        let installed_by_pkg: std::collections::HashMap<String, &Value> = installed
            .iter()
            .filter_map(|ext| {
                let pkg = ext.get("pkg").and_then(|v| v.as_str())?;
                Some((pkg.to_string(), ext))
            })
            .collect();
        let origins = load_extension_origins(&self.anime_dir());

        // 2. Load enabled manga extension repositories from SQLite and merge their indices.
        let db_p = db_path.to_path_buf();
        let repos: Vec<String> = tokio::task::spawn_blocking(move || {
            let Ok(conn) = db::open_db(&db_p) else {
                return vec![];
            };
            let Ok(mut stmt) = conn.prepare(
                "SELECT url FROM extension_repositories WHERE format = 'mihon' AND enabled = 1",
            ) else {
                return vec![];
            };
            stmt.query_map([], |r| r.get::<_, String>(0))
                .ok()
                .into_iter()
                .flatten()
                .filter_map(Result::ok)
                .collect()
        })
        .await
        .unwrap_or_default();

        let mut repo_fetch_failed = false;
        let mut offers_by_pkg: std::collections::HashMap<String, Vec<(String, Value)>> =
            std::collections::HashMap::new();
        let mut pkg_order: Vec<String> = Vec::new();
        for repo_url in &repos {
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
                offers_by_pkg
                    .entry(pkg.to_string())
                    .or_default()
                    .push((repo_url.clone(), entry));
            }
        }

        let mut seen = std::collections::HashSet::<String>::new();
        let mut out: Vec<Value> = Vec::new();
        for pkg in pkg_order {
            if !seen.insert(pkg.clone()) {
                continue;
            }
            let Some(offers) = offers_by_pkg.get(&pkg) else {
                continue;
            };
            let origin_key = format!("manga:{pkg}");
            let recorded_origin = origins.get(&origin_key).cloned();
            let chosen_idx = recorded_origin
                .as_deref()
                .and_then(|orig| offers.iter().position(|(u, _)| u == orig))
                .unwrap_or(0);
            let (repo_url, entry) = &offers[chosen_idx];
            let duplicate_repos: Vec<String> = offers
                .iter()
                .enumerate()
                .filter(|(i, _)| *i != chosen_idx)
                .map(|(_, (u, _))| u.clone())
                .collect();

            let raw_name = entry.get("name").and_then(|v| v.as_str()).unwrap_or(&pkg);
            let name = raw_name
                .strip_prefix("Tachiyomi:")
                .map(str::trim)
                .unwrap_or(raw_name);
            let available_version = entry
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
                .unwrap_or("all")
                .to_string();
            let is_nsfw = entry
                .get("nsfw")
                .map(|v| v.as_bool() == Some(true) || v.as_i64() == Some(1))
                .unwrap_or(false);
            let obsolete = entry_is_obsolete(entry);
            let incompatible = entry_is_incompatible(entry);
            let icon_url = extensions::resolve_apk_icon_url(repo_url, entry, &pkg);
            let installed_ext = installed_by_pkg.get(&pkg).copied();
            let inst_ver = installed_ext
                .and_then(|e| e.get("version").and_then(|v| v.as_str()))
                .map(ToString::to_string);
            let is_installed = installed_ext.is_some();
            let has_update = is_installed
                && extension_has_update(
                    inst_ver.as_deref().unwrap_or(""),
                    &available_version,
                    installed_ext.and_then(|e| e.get("code").and_then(|v| v.as_i64())),
                    entry.get("code").and_then(|v| v.as_i64()),
                );
            let sub_sources = extract_extension_sub_sources(entry, installed_ext, "suwayomi-");
            let status = resolve_extension_lifecycle_status(
                is_installed,
                has_update,
                false,
                obsolete,
                incompatible,
            );
            out.push(json!({
                "pkg_name": pkg,
                "name": name,
                "lang": lang,
                "version": inst_ver.clone().unwrap_or_else(|| available_version.clone()),
                "installed_version": inst_ver,
                "available_version": if available_version.is_empty() { Value::Null } else { json!(available_version) },
                "icon_url": icon_url,
                "is_nsfw": is_nsfw,
                "installed": is_installed,
                "has_update": has_update,
                "obsolete": obsolete,
                "orphaned": false,
                "repo_offline": false,
                "incompatible": incompatible,
                "unverified": true,
                "status": status,
                "source_count": sub_sources.len(),
                "sources": sub_sources,
                "repo": repo_url,
                "installed_repo": recorded_origin,
                "duplicate_repos": duplicate_repos,
            }));
        }

        // Include installed manga extensions missing from active repositories: mark as
        // `repo_offline` if any repository failed to refresh, otherwise `orphaned`.
        for ext in installed {
            let Some(pkg) = ext.get("pkg").and_then(|v| v.as_str()) else {
                continue;
            };
            if !seen.insert(pkg.to_string()) {
                continue;
            }
            let origin_key = format!("manga:{pkg}");
            let recorded_origin = origins.get(&origin_key).cloned();
            let orphaned = !repo_fetch_failed;
            let version = ext
                .get("version")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let sub_sources = extract_extension_sub_sources(&Value::Null, Some(&ext), "suwayomi-");
            let status = resolve_extension_lifecycle_status(true, false, orphaned, false, false);
            out.push(json!({
                "pkg_name": pkg,
                "name": ext.get("name").and_then(|v| v.as_str()).unwrap_or(pkg),
                "lang": ext.pointer("/sources/0/lang").and_then(|v| v.as_str()).unwrap_or("all"),
                "version": version,
                "installed_version": if version.is_empty() { Value::Null } else { json!(version) },
                "available_version": Value::Null,
                "icon_url": Value::Null,
                "is_nsfw": ext.get("nsfw").and_then(|v| v.as_bool()).unwrap_or(false),
                "installed": true,
                "has_update": false,
                "obsolete": false,
                "orphaned": orphaned,
                "repo_offline": repo_fetch_failed,
                "incompatible": false,
                "unverified": true,
                "status": status,
                "source_count": sub_sources.len(),
                "sources": sub_sources,
                "repo": Value::Null,
                "installed_repo": recorded_origin,
                "duplicate_repos": [],
            }));
        }

        out.sort_by(|a, b| {
            let na = a.get("name").and_then(|v| v.as_str()).unwrap_or("");
            let nb = b.get("name").and_then(|v| v.as_str()).unwrap_or("");
            na.to_ascii_lowercase().cmp(&nb.to_ascii_lowercase())
        });
        out
    }

    pub async fn change_suwayomi_extension(
        &self,
        db_path: &Path,
        pkg_name: &str,
        action: &str,
    ) -> Result<Value, String> {
        if self.use_proma_for_manga() || self.active_suwayomi_endpoint().is_none() {
            return self
                .change_proma_manga_extension(db_path, pkg_name, action)
                .await;
        }
        let _activity = self.begin_activity(ManagedEngine::Suwayomi).await;
        let (base, user, pass) = self.ensure_suwayomi_endpoint().await?;
        let patch_field = match action {
            "install" => json!({ "install": true }),
            "update" => json!({ "update": true }),
            "uninstall" => json!({ "uninstall": true }),
            _ => return Err("Unsupported extension action".to_string()),
        };
        let send_update = || {
            let mut req = self.http.post(format!("{base}/api/graphql")).json(&json!({
                "query": "mutation ($input: UpdateExtensionInput!) { updateExtension(input: $input) { extension { pkgName name lang versionName iconUrl isInstalled hasUpdate isObsolete isNsfw storeIndexUrl } } }",
                "variables": { "input": { "id": pkg_name, "patch": patch_field } }
            }));
            if let (Some(ref u), Some(ref p)) = (&user, &pass) {
                req = req.basic_auth(u, Some(p));
            }
            req
        };
        let resp = send_update()
            .send()
            .await
            .map_err(|e| format!("Suwayomi request failed: {e}"))?;
        let data: Value = resp.json().await.map_err(|e| format!("Invalid JSON: {e}"))?;
        let mut ext = data
            .pointer("/data/updateExtension/extension")
            .and_then(|n| format_suwayomi_graphql_ext(n, &base))
            .unwrap_or(Value::Null);
        if ext.is_null() && matches!(action, "install" | "update") {
            // Freshly booted Suwayomi may not have synced/fetched its extension repositories yet.
            self.sync_mihon_repos(db_path).await;
            let mut fetch_req = self.http.post(format!("{base}/api/graphql")).json(&json!({
                "query": "mutation { fetchExtensions(input: {}) { extensions { pkgName } } }"
            }));
            if let (Some(ref u), Some(ref p)) = (&user, &pass) {
                fetch_req = fetch_req.basic_auth(u, Some(p));
            }
            let _ = fetch_req.send().await;
            if let Ok(retry_resp) = send_update().send().await {
                if let Ok(retry_data) = retry_resp.json::<Value>().await {
                    ext = retry_data
                        .pointer("/data/updateExtension/extension")
                        .and_then(|n| format_suwayomi_graphql_ext(n, &base))
                        .unwrap_or(Value::Null);
                }
            }
        }
        Ok(ext)
    }

    async fn post_proma_manga_extension(
        &self,
        base: &str,
        token: &str,
        apk_url: &str,
        pkg: &str,
    ) -> Result<Value, (bool, String)> {
        let resp = self
            .http
            .post(format!("{base}/manga/extensions"))
            .bearer_auth(token)
            .timeout(Duration::from_secs(180))
            .json(&json!({ "apkUrl": apk_url, "pkg": pkg }))
            .send()
            .await
            .map_err(|e| (true, format!("ProMa-Engines manga install failed: {e}")))?;
        let status = resp.status();
        let body: Value = resp.json().await.unwrap_or(Value::Null);
        if !status.is_success() {
            let msg = body
                .get("error")
                .and_then(|v| v.as_str())
                .unwrap_or("ProMa-Engines rejected manga extension install");
            return Err((false, msg.to_string()));
        }
        Ok(body)
    }

    async fn change_proma_manga_extension(
        &self,
        db_path: &Path,
        pkg_name: &str,
        action: &str,
    ) -> Result<Value, String> {
        if !is_safe_pkg_name(pkg_name) {
            return Err("Invalid extension package name".to_string());
        }
        let _activity = self.begin_activity(ManagedEngine::Anime).await;
        if action == "uninstall" {
            let (base, token) = self.ensure_anime_engine_connection().await?;
            let resp = match self
                .http
                .delete(format!("{base}/manga/extensions/{}", urlencoding_seg(pkg_name)))
                .bearer_auth(&token)
                .send()
                .await
            {
                Ok(r) => r,
                Err(_) => {
                    let (retry_base, retry_token) = self.ensure_anime_engine_connection().await?;
                    self.http
                        .delete(format!(
                            "{retry_base}/manga/extensions/{}",
                            urlencoding_seg(pkg_name)
                        ))
                        .bearer_auth(&retry_token)
                        .send()
                        .await
                        .map_err(|e| format!("Remove manga extension failed: {e}"))?
                }
            };
            if !resp.status().is_success() {
                let code = resp.status().as_u16();
                let body: Value = resp.json().await.unwrap_or(Value::Null);
                let msg = body.get("error").and_then(|v| v.as_str()).unwrap_or("");
                if is_windows_file_lock_err(msg) || code == 500 {
                    let _ = self.stop_anime_engine().await;
                    remove_proma_ext_files(&self.anime_dir(), "manga", pkg_name);
                    let _ = self.start_anime_engine().await;
                } else {
                    return Err(if msg.is_empty() {
                        format!("ProMa-Engines answered HTTP {code}")
                    } else {
                        msg.to_string()
                    });
                }
            }
            remove_extension_origin(&self.anime_dir(), "manga", pkg_name);
            return Ok(json!({
                "pkg_name": pkg_name,
                "installed": false,
                "has_update": false,
                "obsolete": false,
                "orphaned": false,
                "status": "available",
            }));
        }

        if action != "install" && action != "update" {
            return Err("Unsupported extension action".to_string());
        }

        // Locate the APK entry across all enabled manga repositories, preferring the
        // originating repository when updating an existing installation.
        let db_p = db_path.to_path_buf();
        let mut repos: Vec<String> = tokio::task::spawn_blocking(move || {
            let Ok(conn) = db::open_db(&db_p) else {
                return vec![];
            };
            let Ok(mut stmt) = conn.prepare(
                "SELECT url FROM extension_repositories WHERE format = 'mihon' AND enabled = 1",
            ) else {
                return vec![];
            };
            stmt.query_map([], |r| r.get::<_, String>(0))
                .ok()
                .into_iter()
                .flatten()
                .filter_map(Result::ok)
                .collect()
        })
        .await
        .unwrap_or_default();
        if let Some(orig) = load_extension_origins(&self.anime_dir()).get(&format!("manga:{pkg_name}")) {
            if let Some(pos) = repos.iter().position(|u| u == orig) {
                let preferred = repos.remove(pos);
                repos.insert(0, preferred);
            }
        }

        let mut resolved: Option<(String, String, String, String, bool, Option<String>)> = None;
        for repo_url in repos {
            let Ok(entries) = extensions::fetch_apk_index(&self.public_http, &repo_url).await else {
                continue;
            };
            if let Some(entry) = entries
                .into_iter()
                .find(|e| e.get("pkg").and_then(|v| v.as_str()) == Some(pkg_name))
            {
                let apk_url = extensions::resolve_apk_download_url(&repo_url, &entry).await?;
                let icon_url = extensions::resolve_apk_icon_url(&repo_url, &entry, pkg_name);
                let raw_name = entry.get("name").and_then(|v| v.as_str()).unwrap_or(pkg_name);
                let name = raw_name.strip_prefix("Tachiyomi:").map(str::trim).unwrap_or(raw_name).to_string();
                let lang = entry.get("lang").and_then(|v| v.as_str()).unwrap_or("all").to_string();
                let is_nsfw = entry
                    .get("nsfw")
                    .map(|v| v.as_bool() == Some(true) || v.as_i64() == Some(1))
                    .unwrap_or(false);
                resolved = Some((apk_url, repo_url, name, lang, is_nsfw, icon_url));
                break;
            }
        }
        let (apk_url, repo_url, name, lang, is_nsfw, icon_url) =
            resolved.ok_or_else(|| format!("No enabled Mihon repository contains {pkg_name}"))?;

        let (base, token) = self.ensure_anime_engine_connection().await?;
        let installed = match self
            .post_proma_manga_extension(&base, &token, &apk_url, pkg_name)
            .await
        {
            Ok(v) => v,
            Err((true, _)) => {
                // Connection dropped (e.g. engine restarted or just exited); wake and retry once.
                let (retry_base, retry_token) = self.ensure_anime_engine_connection().await?;
                self.post_proma_manga_extension(&retry_base, &retry_token, &apk_url, pkg_name)
                    .await
                    .map_err(|(_, msg)| msg)?
            }
            Err((false, err)) if is_windows_file_lock_err(&err) => {
                let _ = self.stop_anime_engine().await;
                remove_proma_ext_files(&self.anime_dir(), "manga", pkg_name);
                let (new_base, new_token) = self.ensure_anime_engine_connection().await?;
                self.post_proma_manga_extension(&new_base, &new_token, &apk_url, pkg_name)
                    .await
                    .map_err(|(_, msg)| msg)?
            }
            Err((_, err)) => return Err(err),
        };
        save_extension_origin(&self.anime_dir(), "manga", pkg_name, &repo_url);
        self.clear_filter_cache();

        let ver = installed
            .get("version")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        Ok(json!({
            "pkg_name": pkg_name,
            "name": installed.get("name").and_then(|v| v.as_str()).unwrap_or(&name),
            "lang": lang,
            "version": ver,
            "installed_version": if ver.is_empty() { Value::Null } else { json!(ver) },
            "available_version": if ver.is_empty() { Value::Null } else { json!(ver) },
            "icon_url": icon_url,
            "is_nsfw": installed.get("nsfw").and_then(|v| v.as_bool()).unwrap_or(is_nsfw),
            "installed": true,
            "has_update": false,
            "obsolete": false,
            "orphaned": false,
            "repo_offline": false,
            "incompatible": false,
            "unverified": true,
            "status": "installed",
            "repo": repo_url,
            "installed_repo": repo_url,
        }))
    }

    pub async fn import_suwayomi_library(
        &self,
        db_path: &Path,
        user_id: Option<&str>,
    ) -> Result<Value, String> {
        let _activity = self.begin_activity(ManagedEngine::Suwayomi).await;
        let (base, user, pass) = self.ensure_suwayomi_endpoint().await?;
        let query = r#"query {
            mangas(condition: { inLibrary: true }) {
                nodes {
                    id sourceId title thumbnailUrl author artist description genre status
                    chapters {
                        nodes {
                            id name url chapterNumber scanlator uploadDate pageCount isRead isBookmarked lastPageRead
                        }
                    }
                }
            }
        }"#;
        let mut req = self.http.post(format!("{base}/api/graphql")).json(&json!({ "query": query }));
        if let (Some(u), Some(p)) = (user, pass) {
            req = req.basic_auth(u, Some(p));
        }
        let resp = req
            .send()
            .await
            .map_err(|e| format!("Suwayomi import failed: {e}"))?;
        let data: Value = resp.json().await.map_err(|e| format!("Invalid JSON: {e}"))?;
        let nodes = data
            .pointer("/data/mangas/nodes")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        let count = nodes.len();
        let db_p = db_path.to_path_buf();
        let uid = user_id.map(ToString::to_string);
        let base_for_thumb = base.clone();
        let chapters_imported = tokio::task::spawn_blocking(move || -> rusqlite::Result<usize> {
            let conn = db::open_db(&db_p)?;
            let now = db::now_iso();
            let mut ch_count = 0usize;
            for m in nodes {
                let id = m.get("id").and_then(|v| v.as_i64()).unwrap_or(0);
                let src_id = m.get("sourceId").and_then(|v| v.as_str()).unwrap_or("0");
                let raw_thumb = m.get("thumbnailUrl").and_then(|v| v.as_str()).unwrap_or("").trim();
                let thumb = if raw_thumb.starts_with('/') {
                    format!("{base_for_thumb}{raw_thumb}")
                } else {
                    raw_thumb.to_string()
                };
                let source_key = format!("suwayomi-{src_id}");
                let slug = format!("{id}");
                let payload = json!({
                    "slug": &slug,
                    "source": &source_key,
                    "title": m.get("title").and_then(|v| v.as_str()).unwrap_or("Untitled"),
                    "author": m.get("author").and_then(|v| v.as_str()).unwrap_or("Unknown"),
                    "artist": m.get("artist").and_then(|v| v.as_str()).unwrap_or("Unknown"),
                    "description": m.get("description").and_then(|v| v.as_str()).unwrap_or(""),
                    "thumbnail_url": thumb,
                    "status": m.get("status").and_then(|v| v.as_str()).unwrap_or("ONGOING"),
                    "genres": m.get("genre").cloned().unwrap_or(json!([])),
                    "in_library": true,
                    "kind": "manga",
                });
                let Ok((manga_row, _)) =
                    db::add_or_upsert_manga_for_user(&conn, &payload, uid.as_deref())
                else {
                    continue;
                };
                let Some(manga_id) = manga_row.get("id").and_then(|v| v.as_str()).map(ToString::to_string) else {
                    continue;
                };
                if let Some(chapters) = m.pointer("/chapters/nodes").and_then(|v| v.as_array()) {
                    for ch in chapters {
                        let ch_raw_id = ch
                            .get("id")
                            .and_then(|v| v.as_i64().map(|n| n.to_string()).or_else(|| v.as_str().map(ToString::to_string)))
                            .unwrap_or_default();
                        if ch_raw_id.is_empty() {
                            continue;
                        }
                        let release_date = ch
                            .get("uploadDate")
                            .and_then(|v| v.as_i64().or_else(|| v.as_str().and_then(|s| s.parse().ok())))
                            .filter(|&ms| ms > 0)
                            .and_then(|ms| chrono::DateTime::from_timestamp_millis(ms))
                            .map(|dt| dt.to_rfc3339_opts(chrono::SecondsFormat::Millis, true));
                        let ch_val = json!({
                            "source_chapter_key": ch_raw_id,
                            "url": ch.get("url").and_then(|v| v.as_str()).unwrap_or(""),
                            "name": ch.get("name").cloned().unwrap_or(Value::Null),
                            "scanlator": ch.get("scanlator").cloned().unwrap_or(Value::Null),
                            "chapter_number": ch.get("chapterNumber").and_then(|v| v.as_f64()).unwrap_or(-1.0),
                            "page_count": ch.get("pageCount").and_then(|v| v.as_i64()).filter(|&n| n > 0),
                            "release_date": release_date,
                        });
                        if let Ok(cid) = db::upsert_chapter_from_value(
                            &conn,
                            Some(&manga_id),
                            &source_key,
                            &slug,
                            &ch_val,
                        ) {
                            ch_count += 1;
                            let is_read = ch.get("isRead").and_then(|v| v.as_bool()).unwrap_or(false);
                            let is_bm = ch.get("isBookmarked").and_then(|v| v.as_bool()).unwrap_or(false);
                            let last_page = ch.get("lastPageRead").and_then(|v| v.as_i64()).unwrap_or(0).max(0);
                            if is_read || is_bm || last_page > 0 {
                                if let Some(ref u) = uid {
                                    let _ = conn.execute(
                                        "INSERT INTO user_chapter_state
                                         (id, user_id, chapter_id, is_read, is_bookmark, last_page_read, last_position_sec, updated_at, edited_at)
                                         VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, ?7, ?7)
                                         ON CONFLICT(user_id, chapter_id) DO UPDATE SET
                                           is_read = MAX(user_chapter_state.is_read, excluded.is_read),
                                           is_bookmark = MAX(user_chapter_state.is_bookmark, excluded.is_bookmark),
                                           last_page_read = MAX(user_chapter_state.last_page_read, excluded.last_page_read),
                                           updated_at = excluded.updated_at,
                                           edited_at = excluded.edited_at",
                                        rusqlite::params![db::new_id(), u, &cid, is_read, is_bm, last_page, &now],
                                    );
                                } else {
                                    let _ = conn.execute(
                                        "UPDATE chapters
                                         SET is_read = MAX(is_read, ?1),
                                             is_bookmark = MAX(is_bookmark, ?2),
                                             last_page_read = MAX(last_page_read, ?3),
                                             updated_at = ?4
                                         WHERE id = ?5",
                                        rusqlite::params![is_read, is_bm, last_page, &now, &cid],
                                    );
                                }
                            }
                        }
                    }
                }
            }
            Ok(ch_count)
        })
        .await
        .map_err(|e| format!("Task error: {e}"))?
        .map_err(|e| format!("DB error: {e}"))?;

        Ok(json!({ "id": db::new_id(), "titles": count, "chapters": chapters_imported }))
    }


    pub async fn sync_mihon_repos(&self, db_path: &Path) {
        let Some((base, user, pass)) = self.active_suwayomi_endpoint() else {
            return;
        };
        let db_p = db_path.to_path_buf();
        let wanted: Vec<String> = tokio::task::spawn_blocking(move || {
            let Ok(conn) = db::open_db(&db_p) else {
                return vec![];
            };
            let Ok(mut stmt) = conn.prepare(
                "SELECT url FROM extension_repositories WHERE format = 'mihon' AND enabled = 1",
            ) else {
                return vec![];
            };
            stmt.query_map([], |r| r.get::<_, String>(0))
                .ok()
                .into_iter()
                .flatten()
                .filter_map(Result::ok)
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect()
        })
        .await
        .unwrap_or_default();

        let post_gql = |query: &str, variables: Value| {
            let mut req = self
                .http
                .post(format!("{base}/api/graphql"))
                .json(&json!({ "query": query, "variables": variables }));
            if let (Some(ref u), Some(ref p)) = (&user, &pass) {
                req = req.basic_auth(u, Some(p));
            }
            req
        };

        // Suwayomi 2.4 uses `extensionStores` + `addExtensionStore` / `removeExtensionStore` + `fetchExtensions`.
        let list_resp = post_gql("query { extensionStores { nodes { indexUrl name } } }", json!({}))
            .send()
            .await
            .ok();
        let current_stores: Option<Vec<String>> = match list_resp {
            Some(r) if r.status().is_success() => r.json::<Value>().await.ok().and_then(|v| {
                v.pointer("/data/extensionStores/nodes")
                    .and_then(|n| n.as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|item| item.get("indexUrl").and_then(|u| u.as_str()).map(ToString::to_string))
                            .collect()
                    })
            }),
            _ => None,
        };

        if let Some(current) = current_stores {
            let mut changed = false;
            for existing in &current {
                if !wanted.contains(existing) {
                    let _ = post_gql(
                        "mutation RemoveRepository($url: String!) { removeExtensionStore(input: { indexUrl: $url }) { extensionStore { indexUrl } } }",
                        json!({ "url": existing }),
                    )
                    .send()
                    .await;
                    changed = true;
                }
            }
            for url in &wanted {
                if !current.contains(url) {
                    let _ = post_gql(
                        "mutation AddRepository($url: String!) { addExtensionStore(input: { indexUrl: $url }) { extensionStore { indexUrl } } }",
                        json!({ "url": url }),
                    )
                    .send()
                    .await;
                    changed = true;
                }
            }
            if changed {
                let _ = post_gql(
                    "mutation { fetchExtensions(input: {}) { extensions { pkgName } } }",
                    json!({}),
                )
                .send()
                .await;
            }
            return;
        }

        // Legacy Suwayomi fallback (<2.4)
        let _ = post_gql(
            "mutation ($repos: [String!]!) { setSettings(input: { settings: { extensionRepos: $repos } }) { settings { extensionRepos } } }",
            json!({ "repos": wanted }),
        )
        .send()
        .await;
    }

}
