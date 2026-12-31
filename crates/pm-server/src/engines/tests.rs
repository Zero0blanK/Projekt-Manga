use super::*;

#[cfg(test)]
mod suwayomi_endpoint_tests {
    use super::*;

    #[tokio::test]
    async fn active_suwayomi_endpoint_reads_server_conf_port_and_requires_installed_jar() {
        let root = std::env::temp_dir().join(format!("pm-suw-port-{}", crate::db::new_id()));
        let suw_dir = root.join("suwayomi-engine");
        let data_dir = suw_dir.join("data");
        std::fs::create_dir_all(&data_dir).unwrap();
        std::fs::write(
            root.join("suwayomi.json"),
            r#"{"mode":"built-in","enabled":true,"url":"http://127.0.0.1:4567"}"#,
        )
        .unwrap();
        std::fs::write(
            data_dir.join("server.conf"),
            "server.ip = \"127.0.0.1\"\nserver.port = 49608 # default: 4567\nserver.authMode = \"BASIC_AUTH\"\nserver.authUsername = \"u\"\nserver.authPassword = \"p\"\n# >>> Projekt Manga managed settings\nserver.port = 61287\n",
        )
        .unwrap();

        assert_eq!(read_suwayomi_conf_port(&suw_dir), Some(61287));

        let mgr = EngineManager::new(root.clone(), reqwest::Client::new());
        // Built-in mode uses the final overridden port from server.conf (not the earlier template line or 4567).
        let ep = mgr.active_suwayomi_endpoint().expect("endpoint from server.conf");
        assert_eq!(ep.0, "http://127.0.0.1:61287");
        assert_eq!(ep.1.as_deref(), Some("u"));
        assert_eq!(ep.2.as_deref(), Some("p"));

        // Without a Suwayomi JAR, if ProMa-Engines is present it handles manga extensions instead of hitting a dead port.
        let proma_data = root.join("anime-engine").join("data");
        std::fs::create_dir_all(&proma_data).unwrap();
        std::fs::write(proma_data.join("engine.db"), b"fake").unwrap();
        assert!(mgr.use_proma_for_manga());

        // Once the Suwayomi JAR is installed, built-in mode selects Suwayomi.
        std::fs::create_dir_all(suw_dir.join("server").join("v2.4.2373")).unwrap();
        std::fs::write(
            suw_dir.join("server").join("v2.4.2373").join("Suwayomi-Server.jar"),
            b"fake-jar",
        )
        .unwrap();
        assert!(!mgr.use_proma_for_manga());

        assert_eq!(
            extensions::resolve_apk_icon_url(
                "https://github.com/keiyoushi/extensions/raw/repo/index.pb",
                &Value::Null,
                "eu.kanade.tachiyomi.extension.en.atsumaru",
            )
            .as_deref(),
            Some("https://raw.githubusercontent.com/keiyoushi/extensions/repo/icon/eu.kanade.tachiyomi.extension.en.atsumaru.png")
        );

        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn engine_filters_work_for_anime_proma_manga_and_suwayomi_graphql() {
        use axum::{routing::{get, post}, Json, Router};

        let captured = Arc::new(std::sync::Mutex::new(Vec::<(String, Value)>::new()));
        let cap_anime = captured.clone();
        let cap_manga = captured.clone();
        let cap_suw = captured.clone();

        let app = Router::new()
            .route(
                "/sources/42/filters",
                get(|| async {
                    Json(json!([
                        { "type": "select", "name": "Season", "values": ["All", "Winter", "Spring"], "default": 0 },
                        {
                            "type": "group",
                            "name": "Genres",
                            "filters": [
                                { "type": "tristate", "name": "Action", "default": "IGNORE" },
                                { "type": "tristate", "name": "Comedy", "default": "IGNORE" }
                            ]
                        }
                    ]))
                }),
            )
            .route(
                "/sources/42/search",
                post(move |Json(body): Json<Value>| {
                    let cap = cap_anime.clone();
                    async move {
                        cap.lock().unwrap().push(("anime_search".to_string(), body));
                        Json(json!({
                            "animes": [{ "url": "/a/1", "title": "Filtered Anime", "thumbnailUrl": "https://img/a.jpg" }],
                            "hasNextPage": false
                        }))
                    }
                }),
            )
            .route(
                "/manga/sources/99/filters",
                get(|| async {
                    Json(json!([
                        { "type": "select", "name": "Status", "values": ["All", "Ongoing", "Completed"], "default": 0 },
                        { "type": "checkbox", "name": "Official only", "default": false }
                    ]))
                }),
            )
            .route(
                "/manga/sources/99/search",
                post(move |Json(body): Json<Value>| {
                    let cap = cap_manga.clone();
                    async move {
                        cap.lock().unwrap().push(("proma_manga_search".to_string(), body));
                        Json(json!({
                            "mangas": [{ "url": "/m/1", "title": "Filtered ProMa Manga", "thumbnailUrl": "https://img/m.jpg" }],
                            "hasNextPage": false
                        }))
                    }
                }),
            )
            .route(
                "/api/graphql",
                post(move |Json(body): Json<Value>| {
                    let cap = cap_suw.clone();
                    async move {
                        let q = body.get("query").and_then(|v| v.as_str()).unwrap_or("");
                        if q.contains("source(id:") {
                            Json(json!({
                                "data": {
                                    "source": {
                                        "filters": [
                                            { "__typename": "SelectFilter", "name": "Status", "values": ["All", "Completed"], "selectDefault": 0 }
                                        ]
                                    }
                                }
                            }))
                        } else {
                            cap.lock().unwrap().push(("suwayomi_graphql".to_string(), body));
                            Json(json!({
                                "data": {
                                    "fetchSourceManga": {
                                        "hasNextPage": false,
                                        "mangas": [{ "id": 77, "title": "Filtered Suwayomi Manga", "thumbnailUrl": "/api/v1/manga/77/thumbnail" }]
                                    }
                                }
                            }))
                        }
                    }
                }),
            );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server_handle = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        let base_url = format!("http://{addr}");

        let root = std::env::temp_dir().join(format!("pm-filters-e2e-{}", crate::db::new_id()));
        std::fs::create_dir_all(root.join("anime-engine").join("data")).unwrap();
        std::fs::write(root.join("anime-engine").join("data").join("engine.db"), b"fake").unwrap();

        let mgr = EngineManager::new(root.clone(), reqwest::Client::new());
        {
            let mut anime = mgr.anime.lock().await;
            anime.state = "running".to_string();
            anime.live_url = Some(base_url.clone());
            anime.live_token = Some("test-token".to_string());
        }

        // 1. Aniyomi anime filters + filtered browse
        let anime_filters = mgr.anime_source_filters("42").await.unwrap();
        assert_eq!(anime_filters.as_array().unwrap().len(), 2);
        assert_eq!(anime_filters[0]["value"], "f0");
        assert_eq!(anime_filters[1]["value"], "f1");
        assert_eq!(anime_filters[1]["type"], "tri-state");

        let anime_page = mgr
            .anime_source_page(
                "42",
                "popular",
                None,
                None,
                Some(&json!({ "f0": "2", "f1": { "include": ["0"], "exclude": ["1"] } })),
            )
            .await
            .unwrap();
        assert_eq!(anime_page["items"][0]["title"], "Filtered Anime");

        // 2. ProMa-Engines manga filters + filtered browse
        let proma_filters = mgr.suwayomi_source_filters("99").await.unwrap();
        assert_eq!(proma_filters.as_array().unwrap().len(), 2);
        assert_eq!(proma_filters[0]["label"], "Status");
        assert_eq!(proma_filters[1]["type"], "checkbox");

        let proma_page = mgr
            .suwayomi_source_browse(
                "99",
                "POPULAR",
                None,
                None,
                Some(&json!({ "f0": "1", "f1": ["0"] })),
            )
            .await
            .unwrap();
        assert_eq!(proma_page["items"][0]["title"], "Filtered ProMa Manga");

        // 3. External Suwayomi GraphQL filters + filtered browse
        mgr.save_suwayomi_settings(&SuwayomiSettings {
            mode: "external".to_string(),
            url: base_url.clone(),
            username: None,
            password: None,
            start_with_server: false,
            auto_update: false,
            cloudflare_bypass: false,
            memory_mb: 512,
        });
        let suw_filters = mgr.suwayomi_source_filters("101").await.unwrap();
        assert_eq!(suw_filters.as_array().unwrap().len(), 1);
        assert_eq!(suw_filters[0]["value"], "f0");

        let suw_page = mgr
            .suwayomi_source_browse("101", "POPULAR", None, None, Some(&json!({ "f0": "1" })))
            .await
            .unwrap();
        assert_eq!(suw_page["items"][0]["title"], "Filtered Suwayomi Manga");

        // Verify exact wire payloads sent to every engine
        let recorded = captured.lock().unwrap().clone();
        assert_eq!(recorded.len(), 3);
        assert_eq!(recorded[0].0, "anime_search");
        assert_eq!(
            recorded[0].1,
            json!({
                "query": "",
                "filters": [
                    { "position": 0, "selectState": 2 },
                    { "position": 1, "groupChange": { "position": 0, "triState": "INCLUDE" } },
                    { "position": 1, "groupChange": { "position": 1, "triState": "EXCLUDE" } }
                ]
            })
        );
        assert_eq!(recorded[1].0, "proma_manga_search");
        assert_eq!(
            recorded[1].1,
            json!({
                "query": "",
                "filters": [
                    { "position": 0, "selectState": 1 },
                    { "position": 1, "checkBoxState": true }
                ]
            })
        );
        assert_eq!(recorded[2].0, "suwayomi_graphql");
        assert_eq!(recorded[2].1["variables"]["input"]["type"], "SEARCH");
        assert_eq!(
            recorded[2].1["variables"]["input"]["filters"],
            json!([{ "position": 0, "selectState": 1 }])
        );

        server_handle.abort();
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn suwayomi_graphql_error_surfaces_cef_and_cloudflare_messages() {
        let cef = json!({
            "data": { "fetchSourceManga": null },
            "errors": [{
                "message": "Exception while fetching data (/fetchSourceManga) : CEF is disabled"
            }]
        });
        let msg = extract_suwayomi_graphql_error(&cef).expect("should extract CEF error");
        assert!(msg.contains("WebView (KCEF)"));

        let cf = json!({
            "data": null,
            "errors": [{
                "message": "Cloudflare bypass currently disabled"
            }]
        });
        let cf_msg = extract_suwayomi_graphql_error(&cf).expect("should extract Cloudflare error");
        assert!(cf_msg.contains("Cloudflare bypass"));

        let ok = json!({ "data": { "fetchSourceManga": { "mangas": [] } } });
        assert!(extract_suwayomi_graphql_error(&ok).is_none());

        let stacked = json!({
            "data": null,
            "errors": [{
                "message": "Exception while fetching data (/fetchSourceManga) : Couldn't read the site's key, try again later\njava.lang.Exception: Couldn't read the site's key, try again later\n\tat eu.kanade.tachiyomi.a.a.a.aW.a(Unknown Source)\n\tat kotlin.coroutines.jvm.internal.BaseContinuationImpl.resumeWith(ContinuationImpl.kt:34)"
            }]
        });
        assert_eq!(
            extract_suwayomi_graphql_error(&stacked).as_deref(),
            Some("Suwayomi: Couldn't read the site's key, try again later")
        );
    }

    #[tokio::test]
    async fn idle_suwayomi_keeps_cached_discover_sources_until_turned_off() {
        use axum::{routing::post, Json, Router};

        let app = Router::new().route(
            "/api/graphql",
            post(|| async {
                Json(json!({
                    "data": {
                        "sources": {
                            "nodes": [
                                { "id": "0", "name": "Local source", "lang": "localsourcelang", "iconUrl": "", "isNsfw": false, "supportsLatest": true, "baseUrl": "" },
                                { "id": "701", "name": "Atsumaru", "lang": "en", "iconUrl": "/api/v1/extension/icon/eu.kanade.tachiyomi.extension.en.atsumaru", "isNsfw": false, "supportsLatest": true, "baseUrl": "https://atsu.moe" }
                            ]
                        }
                    }
                }))
            }),
        );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });

        let root = std::env::temp_dir().join(format!("pm-idle-sources-{}", crate::db::new_id()));
        let suw_dir = root.join("suwayomi-engine");
        std::fs::create_dir_all(suw_dir.join("server").join("v2.4.2373")).unwrap();
        std::fs::write(
            suw_dir.join("server").join("v2.4.2373").join("Suwayomi-Server.jar"),
            b"fake-jar",
        )
        .unwrap();
        std::fs::create_dir_all(suw_dir.join("data")).unwrap();
        std::fs::write(
            suw_dir.join("data").join("server.conf"),
            format!("server.ip = \"127.0.0.1\"\nserver.port = {port}\n"),
        )
        .unwrap();
        std::fs::write(
            root.join("suwayomi.json"),
            r#"{"mode":"built-in","enabled":true,"url":"http://127.0.0.1:4567"}"#,
        )
        .unwrap();

        let mgr = EngineManager::new(root.clone(), reqwest::Client::new());

        // 1. Live Suwayomi lists Atsumaru and writes standby cache.
        let live = mgr.list_suwayomi_sources().await;
        assert_eq!(live.len(), 1);
        assert_eq!(live[0]["id"], "suwayomi-701");
        assert_eq!(live[0]["name"], "Atsumaru");
        assert!(suw_dir.join("cached-sources.json").is_file());

        // 2. Simulate idle sleep by stopping the mock Suwayomi server.
        handle.abort();
        let _ = handle.await;

        // Discover sources must STILL appear from standby cache (with dead loopback icon cleared
        // and pkg preserved so public repo icons can still resolve).
        let standby = mgr.list_suwayomi_sources().await;
        assert_eq!(standby.len(), 1);
        assert_eq!(standby[0]["id"], "suwayomi-701");
        assert_eq!(standby[0]["name"], "Atsumaru");
        assert!(standby[0]["icon_url"].is_null());
        assert_eq!(standby[0]["pkg"], "eu.kanade.tachiyomi.extension.en.atsumaru");

        // 3. Explicitly turning Suwayomi off clears standby sources.
        mgr.save_suwayomi_settings(&SuwayomiSettings {
            mode: "off".to_string(),
            ..SuwayomiSettings::default()
        });
        assert!(mgr.list_suwayomi_sources().await.is_empty());

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn parse_java_major_version_accepts_21_plus_and_rejects_older_jvms() {
        assert_eq!(
            parse_java_major_version("openjdk version \"21.0.5\" 2024-10-15 LTS\nOpenJDK Runtime Environment"),
            Some(21)
        );
        assert_eq!(
            parse_java_major_version("java version \"17.0.12\" 2024-07-16 LTS"),
            Some(17)
        );
        assert_eq!(
            parse_java_major_version("openjdk version \"1.8.0_412\""),
            Some(1)
        );
        assert_eq!(parse_java_major_version("no version here"), None);
    }

    #[tokio::test]
    async fn live_proma_manga_sources_preserve_pkg_for_icon_enrichment() {
        use axum::{routing::get, Json, Router};

        let app = Router::new().route(
            "/manga/sources",
            get(|| async {
                Json(json!([{
                    "id": "5555",
                    "name": "Comix",
                    "lang": "en",
                    "baseUrl": "https://comix.example",
                    "supportsLatest": true,
                    "pkg": "eu.kanade.tachiyomi.extension.en.comix",
                    "nsfw": false
                }]))
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });

        let root = std::env::temp_dir().join(format!("pm-proma-pkg-{}", crate::db::new_id()));
        std::fs::create_dir_all(root.join("anime-engine").join("data")).unwrap();
        std::fs::write(root.join("anime-engine").join("data").join("engine.db"), b"fake").unwrap();

        let mgr = EngineManager::new(root.clone(), reqwest::Client::new());
        {
            let mut anime = mgr.anime.lock().await;
            anime.state = "running".to_string();
            anime.live_url = Some(format!("http://{addr}"));
            anime.live_token = Some("test-token".to_string());
        }

        let sources = mgr.list_suwayomi_sources().await;
        assert_eq!(sources.len(), 1);
        assert_eq!(sources[0]["id"], "suwayomi-5555");
        assert_eq!(sources[0]["pkg"], "eu.kanade.tachiyomi.extension.en.comix");

        handle.abort();
        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn idle_reaper_skips_active_ops_and_dead_proma_connection_is_detected() {
        let root = std::env::temp_dir().join(format!("pm-idle-guard-{}", crate::db::new_id()));
        let bin_dir = root.join("anime-engine").join("bin");
        std::fs::create_dir_all(&bin_dir).unwrap();
        let bin_name = if cfg!(windows) {
            "proma-engines.exe"
        } else {
            "proma-engines"
        };
        std::fs::write(bin_dir.join(bin_name), b"fake-bin").unwrap();

        let mgr = EngineManager::new(root.clone(), reqwest::Client::new());
        // Native-only install must start in "stopped", not "not-installed".
        assert_eq!(mgr.anime.lock().await.state, "stopped");

        // Simulate a running engine whose last_used expired past IDLE_SLEEP_SECS.
        {
            let mut anime = mgr.anime.lock().await;
            anime.state = "running".to_string();
            anime.live_url = Some("http://127.0.0.1:1".to_string());
            anime.live_token = Some("dead-token".to_string());
            *anime.last_used.lock().unwrap() =
                Instant::now() - Duration::from_secs(IDLE_SLEEP_SECS + 60);
        }

        // While an active operation (e.g. extension install) holds a guard, idle sleep must NOT stop it.
        let guard = mgr.begin_activity(ManagedEngine::Anime).await;
        {
            let anime = mgr.anime.lock().await;
            *anime.last_used.lock().unwrap() =
                Instant::now() - Duration::from_secs(IDLE_SLEEP_SECS + 60);
        }
        mgr.stop_managed_engine(ManagedEngine::Anime, true).await;
        assert_eq!(mgr.anime.lock().await.state, "running");

        // Once the guard drops and the idle threshold has elapsed, idle sleep puts it to stopped.
        drop(guard);
        {
            let anime = mgr.anime.lock().await;
            *anime.last_used.lock().unwrap() =
                Instant::now() - Duration::from_secs(IDLE_SLEEP_SECS + 60);
        }
        mgr.stop_managed_engine(ManagedEngine::Anime, true).await;
        assert_eq!(mgr.anime.lock().await.state, "stopped");
        assert!(mgr.anime.lock().await.live_url.is_none());

        // Probing a dead loopback URL must return false so ensure_anime_engine_connection restarts instead of reusing it.
        assert!(!mgr.probe_anime_engine("http://127.0.0.1:1", "dead-token").await);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn suwayomi_source_browse_holds_activity_guard_and_resets_idle_clock() {
        use axum::{routing::get, Json, Router};
        use tokio::sync::Notify;

        let started = Arc::new(Notify::new());
        let release = Arc::new(Notify::new());
        let started_clone = Arc::clone(&started);
        let release_clone = Arc::clone(&release);

        let app = Router::new()
            .route("/health", get(|| async { Json(json!({ "ok": true })) }))
            .route(
                "/manga/sources/999/search",
                get(move || {
                    let started_c = Arc::clone(&started_clone);
                    let release_c = Arc::clone(&release_clone);
                    async move {
                        started_c.notify_one();
                        release_c.notified().await;
                        Json(json!({
                            "hasNextPage": false,
                            "mangas": [{
                                "url": "/manga/one",
                                "title": "One",
                                "thumbnailUrl": "https://img.example/1.jpg"
                            }]
                        }))
                    }
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });

        let root = std::env::temp_dir().join(format!("pm-browse-guard-{}", crate::db::new_id()));
        std::fs::create_dir_all(root.join("anime-engine").join("data")).unwrap();
        std::fs::write(root.join("anime-engine").join("data").join("engine.db"), b"fake").unwrap();

        let mgr = EngineManager::new(root.clone(), reqwest::Client::new());
        {
            let mut anime = mgr.anime.lock().await;
            anime.state = "running".to_string();
            anime.live_url = Some(format!("http://{addr}"));
            anime.live_token = Some("test-token".to_string());
            // Expire the idle clock right before searching.
            *anime.last_used.lock().unwrap() =
                Instant::now() - Duration::from_secs(IDLE_SLEEP_SECS + 60);
        }

        let mgr_browse = mgr.clone();
        let browse_task = tokio::spawn(async move {
            mgr_browse
                .suwayomi_source_browse("999", "SEARCH", Some("One"), None, None)
                .await
        });

        // Wait until the search request is actively in flight inside the engine.
        started.notified().await;
        // Idle reaper runs mid-search: MUST NOT stop the engine!
        mgr.stop_managed_engine(ManagedEngine::Anime, true).await;
        assert_eq!(mgr.anime.lock().await.state, "running");

        release.notify_one();
        let res = browse_task.await.unwrap().expect("browse should succeed");
        assert_eq!(res["items"].as_array().unwrap().len(), 1);
        // After browse finishes, last_used must be freshly updated (< 5s ago).
        assert!(mgr.anime.lock().await.idle_elapsed() < Duration::from_secs(5));

        handle.abort();
        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn dead_adopted_suwayomi_is_detected_by_status_and_reset_by_ensure_endpoint() {
        let root = std::env::temp_dir().join(format!("pm-dead-suw-{}", crate::db::new_id()));
        let suw_dir = root.join("suwayomi-engine");
        let data_dir = suw_dir.join("data");
        std::fs::create_dir_all(&data_dir).unwrap();
        std::fs::write(suw_dir.join("suwayomi-2.4.2373.jar"), b"fake").unwrap();
        std::fs::write(data_dir.join("server.conf"), "server.port = 1\n").unwrap();
        std::fs::write(
            root.join("suwayomi.json"),
            r#"{"mode":"built-in","url":"http://127.0.0.1:4567"}"#,
        )
        .unwrap();

        let mgr = EngineManager::new(root.clone(), reqwest::Client::new());
        // Simulate an adopted peer Suwayomi (`child: None`, `state: "running"`) whose port died.
        {
            let mut suw = mgr.suwayomi.lock().await;
            suw.state = "running".to_string();
            suw.live_url = Some("http://127.0.0.1:1".to_string());
        }

        // Status must probe the adopted peer and flip from stale `"running"` back to `"stopped"`.
        let status = mgr.suwayomi_engine_status().await;
        assert_eq!(status["state"], "stopped");
        assert!(mgr.suwayomi.lock().await.live_url.is_none());

        // Even if `ensure_suwayomi_endpoint` meets stale `"running"` directly, it must tear down
        // the dead state and attempt a real restart (failing on fake jar rather than silently
        // returning the dead `http://127.0.0.1:1` URL).
        {
            let mut suw = mgr.suwayomi.lock().await;
            suw.state = "running".to_string();
            suw.live_url = Some("http://127.0.0.1:1".to_string());
        }
        let err = mgr.ensure_suwayomi_endpoint().await.unwrap_err();
        assert!(!err.is_empty());
        assert_ne!(mgr.suwayomi.lock().await.state, "running");

        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn scheduled_update_chapters_fetch_wakes_stopped_suwayomi_and_holds_activity_guard() {
        use axum::{routing::post, Json, Router};
        use std::sync::atomic::{AtomicUsize, Ordering};

        let calls = Arc::new(AtomicUsize::new(0));
        let calls_srv = Arc::clone(&calls);
        let app = Router::new().route(
            "/api/graphql",
            post(move |Json(body): Json<Value>| {
                let calls = Arc::clone(&calls_srv);
                async move {
                    let q = body.get("query").and_then(|v| v.as_str()).unwrap_or("");
                    if q.contains("aboutServer") {
                        return Json(json!({ "data": { "aboutServer": { "name": "Suwayomi", "version": "2.4" } } }));
                    }
                    calls.fetch_add(1, Ordering::SeqCst);
                    Json(json!({
                        "data": {
                            "fetchChapters": {
                                "chapters": [
                                    {
                                        "id": 101,
                                        "name": "Chapter 1",
                                        "url": "/ch/1",
                                        "chapterNumber": 1.0,
                                        "uploadDate": 1_700_000_000_000_i64
                                    }
                                ]
                            }
                        }
                    }))
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let root = std::env::temp_dir().join(format!("pm-sched-wake-{}", crate::db::new_id()));
        let suw_dir = root.join("suwayomi-engine");
        let data_dir = suw_dir.join("data");
        std::fs::create_dir_all(&data_dir).unwrap();
        std::fs::write(suw_dir.join("suwayomi-2.4.2373.jar"), b"fake").unwrap();
        std::fs::write(data_dir.join("server.conf"), format!("server.port = {}\n", addr.port())).unwrap();
        std::fs::write(
            root.join("suwayomi.json"),
            r#"{"mode":"built-in","url":"http://127.0.0.1:4567"}"#,
        )
        .unwrap();

        // Start with state = "stopped" (simulating idle sleep before a scheduled update fires).
        let mgr = EngineManager::new(root.clone(), reqwest::Client::new());
        assert_eq!(mgr.suwayomi.lock().await.state, "stopped");

        let chapters = mgr
            .suwayomi_source_chapters("12345", "42")
            .await
            .expect("scheduled update fetchChapters should wake/probe built-in Suwayomi");
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert_eq!(chapters.len(), 1);
        assert_eq!(chapters[0]["release_date"], "2023-11-14T22:13:20+00:00");
        assert!(mgr.suwayomi.lock().await.idle_elapsed() < Duration::from_secs(5));

        // Stale loopback Suwayomi thumbnail port rewrites to the active built-in endpoint,
        // while arbitrary loopback paths remain blocked.
        let stale_url = url::Url::parse("http://127.0.0.1:9999/api/v1/manga/42/thumbnail").unwrap();
        let req = mgr
            .suwayomi_image_request(&stale_url)
            .expect("stale built-in Suwayomi thumbnail URL should rewrite to active port")
            .build()
            .unwrap();
        assert_eq!(
            req.url().as_str(),
            format!("http://127.0.0.1:{}/api/v1/manga/42/thumbnail", addr.port())
        );
        let non_suwayomi = url::Url::parse("http://127.0.0.1:9999/admin/secret").unwrap();
        assert!(mgr.suwayomi_image_request(&non_suwayomi).is_none());

        handle.abort();
        let _ = std::fs::remove_dir_all(&root);
    }
}

#[cfg(test)]
impl EngineManager {
    pub(crate) async fn set_mock_anime_connection_for_tests(&self, base_url: &str, token: &str) {
        let mut anime = self.anime.lock().await;
        anime.state = "running".to_string();
        anime.live_url = Some(base_url.to_string());
        anime.live_token = Some(token.to_string());
    }
}
