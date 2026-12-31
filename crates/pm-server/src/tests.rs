use crate::{backup, db, downloads, migrations, ssrf};
use serde_json::json;
use std::path::Path;

fn temp_dir(label: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!("pm-server-test-{label}-{}", db::new_id()));
    std::fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

#[test]
fn sqlite_library_chapter_category_history_crud() {
    let dir = temp_dir("crud");
    let db_path = dir.join("test.db");
    let conn = db::open_db(&db_path).expect("open db");
    migrations::ensure_schema(&conn).expect("initialize production schema");

    // 1. Add manga
    let (added, created) = db::add_or_upsert_manga(
        &conn,
        &json!({
            "slug": "solo-leveling",
            "source": "mangadex",
            "title": "Solo Leveling",
            "description": "Arise.",
            "author": "Chugong",
            "genres": ["Action", "Fantasy"],
            "thumbnail_url": "https://example.com/cover.jpg",
            "kind": "manga"
        }),
    )
    .expect("add manga");
    assert!(created);
    let manga_id = added["id"].as_str().expect("id").to_string();
    assert_eq!(added["title"].as_str(), Some("Solo Leveling"));

    // 2. List library
    let (items, total) = db::list_library_mangas(&conn, None, None, 50, 0).expect("list");
    assert_eq!(total, 1);
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["slug"].as_str(), Some("solo-leveling"));

    // 3. Library bookmark + shelf
    let lib = db::upsert_library_state(
        &conn,
        &manga_id,
        &json!({ "is_bookmarked": true, "shelf_status": "READING" }),
    )
    .expect("upsert library");
    assert_eq!(lib["is_bookmarked"].as_bool(), Some(true));
    assert_eq!(lib["shelf_status"].as_str(), Some("READING"));

    // 4. Chapter page update + 90% auto-watched episode position rule
    let meta = json!({ "source": "mangadex", "manga_id": manga_id, "chapter_number": 1.0 });
    db::update_chapter_state(
        &conn,
        "solo-leveling",
        "ch-1",
        &meta,
        None,
        Some(5),
        None,
        None,
    )
    .expect("chapter page update");
    db::update_chapter_state(
        &conn,
        "solo-leveling",
        "ep-1",
        &meta,
        None,
        None,
        Some(1300),
        Some(1400),
    )
    .expect("episode 90%+ auto watched");

    let chapters = db::get_chapters_for_manga(&conn, Some(&manga_id), "solo-leveling", Some("mangadex"))
        .expect("list chapters");
    assert_eq!(chapters.len(), 2);
    let ch1 = chapters
        .iter()
        .find(|c| c["source_chapter_key"].as_str() == Some("ch-1"))
        .expect("ch-1");
    assert_eq!(ch1["last_page_read"].as_i64(), Some(5));
    assert_eq!(ch1["is_read"].as_bool(), Some(false));
    let ep1 = chapters
        .iter()
        .find(|c| c["source_chapter_key"].as_str() == Some("ep-1"))
        .expect("ep-1");
    assert_eq!(ep1["is_read"].as_bool(), Some(true));

    // 5. Category add + membership
    let cat = db::add_category(&conn, "Favorites", "manga").expect("add cat");
    let cat_id = cat["id"].as_str().expect("cat id").to_string();
    db::set_category_membership(&conn, &cat_id, &manga_id, true).expect("assign cat");
    let cats = db::list_category_state(&conn, Some("manga")).expect("cat state");
    assert_eq!(cats.len(), 1);
    assert_eq!(cats[0]["manga_ids"].as_array().map(|a| a.len()), Some(1));

    // 6. History add + list
    db::add_history(
        &conn,
        &json!({
            "source": "mangadex",
            "manga_id": manga_id,
            "manga_slug": "solo-leveling",
            "source_chapter_key": "ch-1",
            "title": "Solo Leveling",
            "pages_read": 5
        }),
    )
    .expect("history");
    let hist = db::list_history(&conn, 10, 0).expect("list history");
    assert_eq!(hist.len(), 1);

    // 7. Backup export & snapshot + path traversal guard
    let snap = backup::create_backup_now(&db_path, &dir).expect("create backup");
    let snap_name = snap["name"].as_str().expect("backup name");
    let parsed = backup::read_backup_file(&dir, snap_name).expect("read backup");
    assert_eq!(parsed["version"], 2);
    assert_eq!(parsed["manga"].as_array().map(|a| a.len()), Some(1));
    assert_eq!(parsed["manga"][0]["chapters"][0]["is_read"], true);
    assert!(backup::read_backup_file(&dir, "../evil.json").is_err());

    // 8. Delete manga
    db::delete_manga(&conn, &manga_id).expect("delete manga");
    let (_, after_total) = db::list_library_mangas(&conn, None, None, 50, 0).expect("list after");
    assert_eq!(after_total, 0);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn cbz_builder_creates_valid_zip_archive() {
    let dir = temp_dir("cbz");
    std::fs::write(dir.join("001.jpg"), b"fake-jpeg-1").unwrap();
    std::fs::write(dir.join("002.png"), b"fake-png-2").unwrap();
    let files = downloads::list_chapter_downloaded_files(&dir);
    assert_eq!(files.len(), 2);

    let bytes = downloads::build_cbz_bytes(&dir).expect("build cbz");
    let cursor = std::io::Cursor::new(bytes);
    let mut archive = zip::ZipArchive::new(cursor).expect("open zip");
    assert_eq!(archive.len(), 2);
    assert_eq!(archive.by_index(0).unwrap().name().unwrap(), "001.jpg");
    assert_eq!(archive.by_index(1).unwrap().name().unwrap(), "002.png");

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn ssrf_blocks_private_loopback_and_non_http() {
    assert!(ssrf::validate_public_http_url("http://127.0.0.1:8080/secret")
        .await
        .is_err());
    assert!(ssrf::validate_public_http_url("http://10.0.0.1/internal")
        .await
        .is_err());
    assert!(ssrf::validate_public_http_url("http://169.254.169.254/latest/meta-data")
        .await
        .is_err());
    assert!(ssrf::validate_public_http_url("file:///etc/passwd")
        .await
        .is_err());
    assert!(ssrf::validate_public_http_url("http://[::1]/")
        .await
        .is_err());
}

#[test]
fn backup_config_accepts_camel_and_snake_case() {
    let dir = temp_dir("backup-cfg");
    std::fs::write(
        dir.join("backup-config.json"),
        r#"{"enabled":true,"intervalHours":12,"keep":14}"#,
    )
    .unwrap();
    let cfg = backup::load_backup_config(Path::new(&dir));
    assert_eq!(cfg.interval_hours, 12);
    assert_eq!(cfg.keep_count, 14);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn fresh_migrations_auth_crypto_notifications_translate_and_restore() {
    use crate::{auth, crypto, migrations, notifications, restore, translate};

    let dir = temp_dir("parity");
    let db_path = dir.join("fresh.db");
    let conn = db::open_db(&db_path).expect("open fresh db");
    migrations::ensure_schema(&conn).expect("ensure fresh schema");

    // Crypto AES-256-GCM + PBKDF2
    let enc = crypto::encrypt_secret(&dir, "super-secret-token").expect("encrypt");
    assert_ne!(enc, "super-secret-token");
    assert_eq!(crypto::decrypt_secret(&dir, &enc).expect("decrypt"), "super-secret-token");
    let pw_hash = crypto::hash_password("hunter2222");
    assert!(crypto::verify_password("hunter2222", &pw_hash));
    assert!(!crypto::verify_password("wrongpass", &pw_hash));

    // Auth register + login + password change + logout
    let (user, tok1) = auth::register(
        &db_path,
        &json!({ "email": "reader@example.com", "password": "password123", "display_name": "Reader" }),
        Some("TestUA"),
    )
    .expect("register");
    let uid = user["id"].as_str().expect("uid");
    let (logged, _tok2) = auth::login(
        &db_path,
        &json!({ "email": "reader@example.com", "password": "password123" }),
        Some("TestUA"),
    )
    .expect("login");
    assert_eq!(logged["id"].as_str(), Some(uid));
    let (revoked, _rotated_tok) =
        auth::change_password(&db_path, uid, &tok1, "password123", "newpassword456", None)
            .expect("change pw");
    assert_eq!(revoked, 1);

    // Notification channels (encrypted at rest, masked on read)
    let ch = notifications::create_channel(
        &db_path,
        &dir,
        None,
        &json!({ "kind": "discord", "name": "My Server", "target": { "url": "https://discord.com/api/webhooks/1/abc" } }),
    )
    .expect("create channel");
    let ch_id = ch["id"].as_str().expect("ch id");
    let list = notifications::list_channels(&db_path, &dir, None).expect("list channels");
    assert_eq!(list.len(), 1);
    assert!(!list[0]["target"].as_str().unwrap_or("").contains("webhooks/1/abc"));
    notifications::delete_channel(&db_path, None, ch_id).expect("del channel");

    // Translation settings & saved page translations
    let saved_cfg = translate::save_settings(
        &db_path,
        &dir,
        None,
        &json!({ "provider": "deepl", "api_key": "test-key:fx" }),
    )
    .expect("save translate settings");
    assert_eq!(saved_cfg["has_key"].as_bool(), Some(true));
    assert_eq!(saved_cfg["key_readable"].as_bool(), Some(true));
    translate::save_page(
        &db_path,
        None,
        &json!({ "scope": "ch:md:s:1", "page": "0", "target": "en", "model": "deepl", "regions": [], "source_texts": ["こんにちは"] }),
    )
    .expect("save page translation");
    assert_eq!(translate::count_saved(&db_path, None), 1);
    assert_eq!(translate::clear_saved(&db_path, None, Some("ch:md:s:1"), None).expect("clear"), 1);

    // Restore preview on fresh DB
    let preview = restore::preview_restore(
        &db_path,
        &json!({
            "mangas": [{ "source": "mangadex", "slug": "one-piece", "title": "One Piece" }],
            "categories": [{ "name": "Action", "kind": "manga" }],
            "history": []
        }),
    )
    .expect("preview restore");
    assert_eq!(preview["willAdd"].as_u64(), Some(1));

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn hls_playlist_rewriting_and_subtitle_conversion() {
    use crate::media_proxy::{is_hls_playlist, rewrite_hls_playlist, safe_media_content_type, to_webvtt};

    let m3u8 = "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-KEY:METHOD=AES-128,URI=\"enc.key\"\n#EXTINF:6.0,\nseg001.ts\nhttps://cdn.example.com/seg002.ts\n";
    assert!(is_hls_playlist(m3u8.as_bytes()));
    let base = url::Url::parse("https://cdn.example.com/stream/master.m3u8").unwrap();
    let mut issued = Vec::new();
    let rewritten = rewrite_hls_playlist(m3u8, &base, |abs| {
        issued.push(abs);
        format!("tok{}", issued.len())
    });
    assert_eq!(issued.len(), 3);
    assert_eq!(issued[0], "https://cdn.example.com/stream/enc.key");
    assert_eq!(issued[1], "https://cdn.example.com/stream/seg001.ts");
    assert_eq!(issued[2], "https://cdn.example.com/seg002.ts");
    assert!(rewritten.contains("URI=\"/api/source/media-proxy?t=tok1\""));
    assert!(rewritten.contains("/api/source/media-proxy?t=tok2"));
    assert!(rewritten.contains("/api/source/media-proxy?t=tok3"));

    // SRT -> WebVTT
    let srt = "1\r\n00:00:01,500 --> 00:00:04,250\r\nHello world!\r\n";
    let vtt = to_webvtt(srt);
    assert!(vtt.starts_with("WEBVTT"));
    assert!(vtt.contains("00:00:01.500 --> 00:00:04.250"));

    // ASS -> WebVTT
    let ass = "[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:02.50,0:00:05.00,Default,,0,0,0,,{\\i1}Sub line{\\i0}\\NSecond line\n";
    let ass_vtt = to_webvtt(ass);
    assert!(ass_vtt.starts_with("WEBVTT"));
    assert!(ass_vtt.contains("00:00:02.500 --> 00:00:05.000"));
    assert!(ass_vtt.contains("Sub line\nSecond line"));

    // XSS protection on Content-Type
    assert_eq!(safe_media_content_type(Some("text/html; charset=utf-8")), "application/octet-stream");
    assert_eq!(safe_media_content_type(Some("video/mp4")), "video/mp4");
}

#[test]
fn tracker_keys_env_oauth_and_release_estimates() {
    use crate::{parity, trackers};

    let dir = temp_dir("trackers-env");
    std::fs::write(
        dir.join("tracker-keys.env"),
        "# comment\nANILIST_CLIENT_ID=\"12345\"\nANILIST_CLIENT_SECRET='secret-abc'\nMAL_CLIENT_ID=mal999\nIGNORED_VAR=evil\n",
    )
    .unwrap();
    let keys = trackers::load_tracker_keys(&dir, 42100);
    assert_eq!(keys.get("ANILIST_CLIENT_ID").map(String::as_str), Some("12345"));
    assert_eq!(
        keys.get("ANILIST_REDIRECT_URI").map(String::as_str),
        Some("http://127.0.0.1:42100/api/trackers/anilist/callback")
    );
    assert!(!keys.contains_key("IGNORED_VAR"));

    let avail = trackers::available_trackers(&dir, 42100);
    let arr = avail.as_array().expect("trackers array");
    assert_eq!(arr.len(), 8);
    let al = arr.iter().find(|v| v["tracker"] == "ANILIST").unwrap();
    assert_eq!(al["label"].as_str(), Some("AniList"));
    assert_eq!(al["auth_kind"].as_str(), Some("oauth"));
    assert_eq!(al["available"].as_bool(), Some(true));

    let auth_url = trackers::build_authorize_url(&dir, 42100, "u1", "ANILIST").expect("auth url");
    assert!(auth_url.contains("client_id=12345"));
    assert!(auth_url.contains("redirect_uri=http%3A%2F%2F127.0.0.1%3A42100%2Fapi%2Ftrackers%2Fanilist%2Fcallback"));

    // Release cadence estimator (7-day weekly manga)
    let day = 86_400_000i64;
    let base = 1_700_000_000_000i64;
    let chapters = vec![(1.0, base), (2.0, base + 7 * day), (3.0, base + 14 * day)];
    let (interval, next_ms, _last) =
        parity::estimate_release_from_dates(&chapters, base + 15 * day).expect("weekly estimate");
    assert_eq!(interval, 7.0);
    assert_eq!(next_ms, base + 21 * day);

    // Source health tracker
    let health = parity::SourceHealthTracker::new();
    health.record_outcome("flamecomics", "browse", None);
    let snap = health.snapshot();
    assert_eq!(snap.len(), 1);
    assert_eq!(snap[0]["sourceId"].as_str(), Some("flamecomics"));
    assert!(snap[0]["browse"]["lastSuccessAt"].is_string());

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn proma_engines_rust_host_lifecycle() {
    let dir = temp_dir("proma-engines");
    let http = reqwest::Client::new();
    let mgr = crate::engines::EngineManager::new(dir.clone(), http);

    let status = mgr.anime_engine_status().await;
    assert_eq!(status["repository"].as_str(), Some("Zero0blanK/ProMa-Engines"));
    let licenses = status["licenses"].as_array().expect("ProMa-Engines licenses array");
    assert!(licenses.iter().any(|l| l["name"].as_str() == Some("ProMa-Engines")));
    assert!(licenses.iter().any(|l| l["name"].as_str() == Some("Suwayomi-Server")));
    assert!(licenses.iter().any(|l| l["name"].as_str() == Some("Aniyomi")));

    // Verify new ProMa-Engines asset matching prefers `proma-engines-*` and falls back to legacy names.
    let new_assets = vec![
        serde_json::json!({ "name": "proma-engines-0.4.1.jar", "browser_download_url": "https://example.invalid/new.jar" }),
        serde_json::json!({ "name": "proma-engines-libs.jar", "browser_download_url": "https://example.invalid/new-libs.jar" }),
        serde_json::json!({ "name": "proma-engines-0.4.1-all.jar", "browser_download_url": "https://example.invalid/all.jar" }),
    ];
    assert_eq!(
        crate::engines::find_proma_engine_jar_asset(&new_assets)
            .and_then(|v| v["name"].as_str()),
        Some("proma-engines-0.4.1.jar")
    );
    assert_eq!(
        crate::engines::find_proma_libs_jar_asset(&new_assets)
            .and_then(|v| v["name"].as_str()),
        Some("proma-engines-libs.jar")
    );
    let legacy_assets = vec![
        serde_json::json!({ "name": "projektmanga-anime-engine-0.4.0.jar", "browser_download_url": "https://example.invalid/old.jar" }),
        serde_json::json!({ "name": "projektmanga-anime-engine-libs.jar", "browser_download_url": "https://example.invalid/old-libs.jar" }),
    ];
    assert_eq!(
        crate::engines::find_proma_engine_jar_asset(&legacy_assets)
            .and_then(|v| v["name"].as_str()),
        Some("projektmanga-anime-engine-0.4.0.jar")
    );
    assert_eq!(
        crate::engines::find_proma_libs_jar_asset(&legacy_assets)
            .and_then(|v| v["name"].as_str()),
        Some("projektmanga-anime-engine-libs.jar")
    );

    // If the sibling ProMa-Engines Rust binary is built locally and explicitly opted in,
    // exercise full spawn + health + stop. Gated so default `cargo test` stays self-contained
    // inside the workspace and never executes binaries outside the repo tree.
    if status["runtime"].as_str() == Some("rust-proma-engines")
        && std::env::var("PROJEKT_MANGA_RUN_EXTERNAL_ENGINE_TESTS").as_deref() == Ok("1")
    {
        let started = mgr.start_anime_engine().await.expect("start ProMa-Engines Rust host");
        assert_eq!(started["state"].as_str(), Some("running"));
        assert_eq!(started["runtime"].as_str(), Some("rust-proma-engines"));

        // Verify both anime and manga source listings answer cleanly over Bearer auth with 0 MB Java!
        let _anime_sources = mgr.list_anime_sources().await;
        let _manga_sources = mgr.list_suwayomi_sources().await;

        let stopped = mgr.stop_anime_engine().await;
        assert_eq!(stopped["state"].as_str(), Some("stopped"));
    }

    mgr.shutdown_all().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn proma_solver_settings_preserve_urls_and_validate_edge_cases() {
    let dir = temp_dir("proma-solver");
    let http = reqwest::Client::new();
    let mgr = crate::engines::EngineManager::new(dir.clone(), http);

    // Strip trailing /v1 and reject invalid schemes/credentials
    assert_eq!(
        crate::solver::normalize_solver_url("http://127.0.0.1:8191/v1/").unwrap(),
        "http://127.0.0.1:8191"
    );
    assert!(crate::solver::normalize_solver_url("file:///etc/hosts").is_err());
    assert!(crate::solver::normalize_solver_url("http://user:pw@127.0.0.1:8191").is_err());

    // Configure Byparr -> persists URL & extends request timeout
    let cfg = mgr
        .solver
        .update_settings(&serde_json::json!({
            "provider": "byparr",
            "byparr_url": "http://127.0.0.1:8192/v1",
            "timeout_secs": 150,
            "as_response_fallback": true,
        }))
        .await
        .expect("save byparr config");
    assert_eq!(cfg.provider, "byparr");
    assert_eq!(cfg.byparr_url, "http://127.0.0.1:8192");
    assert_eq!(cfg.timeout_secs, 150);
    assert_eq!(mgr.solver.request_timeout(60), std::time::Duration::from_secs(175));

    // Switch to external FlareSolverr with its own URL -> Byparr URL stays preserved!
    let cfg2 = mgr
        .solver
        .update_settings(&serde_json::json!({
            "provider": "flaresolverr",
            "flare_solverr_mode": "external",
            "flare_solverr_url": "http://127.0.0.1:8193/",
        }))
        .await
        .expect("save external flaresolverr config");
    assert_eq!(cfg2.provider, "flaresolverr");
    assert_eq!(cfg2.flare_solverr_url, "http://127.0.0.1:8193");
    assert_eq!(cfg2.byparr_url, "http://127.0.0.1:8192");

    // Status payload includes cloudflareBypass block with both providers
    let status = mgr.anime_engine_status().await;
    assert_eq!(status["cloudflareBypass"]["provider"].as_str(), Some("flaresolverr"));
    assert_eq!(
        status["cloudflareBypass"]["byparrUrl"].as_str(),
        Some("http://127.0.0.1:8192")
    );
    assert_eq!(
        status["cloudflareBypass"]["flareSolverrUrl"].as_str(),
        Some("http://127.0.0.1:8193")
    );

    // Turning off restores base timeout
    mgr.solver
        .update_settings(&serde_json::json!({ "provider": "off" }))
        .await
        .expect("disable solver");
    assert_eq!(mgr.solver.request_timeout(60), std::time::Duration::from_secs(60));

    mgr.shutdown_all().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn index_pb_url_normalization_and_engine_db_standby_sources() {
    // 1. Keiyoushi `index.pb`, GitHub `blob`/`raw`, and tachiyomi:// deep link normalization.
    let keiyoushi_candidates = crate::extensions::repo_index_candidates(
        "https://github.com/keiyoushi/extensions/raw/repo/index.pb",
    );
    assert_eq!(
        keiyoushi_candidates,
        vec![
            "https://raw.githubusercontent.com/keiyoushi/extensions/repo/index.min.json",
            "https://raw.githubusercontent.com/keiyoushi/extensions/repo/index.json",
        ]
    );
    assert_eq!(
        crate::extensions::normalize_repo_url(
            "tachiyomi://add-repo?url=https://github.com/yuzono/anime-repo/blob/repo/index.min.json"
        ),
        "https://raw.githubusercontent.com/yuzono/anime-repo/repo/index.min.json"
    );

    // 1b. Keiyoushi v2 object index (`extensionList.extensions`) parses to Mihon APK entries with explicit URLs.
    let v2_sample = serde_json::json!({
        "name": "Keiyoushi",
        "badgeLabel": "KEI",
        "contact": { "website": "https://keiyoushi.github.io" },
        "extensionList": {
            "extensions": [
                {
                    "name": "AchyManga",
                    "packageName": "eu.kanade.tachiyomi.extension.all.achymanga",
                    "versionName": "1.6.1",
                    "contentWarning": "CONTENT_WARNING_SAFE",
                    "resources": {
                        "apkUrl": "https://github.com/keiyoushi/extensions/releases/download/tag/tachiyomi-all.achymanga-v1.6.1.apk",
                        "iconUrl": "https://cdn.jsdelivr.net/gh/keiyoushi/extensions-source@main/icon.png"
                    },
                    "sources": [
                        { "id": "1", "name": "AchyManga", "language": "es" },
                        { "id": "2", "name": "AchyManga", "language": "en" }
                    ]
                }
            ]
        }
    });
    let parsed_v2 = crate::extensions::parse_v2_apk_repository(
        &v2_sample,
        "https://raw.githubusercontent.com/keiyoushi/extensions/repo/index.json",
    )
    .expect("parse Keiyoushi v2 index.json");
    assert_eq!(parsed_v2.format, "mihon");
    assert_eq!(parsed_v2.name.as_deref(), Some("Keiyoushi"));
    assert_eq!(parsed_v2.badge_label.as_deref(), Some("KEI"));
    assert_eq!(parsed_v2.apks.len(), 1);
    assert_eq!(parsed_v2.apks[0]["pkg"].as_str(), Some("eu.kanade.tachiyomi.extension.all.achymanga"));
    assert_eq!(parsed_v2.apks[0]["lang"].as_str(), Some("all"));
    assert_eq!(
        parsed_v2.apks[0]["apk_url"].as_str(),
        Some("https://github.com/keiyoushi/extensions/releases/download/tag/tachiyomi-all.achymanga-v1.6.1.apk")
    );
    assert_eq!(
        crate::extensions::resolve_apk_icon_url(
            "https://raw.githubusercontent.com/keiyoushi/extensions/repo/index.json",
            &parsed_v2.apks[0],
            "eu.kanade.tachiyomi.extension.all.achymanga"
        )
        .as_deref(),
        Some("https://cdn.jsdelivr.net/gh/keiyoushi/extensions-source@main/icon.png")
    );

    // 2. Seed a ProMa-Engines SQLite `data/engine.db` with 1 anime & 1 manga extension while
    //    ProMa-Engines is STOPPED (standby). Discover must still return both with proper `provider`!
    let dir = temp_dir("standby-sources");
    let eng_data = dir.join("anime-engine").join("data");
    std::fs::create_dir_all(&eng_data).unwrap();
    {
        let conn = rusqlite::Connection::open(eng_data.join("engine.db")).unwrap();
        conn.execute_batch(
            "CREATE TABLE extensions (
                kind TEXT NOT NULL, pkg TEXT NOT NULL, name TEXT NOT NULL, version TEXT NOT NULL,
                lib TEXT, class_name TEXT NOT NULL, nsfw INTEGER NOT NULL DEFAULT 0,
                has_icon INTEGER NOT NULL DEFAULT 0, installed_at INTEGER NOT NULL,
                PRIMARY KEY (kind, pkg)
             );
             CREATE TABLE sources (
                kind TEXT NOT NULL, source_id TEXT NOT NULL, pkg TEXT NOT NULL,
                class_name TEXT NOT NULL, name TEXT NOT NULL, lang TEXT NOT NULL,
                base_url TEXT NOT NULL DEFAULT '', supports_latest INTEGER NOT NULL DEFAULT 1,
                is_configurable INTEGER NOT NULL DEFAULT 0, supports_related INTEGER NOT NULL DEFAULT 0,
                supports_url_resolve INTEGER NOT NULL DEFAULT 0, has_icon INTEGER NOT NULL DEFAULT 0,
                headers_json TEXT NOT NULL DEFAULT '{}',
                PRIMARY KEY (kind, source_id)
             );
             INSERT INTO extensions VALUES ('anime', 'eu.kanade.tachiyomi.animeextension.en.hianime', 'HiAnime', '14.5', '16', 'eu.HiAnime', 0, 1, 1);
             INSERT INTO sources VALUES ('anime', '9001', 'eu.kanade.tachiyomi.animeextension.en.hianime', 'eu.HiAnime', 'HiAnime', 'en', 'https://hianime.to', 1, 0, 0, 0, 1, '{}');
             INSERT INTO extensions VALUES ('manga', 'eu.kanade.tachiyomi.extension.en.mangadex', 'MangaDex', '1.4.200', '1.4', 'eu.MangaDex', 0, 1, 1);
             INSERT INTO sources VALUES ('manga', '2499283573021220255', 'eu.kanade.tachiyomi.extension.en.mangadex', 'eu.MangaDex', 'MangaDex', 'en', 'https://mangadex.org', 1, 0, 0, 0, 1, '{}');",
        )
        .unwrap();
    }

    let mgr = crate::engines::EngineManager::new(dir.clone(), reqwest::Client::new());
    let anime_sources = mgr.list_anime_sources().await;
    assert_eq!(anime_sources.len(), 1);
    assert_eq!(anime_sources[0]["id"].as_str(), Some("aniyomi-9001"));
    assert_eq!(anime_sources[0]["provider"].as_str(), Some("anime-engine"));
    assert_eq!(anime_sources[0]["kind"].as_str(), Some("anime"));
    assert_eq!(anime_sources[0]["name"].as_str(), Some("HiAnime"));

    let manga_sources = mgr.list_suwayomi_sources().await;
    assert_eq!(manga_sources.len(), 1);
    assert_eq!(manga_sources[0]["id"].as_str(), Some("suwayomi-2499283573021220255"));
    assert_eq!(manga_sources[0]["provider"].as_str(), Some("suwayomi"));
    assert_eq!(manga_sources[0]["kind"].as_str(), Some("manga"));
    assert_eq!(manga_sources[0]["name"].as_str(), Some("MangaDex"));

    // 3. Verify `aniyomi-*` rows always infer `kind = "anime"` on insert AND repair legacy rows on migrate.
    let db_path = dir.join("kind-check.db");
    {
        let conn = db::open_db(&db_path).expect("open db");
        crate::migrations::ensure_schema(&conn).expect("schema");
        let (created, _) = db::add_or_upsert_manga(
            &conn,
            &json!({
                "source": "aniyomi-9001",
                "slug": "frieren",
                "title": "Frieren",
                "in_library": false
            }),
        )
        .expect("insert anime without explicit kind");
        assert_eq!(created["kind"].as_str(), Some("anime"));

        // Simulate a legacy row stuck as `kind = 'manga'` and confirm ensure_schema repairs it.
        conn.execute(
            "UPDATE mangas SET kind = 'manga' WHERE source = 'aniyomi-9001'",
            [],
        )
        .unwrap();
        crate::migrations::ensure_schema(&conn).expect("repair schema");
        let fixed_kind: String = conn
            .query_row(
                "SELECT kind FROM mangas WHERE source = 'aniyomi-9001'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(fixed_kind, "anime");
    }

    mgr.shutdown_all().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
#[ignore = "live network check against GitHub Keiyoushi & Yuzono repos"]
async fn live_keiyoushi_and_yuzono_end_to_end() {
    let dir = temp_dir("live-ext-e2e");
    let db_path = dir.join("projektmanga.db");
    {
        let conn = db::open_db(&db_path).expect("open db");
        crate::migrations::ensure_schema(&conn).expect("ensure schema");
    }
    let http = reqwest::Client::builder()
        .user_agent("ProjektManga/2.0")
        .build()
        .unwrap();
    let mgr = crate::engines::EngineManager::new(dir.clone(), http.clone());

    // 1. Add Keiyoushi via the exact `index.pb` URL the user pasted
    let kei = crate::extensions::add_repository(
        &http,
        &db_path,
        "https://github.com/keiyoushi/extensions/raw/repo/index.pb",
        None,
    )
    .await
    .map_err(|e| match e {
        crate::extensions::AddRepoError::Duplicate(m)
        | crate::extensions::AddRepoError::Invalid(m)
        | crate::extensions::AddRepoError::Upstream(m) => m,
    })
    .expect("add Keiyoushi index.pb");
    assert_eq!(kei["format"].as_str(), Some("mihon"));
    assert_eq!(kei["name"].as_str(), Some("Keiyoushi"));
    assert_eq!(
        kei["url"].as_str(),
        Some("https://raw.githubusercontent.com/keiyoushi/extensions/repo/index.json")
    );

    // 2. Add Yuzono anime repo
    let yuz = crate::extensions::add_repository(
        &http,
        &db_path,
        "https://raw.githubusercontent.com/yuzono/anime-repo/repo/index.min.json",
        None,
    )
    .await
    .map_err(|e| match e {
        crate::extensions::AddRepoError::Duplicate(m)
        | crate::extensions::AddRepoError::Invalid(m)
        | crate::extensions::AddRepoError::Upstream(m) => m,
    })
    .expect("add Yuzono anime repo");
    assert_eq!(yuz["format"].as_str(), Some("aniyomi"));

    // 3. List both catalogs through EngineManager (the exact functions called by /api/suwayomi/extensions & /api/extensions/anime)
    let manga_exts = mgr.list_suwayomi_extensions(&db_path).await;
    assert!(manga_exts.len() > 500, "expected Keiyoushi manga catalog > 500, got {}", manga_exts.len());
    assert!(manga_exts[0]["icon_url"].as_str().is_some_and(|u| u.starts_with("https://")));

    let anime_payload = mgr.list_anime_extensions(&db_path).await;
    let anime_avail = anime_payload["available"].as_array().expect("available array");
    assert!(anime_avail.len() > 100, "expected Yuzono anime catalog > 100, got {}", anime_avail.len());

    println!(
        "LIVE E2E OK: Keiyoushi={} manga extensions, Yuzono={} anime extensions",
        manga_exts.len(),
        anime_avail.len()
    );

    mgr.shutdown_all().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn audit_parity_user_scoping_crypto_configs_and_backups() {
    use crate::{auth, backup, crypto, engines, migrations, parity, torrents, trackers};

    let dir = temp_dir("audit-parity");
    let db_path = dir.join("shared.db");
    {
        let conn = db::open_db(&db_path).expect("open db");
        migrations::ensure_schema(&conn).expect("schema");
    }

    // 1. Node-compatible `iv:tag:ct` encryption + round-trip
    let enc = crypto::encrypt_secret(&dir, "my-secret-value").expect("encrypt");
    assert_eq!(enc.split(':').count(), 3, "expected Node iv:tag:ct format, got {enc}");
    assert_eq!(
        crypto::decrypt_secret(&dir, &enc).expect("decrypt"),
        "my-secret-value"
    );

    // 2. Anonymous library data is claimed by the first real account on registration
    {
        let conn = db::open_db(&db_path).expect("open");
        let (m, _) = db::add_or_upsert_manga(
            &conn,
            &json!({
                "source": "mangadex",
                "slug": "anon-claimed-manga",
                "title": "Claimed Title",
                "in_library": true
            }),
        )
        .expect("insert anon manga");
        let mid = m["id"].as_str().unwrap();
        let cat = db::add_category(&conn, "Favorites", "manga").expect("anon cat");
        db::set_category_membership(&conn, cat["id"].as_str().unwrap(), mid, true).expect("cat member");
        db::upsert_library_state(&conn, mid, &json!({ "status": "READING", "score": 9 })).expect("lib state");
    }

    // Unsigned-in tracker owner must fail (never create synthetic local-desktop-user)
    assert!(trackers::resolve_tracker_owner(&db_path, None).is_err());

    let (user1, _tok1) = auth::register(
        &db_path,
        &json!({ "email": "first@example.com", "password": "password123", "display_name": "First" }),
        None,
    )
    .expect("register first");
    let uid1 = user1["id"].as_str().unwrap();

    // First user sees the claimed manga, category, and library state; a second user starts empty
    let (user2, _tok2) = auth::register(
        &db_path,
        &json!({ "email": "second@example.com", "password": "password123", "display_name": "Second" }),
        None,
    )
    .expect("register second");
    let uid2 = user2["id"].as_str().unwrap();

    {
        let conn = db::open_db(&db_path).expect("open");
        let (list1, total1) =
            db::list_library_mangas_for_user(&conn, Some(uid1), None, None, 50, 0).expect("list u1");
        assert_eq!(total1, 1);
        assert_eq!(list1[0]["slug"].as_str(), Some("anon-claimed-manga"));
        let cats1 = db::list_categories_for_user(&conn, Some(uid1), None).expect("cats u1");
        assert_eq!(cats1.len(), 1);
        let states1 = db::get_library_states_for_user(&conn, Some(uid1)).expect("states u1");
        assert_eq!(states1.len(), 1);

        let (list2, total2) =
            db::list_library_mangas_for_user(&conn, Some(uid2), None, None, 50, 0).expect("list u2");
        assert_eq!(total2, 0);
        assert!(list2.is_empty());

        // User 2 adds their own manga without leaking into User 1
        db::add_or_upsert_manga_for_user(
            &conn,
            &json!({
                "source": "mangadex",
                "slug": "u2-only",
                "title": "User 2 Manga",
                "in_library": true
            }),
            Some(uid2),
        )
        .expect("u2 add");
        let (_, total1_after) =
            db::list_library_mangas_for_user(&conn, Some(uid1), None, None, 50, 0).expect("list u1 after");
        let (_, total2_after) =
            db::list_library_mangas_for_user(&conn, Some(uid2), None, None, 50, 0).expect("list u2 after");
        assert_eq!(total1_after, 1);
        assert_eq!(total2_after, 1);
    }

    // 3. Sync pull returns real library + category data for uid1
    let pulled = auth::sync_pull(&db_path, uid1, None).expect("sync pull");
    assert_eq!(pulled["library"].as_array().map(|a| a.len()), Some(1));
    assert_eq!(pulled["categories"].as_array().map(|a| a.len()), Some(1));

    // 4. Suwayomi `suwayomi.json` built-in mode + encrypted password
    let http = reqwest::Client::new();
    let eng = engines::EngineManager::new(dir.clone(), http);
    let mut suw = eng.load_suwayomi_settings();
    suw.mode = "built-in".to_string();
    suw.username = Some("admin".to_string());
    suw.password = Some("s3cr3t!".to_string());
    eng.save_suwayomi_settings(&suw);
    let suw_raw = std::fs::read_to_string(dir.join("suwayomi.json")).expect("suwayomi.json exists");
    assert!(!suw_raw.contains("s3cr3t!"), "password must be encrypted on disk");
    assert!(suw_raw.contains("password_encrypted"));
    assert!(eng.active_suwayomi_endpoint().is_some(), "built-in mode must resolve active endpoint");
    let suw_reloaded = eng.load_suwayomi_settings();
    assert_eq!(suw_reloaded.mode, "built-in");
    assert_eq!(suw_reloaded.password.as_deref(), Some("s3cr3t!"));

    // 5. Encrypted Node-compatible torrent settings & indexers
    torrents::save_settings(
        &dir,
        &torrents::TorrentSettings {
            enabled: true,
            engine_url: "http://127.0.0.1:8090".to_string(),
            username: Some("torr".to_string()),
            password: Some("torr-pw".to_string()),
            allow_local_indexers: true,
        },
    );
    let torr_raw = std::fs::read_to_string(dir.join("torrent-settings.json")).expect("torrent-settings.json");
    assert!(torr_raw.contains("torrserver_url"));
    assert!(torr_raw.contains("password_encrypted"));
    assert!(!torr_raw.contains("torr-pw"));
    let torr_loaded = torrents::load_settings(&dir);
    assert_eq!(torr_loaded.password.as_deref(), Some("torr-pw"));
    assert!(torr_loaded.allow_local_indexers);

    let idx = torrents::create_indexer(
        &dir,
        &json!({ "name": "Nyaa", "url": "https://nyaa.example/api", "api_key": "idx-secret" }),
    )
    .expect("create indexer");
    let idx_raw = std::fs::read_to_string(dir.join("torrent-indexers.json")).expect("torrent-indexers.json");
    assert!(idx_raw.contains("api_key_encrypted"));
    assert!(!idx_raw.contains("idx-secret"));
    let idx_pub = torrents::public_indexer(&idx);
    assert_eq!(idx_pub["has_api_key"].as_bool(), Some(true));
    assert!(idx_pub.get("api_key").is_none());

    // 6. Owner-scoped backups with `size` + `sizeBytes` + pruning
    let b1 = backup::create_backup_now_for_owner(&db_path, &dir, Some(uid1)).expect("backup u1");
    assert!(b1["size"].as_u64().unwrap_or(0) > 0);
    assert_eq!(b1["size"], b1["sizeBytes"]);
    assert!(b1["name"].as_str().unwrap().starts_with("projektmanga-"));
    let files_u1 = backup::list_backup_files_for_owner(&dir, uid1);
    let files_u2 = backup::list_backup_files_for_owner(&dir, uid2);
    assert_eq!(files_u1.len(), 1);
    assert!(files_u2.is_empty());

    // 7. Live diagnostics + scraper summary
    let tracker = parity::SourceHealthTracker::new();
    tracker.record_outcome("mangadex", "browse", Some("RATE_LIMITED"));
    tracker.record_outcome("mangaplus", "browse", None);
    let summary = tracker.scraper_summary();
    assert_eq!(summary["proxy"]["totalProxies"].as_u64(), Some(2));
    assert_eq!(summary["proxy"]["healthyProxies"].as_u64(), Some(1));
    assert_eq!(summary["recentBans"].as_array().map(|a| a.len()), Some(1));
    assert_eq!(tracker.diagnostics_snapshot().len(), 1);

    eng.shutdown_all().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn batch_1a_migration_notifications_and_download_restore_contracts() {
    use crate::{migrations, notifications, parity};

    let dir = temp_dir("batch-1a");
    let db_path = dir.join("pm.db");
    {
        let conn = db::open_db(&db_path).expect("open db");
        migrations::ensure_schema(&conn).expect("schema");

        // 1. Atomic manga migration: monotonic <= max_read, moveHistory, removeOld, MigrationSummary.
        let (from_m, _) = db::add_or_upsert_manga(
            &conn,
            &json!({ "source": "src-a", "slug": "old-series", "title": "Series", "in_library": true }),
        )
        .unwrap();
        let (to_m, _) = db::add_or_upsert_manga(
            &conn,
            &json!({ "source": "src-b", "slug": "new-series", "title": "Series", "in_library": false }),
        )
        .unwrap();
        let from_id = from_m["id"].as_str().unwrap().to_string();
        let to_id = to_m["id"].as_str().unwrap().to_string();

        db::upsert_chapter_from_value(
            &conn,
            Some(&from_id),
            "src-a",
            "old-series",
            &json!({ "source_chapter_key": "a-3", "chapter_number": 3.0, "name": "Ch 3" }),
        )
        .unwrap();
        conn.execute(
            "UPDATE chapters SET is_read = 1 WHERE manga_id = ?1",
            rusqlite::params![&from_id],
        )
        .unwrap();
        for n in [1.0, 2.0, 3.0, 4.0] {
            db::upsert_chapter_from_value(
                &conn,
                Some(&to_id),
                "src-b",
                "new-series",
                &json!({ "source_chapter_key": format!("b-{n}"), "chapter_number": n, "name": format!("Ch {n}") }),
            )
            .unwrap();
        }
        let cat = db::add_category(&conn, "Action", "manga").unwrap();
        db::set_category_membership(&conn, cat["id"].as_str().unwrap(), &from_id, true).unwrap();
        let from_ch_id: String = conn
            .query_row("SELECT id FROM chapters WHERE manga_id = ?1 LIMIT 1", rusqlite::params![&from_id], |r| r.get(0))
            .unwrap();
        db::add_history_for_user(
            &conn,
            None,
            &json!({
                "manga_id": from_id,
                "source": "src-a",
                "manga_slug": "old-series",
                "chapter_id": from_ch_id,
                "chapter_key": "a-3",
                "chapter_number": 3.0,
            }),
        )
        .unwrap();

        let summary = db::migrate_manga_state_for_user(
            &conn,
            None,
            &from_id,
            &to_id,
            db::MigrationOptions {
                remove_old: true,
                move_history: true,
            },
        )
        .expect("migrate");
        assert_eq!(summary["progress"], 3);
        assert_eq!(summary["chapters_marked"], 3);
        assert_eq!(summary["categories_moved"], 1);
        assert_eq!(summary["history_moved"], 1);
        assert_eq!(summary["old_entry_removed"], true);
        let old_in_lib: bool = conn
            .query_row("SELECT in_library FROM mangas WHERE id = ?1", rusqlite::params![&from_id], |r| r.get(0))
            .unwrap();
        assert!(!old_in_lib);
        let old_cats: i64 = conn
            .query_row("SELECT COUNT(*) FROM manga_categories WHERE manga_id = ?1", rusqlite::params![&from_id], |r| r.get(0))
            .unwrap();
        assert_eq!(old_cats, 0);

        // 2. Notification channels: destination field, 10-channel cap, and `titles` alert payload.
        for i in 0..10 {
            let ch = notifications::create_channel(
                &db_path,
                &dir,
                None,
                &json!({ "kind": "webhook", "name": format!("Hook {i}"), "url": format!("https://hook{i}.example.com/in") }),
            )
            .expect("create channel");
            assert_eq!(ch["destination"].as_str(), Some(format!("hook{i}.example.com").as_str()));
        }
        assert!(notifications::create_channel(
            &db_path,
            &dir,
            None,
            &json!({ "kind": "webhook", "name": "Too many", "url": "https://hook11.example.com/in" }),
        )
        .is_err());
    }

    // 3. Download folder restore: selective titles + anime kind + relinking broken rows.
    let dl_root = dir.join("downloads");
    let t1_dir = dl_root.join("Anime Show");
    let c1_dir = t1_dir.join("ep-1");
    let t2_dir = dl_root.join("Other Manga");
    let c2_dir = t2_dir.join("ch-1");
    std::fs::create_dir_all(&c1_dir).unwrap();
    std::fs::create_dir_all(&c2_dir).unwrap();
    std::fs::write(
        t1_dir.join(".projektmanga-title.json"),
        r#"{"source":"aniyomi-1","slug":"anime-show","title":"Anime Show","kind":"anime"}"#,
    )
    .unwrap();
    std::fs::write(
        c1_dir.join(".projektmanga-chapter.json"),
        r#"{"chapterKey":"ep-1","chapterNumber":1}"#,
    )
    .unwrap();
    std::fs::write(c1_dir.join("episode.mp4"), b"fake-mp4").unwrap();
    std::fs::write(c2_dir.join("001.jpg"), b"\xff\xd8\xff\xe0").unwrap();

    let scanned = parity::scan_downloads_to_restore(&db_path, &dl_root, None);
    let titles = scanned["titles"].as_array().unwrap();
    assert_eq!(titles.len(), 2);
    let anime_entry = titles
        .iter()
        .find(|t| t["title"] == "Anime Show")
        .expect("anime entry");
    assert_eq!(anime_entry["kind"], "anime");
    let anime_tid = anime_entry["id"].as_str().unwrap().to_string();

    // Restore ONLY Anime Show -> Other Manga must NOT be restored.
    let res1 = parity::restore_downloads_from_disk(&db_path, &dl_root, &[anime_tid.clone()], None);
    assert_eq!(res1["restored"], 1);
    assert_eq!(res1["relinked"], 0);
    assert_eq!(res1["titles"].as_array().unwrap().len(), 1);

    // Re-scanning after restore must mark the already-tracked title as `nothing-to-restore`
    // (not a non-standard `"already"` status that would trigger the restore banner).
    let rescanned = parity::scan_downloads_to_restore(&db_path, &dl_root, None);
    let rescanned_anime = rescanned["titles"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["title"] == "Anime Show")
        .expect("rescanned anime entry");
    assert_eq!(rescanned_anime["status"], "nothing-to-restore");
    assert_eq!(rescanned_anime["chapters"]["alreadyInApp"], 1);

    // Point the DB row to a missing path and run restore again -> must relink (not duplicate).
    {
        let conn = db::open_db(&db_path).unwrap();
        let kind: String = conn
            .query_row("SELECT kind FROM mangas WHERE slug = 'anime-show'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(kind, "anime");
        conn.execute(
            "UPDATE downloads SET downloaded_path = '/nonexistent/path', file_path = '/nonexistent/path'",
            [],
        )
        .unwrap();
    }
    let res2 = parity::restore_downloads_from_disk(&db_path, &dl_root, &[anime_tid], None);
    assert_eq!(res2["restored"], 0);
    assert_eq!(res2["relinked"], 1);

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn batch_2_linked_read_propagation_sync_conflicts_and_komga_tracker() {
    use crate::{auth, migrations, trackers};

    let dir = temp_dir("batch-2");
    let db_path = dir.join("pm.db");
    {
        let conn = db::open_db(&db_path).expect("open db");
        migrations::ensure_schema(&conn).expect("schema");
    }

    // 1. Linked-source read-state propagation across manga_links.
    {
        let conn = db::open_db(&db_path).unwrap();
        let (m1, _) = db::add_or_upsert_manga(
            &conn,
            &json!({ "source": "src-1", "slug": "hero", "title": "Hero", "in_library": true }),
        )
        .unwrap();
        let (m2, _) = db::add_or_upsert_manga(
            &conn,
            &json!({ "source": "src-2", "slug": "hero-alt", "title": "Hero Alt", "in_library": false }),
        )
        .unwrap();
        let id1 = m1["id"].as_str().unwrap();
        let id2 = m2["id"].as_str().unwrap();
        db::upsert_chapter_from_value(
            &conn,
            Some(id1),
            "src-1",
            "hero",
            &json!({ "source_chapter_key": "k1-5", "chapter_number": 5.0 }),
        )
        .unwrap();
        db::upsert_chapter_from_value(
            &conn,
            Some(id2),
            "src-2",
            "hero-alt",
            &json!({ "source_chapter_key": "k2-5", "chapter_number": 5.0 }),
        )
        .unwrap();
        conn.execute(
            "INSERT INTO manga_links (id, user_id, primary_id, linked_id, priority, created_at)
             VALUES ('lnk1', NULL, ?1, ?2, 0, '2026-01-01T00:00:00Z')",
            rusqlite::params![id1, id2],
        )
        .unwrap();

        db::update_chapter_state_for_user(
            &conn,
            None,
            "hero",
            "k1-5",
            &json!({ "source": "src-1", "manga_id": id1, "chapter_number": 5.0 }),
            Some(true),
            None,
            None,
            None,
        )
        .unwrap();
        let peer_read: bool = conn
            .query_row(
                "SELECT is_read FROM chapters WHERE manga_id = ?1 AND chapter_number = 5.0",
                rusqlite::params![id2],
                |r| r.get(0),
            )
            .unwrap();
        assert!(peer_read, "marking ch 5 read on primary must propagate to linked source");
    }

    // 2. Sync push: generation 409 conflict & auto-creating missing chapter rows.
    let (user, _) = auth::register(
        &db_path,
        &json!({ "email": "sync2@example.com", "password": "password123" }),
        None,
    )
    .unwrap();
    let uid = user["id"].as_str().unwrap();
    let conflict = auth::sync_push(&db_path, uid, &json!({ "generation": 999 }));
    assert!(matches!(conflict, Err(auth::SyncPushError::ResetRequired(0))));

    let pushed = auth::sync_push(
        &db_path,
        uid,
        &json!({
            "generation": 0,
            "chapter_state": [{
                "source": "src-1",
                "manga_slug": "hero",
                "source_chapter_key": "k-new-99",
                "chapter_number": 99.0,
                "is_read": true,
                "updated_at": "2099-01-01T00:00:00Z"
            }]
        }),
    )
    .expect("sync push should auto-create stub chapter and clamp future timestamp");
    assert_eq!(pushed["chapter_state"]["applied"], 1);

    // 3. Komga tracker search + live entry + sync against mock loopback server.
    let pushed_progress = std::sync::Arc::new(std::sync::atomic::AtomicI64::new(0));
    let pushed_clone = pushed_progress.clone();
    let app = axum::Router::new()
        .route(
            "/api/v1/series",
            axum::routing::get(|| async {
                axum::Json(json!({ "content": [{ "id": "series-42", "name": "Chainsaw Man" }] }))
            }),
        )
        .route(
            "/api/v2/series/series-42/read-progress/tachiyomi",
            axum::routing::get(|| async {
                axum::Json(json!({
                    "booksCount": 12,
                    "booksReadCount": 7,
                    "booksUnreadCount": 5,
                    "booksInProgressCount": 0,
                    "lastReadContinuousNumberSort": 7,
                    "maxNumberSort": 12
                }))
            })
            .put(move |axum::Json(body): axum::Json<serde_json::Value>| {
                let p = pushed_clone.clone();
                async move {
                    if let Some(n) = body.get("lastBookNumberSortRead").and_then(|v| v.as_i64()) {
                        p.store(n, std::sync::atomic::Ordering::SeqCst);
                    }
                    axum::http::StatusCode::NO_CONTENT
                }
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let srv = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });

    // Store Komga credentials in tracker_accounts.
    {
        let conn = db::open_db(&db_path).unwrap();
        let enc = crate::crypto::encrypt_secret(
            &dir,
            &json!({ "base_url": format!("http://127.0.0.1:{port}"), "api_key": "k-secret" }).to_string(),
        )
        .unwrap();
        conn.execute(
            "INSERT INTO tracker_accounts (id, user_id, tracker, tracker_user_id, tracker_username, access_token, created_at, updated_at)
             VALUES ('ta1', ?1, 'KOMGA', 'komga-u1', 'komga@example.com', ?2, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
            rusqlite::params![uid, &enc],
        )
        .unwrap();
    }
    let direct = crate::ssrf::direct_http_builder().build().unwrap();
    let found = trackers::search_media_for_user(
        &direct,
        &direct,
        &db_path,
        &dir,
        42100,
        Some(uid),
        "KOMGA",
        "Chainsaw",
        "manga",
    )
    .await
    .expect("komga search");
    assert_eq!(found.len(), 1);
    assert_eq!(found[0]["tracker_media_id"], "series-42");

    let manga_id: String = db::open_db(&db_path)
        .unwrap()
        .query_row("SELECT id FROM mangas WHERE slug = 'hero'", [], |r| r.get(0))
        .unwrap();
    trackers::link_manga(
        &db_path,
        uid,
        &manga_id,
        &json!({ "tracker": "KOMGA", "tracker_media_id": "series-42" }),
    )
    .expect("link komga");

    let live_entries = trackers::list_manga_entries_live(
        &direct,
        &direct,
        &db_path,
        &dir,
        42100,
        uid,
        &manga_id,
    )
    .await
    .expect("live entries");
    assert_eq!(live_entries[0]["progress"], 7);
    assert_eq!(live_entries[0]["shelf_status"], "READING");

    let sync_res = trackers::sync_all_links(&direct, &direct, &db_path, &dir, 42100, uid).await;
    assert_eq!(sync_res["updated"], 1);
    assert_eq!(sync_res["failed"], 0);
    assert!(pushed_progress.load(std::sync::atomic::Ordering::SeqCst) >= 7);

    srv.abort();
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn batch_3_hls_compat_metadata_torrents_and_translation() {
    use crate::{anilist, media_proxy, torrents, translate};

    // 1. Metadata title cleaning & HTML description stripping.
    assert_eq!(
        anilist::clean_search_title("[Sub] Chainsaw Man (Uncensored) 1080p"),
        "Chainsaw Man"
    );
    assert_eq!(
        anilist::clean_html_description("Line 1<br /><b>Line 2</b> &amp; &quot;quoted&quot;"),
        "Line 1\nLine 2 & \"quoted\""
    );

    // 2. HLS compat playlist rewriting & master audio track parsing.
    let master_url = url::Url::parse("https://cdn.example.com/hls/master.m3u8").unwrap();
    let master_m3u8 = concat!(
        "#EXTM3U\n",
        "#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"aud\",NAME=\"Japanese\",URI=\"audio/ja.m3u8\"\n",
        "#EXT-X-STREAM-INF:BANDWIDTH=2000000,CODECS=\"avc1.64001f,mp4a.40.2\",AUDIO=\"aud\"\n",
        "video/1080.m3u8\n",
    );
    let tracks = media_proxy::parse_hls_master_audio_tracks(master_m3u8, &master_url);
    assert_eq!(tracks.len(), 1);
    assert_eq!(tracks[0].0, "https://cdn.example.com/hls/audio/ja.m3u8");
    assert_eq!(tracks[0].1, "Japanese");

    let mut counter = 0usize;
    let rewritten = media_proxy::rewrite_hls_playlist_compat(master_m3u8, &master_url, true, |_| {
        counter += 1;
        format!("tok{counter}")
    });
    assert!(rewritten.contains("mp4a.40.34"), "AAC codec should rewrite to MP3 in compat mode");
    assert!(rewritten.contains("/api/source/media-proxy?t=tok1&audio=compat"));
    assert!(rewritten.contains("/api/source/media-proxy?t=tok2&audio=compat"));

    // 3. Torrent HMAC stream token verification & Torrent-as-Source RSS browsing.
    let tok = torrents::sign_stream_token("ABCDEF123456", 2);
    assert!(torrents::verify_stream_token("abcdef123456", 2, &tok));
    assert!(!torrents::verify_stream_token("abcdef123456", 3, &tok));
    assert!(!torrents::verify_stream_token("deadbeef", 2, &tok));
    assert!(!torrents::verify_stream_token("abcdef123456", 2, "0.invalid"));

    let dir = temp_dir("batch-3");
    let rss_app = axum::Router::new().route(
        "/rss",
        axum::routing::get(|| async {
            concat!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\"?>",
                "<rss><channel><item>",
                "<title><![CDATA[Frieren - 01 [1080p]]]></title>",
                "<torznab:attr name=\"magneturl\" value=\"magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567\"/>",
                "</item></channel></rss>",
            )
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let srv = tokio::spawn(async move {
        axum::serve(listener, rss_app).await.unwrap();
    });

    torrents::save_settings(
        &dir,
        &torrents::TorrentSettings {
            enabled: true,
            engine_url: format!("http://127.0.0.1:{port}"),
            username: None,
            password: None,
            allow_local_indexers: true,
        },
    );
    let idx = torrents::create_indexer(
        &dir,
        &json!({
            "name": "Local Nyaa",
            "url": format!("http://127.0.0.1:{port}/rss"),
            "format": "rss",
            "kind": "anime",
            "enabled": true,
        }),
    )
    .unwrap();
    let sources = torrents::list_torrent_sources(&dir);
    assert_eq!(sources.len(), 1);
    assert_eq!(sources[0]["id"], format!("torrent-{}", idx.id));
    assert_eq!(sources[0]["provider"], "torrent");

    let direct = crate::ssrf::direct_http_builder().build().unwrap();
    let page = torrents::browse_torrent_indexer(&direct, &direct, &dir, &idx.id, Some("Frieren"))
        .await
        .expect("browse rss");
    assert_eq!(page["items"].as_array().unwrap().len(), 1);
    assert_eq!(page["items"][0]["title"], "Frieren - 01 [1080p]");

    let ep_streams = torrents::torrent_episode_streams("0123456789abcdef:1").expect("ep streams");
    let stream_url = ep_streams["streams"][0]["url"].as_str().unwrap();
    assert!(stream_url.starts_with("/api/torrents/stream/0123456789abcdef/1?t="));

    // 4. Translation status schema parity + real process RSS.
    let db_path = dir.join("pm.db");
    {
        let conn = db::open_db(&db_path).unwrap();
        crate::migrations::ensure_schema(&conn).unwrap();
    }
    let st = translate::status(&db_path, &dir, None);
    assert!(st.get("enabled").is_some());
    assert!(st.get("origin").is_some());
    assert!(st.get("server_configured").is_some());
    assert!(crate::process_rss_mb() > 0, "process_rss_mb should report real non-zero RSS on Windows/Linux");

    srv.abort();
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn mark_unread_with_bare_payload_keeps_chapter_number_and_url() {
    use crate::migrations;
    let dir = temp_dir("unread-keeps-number");
    let db_path = dir.join("pm.db");
    let conn = db::open_db(&db_path).unwrap();
    migrations::ensure_schema(&conn).unwrap();
    let (m, _) = db::add_or_upsert_manga(
        &conn,
        &json!({ "source": "s1", "slug": "hero", "title": "Hero", "in_library": true }),
    )
    .unwrap();
    let mid = m["id"].as_str().unwrap();
    let cid = db::upsert_chapter_from_value(
        &conn,
        Some(mid),
        "s1",
        "hero",
        &json!({ "source_chapter_key": "k12", "chapter_number": 12.5, "url": "/c/12.5" }),
    )
    .unwrap();

    // Mark read, then unread with a bare body that has no chapter_number/url.
    for flag in [true, false] {
        db::update_chapter_state_for_user(
            &conn, None, "hero", "k12", &json!({ "source": "s1", "manga_id": mid }),
            Some(flag), None, None, None,
        )
        .unwrap();
    }
    let (num, url, read): (f64, String, bool) = conn
        .query_row(
            "SELECT chapter_number, url, is_read FROM chapters WHERE id = ?1",
            rusqlite::params![cid],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .unwrap();
    assert_eq!(num, 12.5, "mark-unread must not reset chapter_number to 0");
    assert_eq!(url, "/c/12.5");
    assert!(!read);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn library_and_details_expose_cover_cache_hash_and_immutable_cache_control() {
    use crate::migrations;
    let dir = temp_dir("cover-cache-hash");
    let db_path = dir.join("pm.db");
    let conn = db::open_db(&db_path).unwrap();
    migrations::ensure_schema(&conn).unwrap();

    let (m, _) = db::add_or_upsert_manga(
        &conn,
        &json!({
            "source": "s1",
            "slug": "cover-hero",
            "title": "Cover Hero",
            "thumbnail_url": "https://cdn.example/cover.png",
            "in_library": true
        }),
    )
    .unwrap();
    let mid = m["id"].as_str().unwrap();

    // Before caching, cache is null.
    let (items, _) = db::list_library_mangas(&conn, None, None, 20, 0).unwrap();
    assert!(items[0]["cache"].is_null());

    // After inserting a cache row, both library list and details expose `cache.sha256_url`.
    conn.execute(
        "INSERT INTO caches (manga_id, thumbnail_url, sha256_url, updated_at) VALUES (?1, ?2, ?3, ?4)",
        rusqlite::params![mid, "/cache-assets/deadbeef.png", "deadbeef1234", db::now_iso()],
    )
    .unwrap();

    let (items, _) = db::list_library_mangas(&conn, None, None, 20, 0).unwrap();
    assert_eq!(items[0]["cache"]["sha256_url"], "deadbeef1234");
    let details = db::get_manga_details_by_id(&conn, mid).unwrap().unwrap();
    assert_eq!(details["cache"]["sha256_url"], "deadbeef1234");

    // Versioned requests matching the cached hash get immutable browser caching.
    assert_eq!(
        crate::cover_cache_control(Some("deadbeef1234"), "deadbeef1234"),
        "private, max-age=31536000, immutable"
    );
    assert_eq!(
        crate::cover_cache_control(Some("stale"), "deadbeef1234"),
        "private, max-age=86400"
    );
    assert_eq!(
        crate::cover_cache_control(None, "deadbeef1234"),
        "private, max-age=86400"
    );

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn non_library_history_thumbnail_persists_across_restarts_and_inherits_url() {
    use crate::migrations;
    use crate::raster_image::{RasterImage, RasterKind};

    let dir = temp_dir("history-cover-cache");
    let db_path = dir.join("pm.db");
    let conn = db::open_db(&db_path).unwrap();
    migrations::ensure_schema(&conn).unwrap();

    // First read of a non-library manga records its cover URL.
    let first = db::add_history(
        &conn,
        &json!({
            "source": "suwayomi-1",
            "manga_slug": "solo-slug",
            "source_manga_id": "42",
            "source_chapter_key": "ch-1",
            "title": "Solo Reader",
            "thumbnail_url": "https://cdn.example/solo.png",
            "pages_read": 3,
            "time_read": 1000
        }),
    )
    .unwrap();
    assert_eq!(first["thumbnail_url"], "https://cdn.example/solo.png");
    assert_eq!(first["source_manga_id"], "42");

    // Subsequent chapter write omitting thumbnail_url inherits it instead of blanking the cover.
    let second = db::add_history(
        &conn,
        &json!({
            "source": "suwayomi-1",
            "manga_slug": "solo-slug",
            "source_chapter_key": "ch-2",
            "title": "Solo Reader",
            "pages_read": 4,
            "time_read": 500
        }),
    )
    .unwrap();
    assert_eq!(second["thumbnail_url"], "https://cdn.example/solo.png");
    assert_eq!(second["source_manga_id"], "42");

    let rows = db::list_history(&conn, 10, 0).unwrap();
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0]["thumbnail_url"], "https://cdn.example/solo.png");
    assert_eq!(rows[1]["thumbnail_url"], "https://cdn.example/solo.png");

    // Disk cache stores the cover in thumbnails/history and serves it on next launch even
    // when the upstream URL is unreachable.
    let history_dir = dir.join("thumbnails").join("history");
    let key = crate::history_thumbnail_key("suwayomi-1", "solo-slug");
    assert!(crate::find_cached_history_thumbnail(&history_dir, &key, None).is_none());

    let png_bytes: Vec<u8> = vec![0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 0];
    let img = RasterImage {
        kind: RasterKind::Png,
        bytes: png_bytes.clone(),
    };
    let written = crate::write_cached_history_thumbnail(&history_dir, &key, &img)
        .await
        .expect("write history cover");
    assert!(written.is_file());

    let found = crate::find_cached_history_thumbnail(&history_dir, &key, None)
        .expect("cached history cover found on disk");
    assert_eq!(found, written);

    // Replacing with a different format removes the old extension file.
    let jpg_bytes: Vec<u8> = vec![0xFF, 0xD8, 0xFF, 0xE0, 0, 0];
    let img2 = RasterImage {
        kind: RasterKind::Jpeg,
        bytes: jpg_bytes.clone(),
    };
    let written2 = crate::write_cached_history_thumbnail(&history_dir, &key, &img2)
        .await
        .expect("replace history cover");
    assert!(written2.is_file());
    assert!(!written.exists());

    // End-to-end HTTP test via bound loopback server: serves cached cover directly from disk
    // across restarts without reaching out to the upstream source.
    let cfg = crate::ServerConfig {
        data_dir: dir.clone(),
        db_path: db_path.clone(),
        extensions_dir: dir.join("extensions"),
        thumbnails_dir: dir.join("thumbnails"),
        web_spa_dir: dir.join("spa"),
        sandbox_bin: dir.join("sandbox"),
    };
    let (handle, fut) = crate::bind_server_with_handle(cfg, 0).await.unwrap();
    let server_task = tokio::spawn(fut);
    let url = format!(
        "http://127.0.0.1:{}/api/cache/history-thumbnail/suwayomi-1/solo-slug",
        handle.port
    );
    let resp = reqwest::Client::new()
        .get(&url)
        .header(crate::DESKTOP_HEADER, &handle.activate_token)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), reqwest::StatusCode::OK);
    assert_eq!(
        resp.headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok()),
        Some("image/jpeg")
    );
    let body = resp.bytes().await.unwrap();
    assert_eq!(&body[..], &jpg_bytes[..]);
    server_task.abort();

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn prepare_flaresolverr_home_cleans_stale_chromedriver_and_skips_home_fallback_dirs() {
    let dir = temp_dir("flaresolverr-home-prep");
    let anime_dir = dir.join("anime-engine");
    let root = anime_dir.join("flaresolverr");
    let stale_uc = root
        .join("home")
        .join("appdata")
        .join("roaming")
        .join("undetected_chromedriver");
    std::fs::create_dir_all(&stale_uc).unwrap();
    let stale_driver = stale_uc.join("chromedriver.exe");
    std::fs::write(&stale_driver, b"stale").unwrap();
    let mut perms = std::fs::metadata(&stale_driver).unwrap().permissions();
    perms.set_readonly(true);
    std::fs::set_permissions(&stale_driver, perms).unwrap();

    // Old fallback home-* directory should be pruned on next launch and ignored by finder.
    let old_fallback = root.join("home-old123");
    std::fs::create_dir_all(&old_fallback).unwrap();
    let fake_in_home = old_fallback.join(if cfg!(windows) {
        "flaresolverr.exe"
    } else {
        "flaresolverr"
    });
    std::fs::write(&fake_in_home, b"not-a-release").unwrap();

    let mgr = crate::solver::ProMaSolverManager::new(
        dir.clone(),
        anime_dir.clone(),
        reqwest::Client::new(),
        reqwest::Client::new(),
    );
    assert!(mgr.find_installed_flaresolverr().is_none());

    let home = crate::solver::prepare_flaresolverr_home(&root);
    assert_eq!(home, root.join("home"));
    assert!(!stale_uc.exists());
    assert!(!old_fallback.exists());

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn extension_version_comparison_and_lifecycle_status_resolution() {
    use crate::engines::{
        compare_extension_versions, extension_has_update, resolve_extension_lifecycle_status,
    };
    use std::cmp::Ordering;

    assert_eq!(compare_extension_versions("1.4.10", "1.4.2"), Ordering::Greater);
    assert_eq!(compare_extension_versions("v1.4.0", "1.4"), Ordering::Equal);
    assert_eq!(compare_extension_versions("1.3.9", "1.4.0"), Ordering::Less);

    // Older repo version must not falsely trigger an update over a newer local install.
    assert!(extension_has_update("1.4.2", "1.4.10", None, None));
    assert!(!extension_has_update("1.4.10", "1.4.2", None, None));
    assert!(!extension_has_update("1.4.0", "v1.4.0", None, None));
    assert!(extension_has_update("1.4.0", "1.4.0", Some(10), Some(11)));
    assert!(!extension_has_update("1.4.0", "1.5.0", Some(12), Some(11)));

    assert_eq!(
        resolve_extension_lifecycle_status(true, false, true, false, false),
        "orphaned"
    );
    assert_eq!(
        resolve_extension_lifecycle_status(true, true, false, true, false),
        "obsolete"
    );
    assert_eq!(
        resolve_extension_lifecycle_status(true, false, false, false, true),
        "incompatible"
    );
    assert_eq!(
        resolve_extension_lifecycle_status(true, true, false, false, false),
        "update"
    );
    assert_eq!(
        resolve_extension_lifecycle_status(true, false, false, false, false),
        "installed"
    );
    assert_eq!(
        resolve_extension_lifecycle_status(false, false, false, false, false),
        "available"
    );
}

#[test]
fn repository_name_extracts_author_only_and_normalizes_legacy_slugs() {
    use crate::extensions::{normalize_repository_display_name, repository_name_from_url};

    // Community and personal repos across common code hosts extract only the author/owner.
    assert_eq!(
        repository_name_from_url(
            "https://raw.githubusercontent.com/yuzono/anime-repo/repo/index.min.json"
        ),
        "Yuzono"
    );
    assert_eq!(
        repository_name_from_url("https://github.com/alice/my-personal-extensions/raw/main/index.json"),
        "Alice"
    );
    assert_eq!(
        repository_name_from_url("https://gitlab.com/bob-dev/custom-ext/-/raw/main/index.min.json"),
        "Bob-dev"
    );
    assert_eq!(
        repository_name_from_url("https://codeberg.org/carol/extensions/raw/branch/main/index.json"),
        "Carol"
    );
    assert_eq!(
        repository_name_from_url("https://bitbucket.org/dave/sources/raw/HEAD/index.json"),
        "Dave"
    );
    assert_eq!(
        repository_name_from_url("https://cdn.jsdelivr.net/gh/eve/personal-repo@main/index.min.json"),
        "Eve"
    );
    assert_eq!(
        repository_name_from_url("https://frank.github.io/extensions/index.min.json"),
        "Frank"
    );
    assert_eq!(
        repository_name_from_url("https://grace.gitlab.io/repo/index.json"),
        "Grace"
    );
    assert_eq!(
        repository_name_from_url("https://www.extensions.example.org/index.json"),
        "extensions.example.org"
    );

    // Legacy `owner/repo` DB names are normalized to the author name; real titles stay intact.
    assert_eq!(
        normalize_repository_display_name(
            Some("yuzono/anime-repo"),
            "https://raw.githubusercontent.com/yuzono/anime-repo/repo/index.min.json"
        ),
        "Yuzono"
    );
    assert_eq!(
        normalize_repository_display_name(
            Some("alice/personal-repo"),
            "https://github.com/alice/personal-repo/raw/main/index.json"
        ),
        "Alice"
    );
    assert_eq!(
        normalize_repository_display_name(
            None,
            "https://codeberg.org/carol/my-repo/raw/branch/main/index.json"
        ),
        "Carol"
    );
    assert_eq!(
        normalize_repository_display_name(
            Some("My Custom Extensions"),
            "https://extensions.example.org/index.json"
        ),
        "My Custom Extensions"
    );
}

#[test]
fn add_history_upserts_per_chapter_and_migration_deduplicates_legacy_rows() {
    let dir = temp_dir("history-upsert");
    let db_path = dir.join("test.db");
    let conn = db::open_db(&db_path).expect("open db");
    migrations::ensure_schema(&conn).expect("ensure schema");

    // Repeated page turns in the same chapter (even without a pre-existing chapter row)
    // must upsert a single history row and accumulate time_read.
    for page in 1..=10 {
        db::add_history(
            &conn,
            &json!({
                "source": "suwayomi-123",
                "manga_slug": "836",
                "source_manga_id": "836",
                "source_chapter_key": "758",
                "title": "A Taste For Being Treated Roughly",
                "pages_read": page,
                "time_read": 1000
            }),
        )
        .expect("add history page turn");
    }
    db::add_history(
        &conn,
        &json!({
            "source": "suwayomi-123",
            "manga_slug": "836",
            "source_manga_id": "836",
            "source_chapter_key": "760",
            "title": "A Taste For Being Treated Roughly",
            "pages_read": 3,
            "time_read": 2500
        }),
    )
    .expect("add history second chapter");

    let listed = db::list_history(&conn, 50, 0).expect("list history");
    assert_eq!(listed.len(), 2, "expected 1 history row per distinct chapter");
    let ch758 = listed
        .iter()
        .find(|h| h["source_chapter_key"].as_str() == Some("758"))
        .expect("ch 758");
    assert_eq!(ch758["pages_read"].as_i64(), Some(10));
    assert_eq!(ch758["time_read"].as_i64(), Some(10_000));

    // Simulate legacy duplicate rows already in SQLite and verify migration collapses them.
    let ch_id = ch758["chapter_id"].as_str().expect("chapter_id").to_string();
    for i in 0..4 {
        conn.execute(
            "INSERT INTO histories (id, source, manga_slug, title, chapter_id, read_at, last_read, pages_read, time_read)
             VALUES (?1, 'suwayomi-123', '836', 'A Taste For Being Treated Roughly', ?2, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', ?3, 500)",
            rusqlite::params![format!("legacy-dup-{i}"), &ch_id, i + 1],
        )
        .expect("insert legacy dup");
    }
    let removed = migrations::deduplicate_history_rows(&conn).expect("dedup");
    assert_eq!(removed, 4);
    assert_eq!(
        migrations::deduplicate_history_rows(&conn).expect("idempotent dedup"),
        0
    );

    let after = db::list_history(&conn, 50, 0).expect("list after dedup");
    assert_eq!(after.len(), 2);
    let merged = after
        .iter()
        .find(|h| h["source_chapter_key"].as_str() == Some("758"))
        .expect("merged ch 758");
    assert_eq!(merged["time_read"].as_i64(), Some(12_000));

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn extension_icon_and_raster_reader_block_path_traversal() {
    // Minimal valid 1x1 PNG (8-byte magic + IHDR + IDAT + IEND).
    const TINY_PNG: &[u8] = &[
        0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A,
        0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52,
        0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
        0x08, 0x06, 0x00, 0x00, 0x00, 0x1F, 0x15, 0xC4,
        0x89, 0x00, 0x00, 0x00, 0x0A, 0x49, 0x44, 0x41,
        0x54, 0x78, 0x9C, 0x63, 0x00, 0x01, 0x00, 0x00,
        0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00,
        0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE,
        0x42, 0x60, 0x82,
    ];

    let root = temp_dir("ext-icon-traversal");
    let ext_dir = root.join("extensions");
    let outside_dir = root.join("secret");
    let valid_ext = ext_dir.join("good-ext");
    std::fs::create_dir_all(&valid_ext).expect("create valid ext");
    std::fs::create_dir_all(&outside_dir).expect("create outside dir");
    std::fs::write(valid_ext.join("icon.png"), TINY_PNG).expect("write valid icon");
    std::fs::write(outside_dir.join("icon.png"), TINY_PNG).expect("write outside icon");
    std::fs::write(root.join("icon.png"), TINY_PNG).expect("write parent icon");

    for bad in [
        "",
        ".",
        "..",
        "../secret",
        "..\\secret",
        "a/b",
        "a\\b",
        "C:evil",
        "good-ext\0",
    ] {
        assert!(
            crate::extensions::safe_extension_dir(&ext_dir, bad).is_none(),
            "safe_extension_dir must reject {bad:?}"
        );
        assert!(
            crate::extensions::find_extension_icon(&ext_dir, bad).is_none(),
            "find_extension_icon must reject {bad:?}"
        );
    }

    let found = crate::extensions::find_extension_icon(&ext_dir, "good-ext")
        .expect("valid extension icon should resolve");
    assert!(
        crate::raster_image::RasterImage::read_file_in_dir(&ext_dir, &found, 1024 * 1024)
            .await
            .is_ok()
    );
    assert!(
        crate::raster_image::RasterImage::read_file_in_dir(
            &ext_dir,
            &outside_dir.join("icon.png"),
            1024 * 1024,
        )
        .await
        .is_err(),
        "read_file_in_dir must reject files outside base_dir"
    );

    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn proma_engine_keys_from_urls_encodes_base64url_and_handles_legacy_suwayomi() {
    let dir = temp_dir("proma-url-keys");
    let db_path = dir.join("test.db");
    let anime_data = dir.join("anime-engine").join("data");
    std::fs::create_dir_all(&anime_data).unwrap();
    // Presence of engine.db puts EngineManager in unified ProMa-Engines manga mode.
    std::fs::write(anime_data.join("engine.db"), b"").unwrap();

    let cfg = crate::ServerConfig {
        data_dir: dir.clone(),
        db_path: db_path.clone(),
        extensions_dir: dir.join("extensions"),
        thumbnails_dir: dir.join("thumbnails"),
        web_spa_dir: dir.join("spa"),
        sandbox_bin: dir.join("sandbox"),
    };
    let (handle, fut) = crate::bind_server_with_handle(cfg, 0).await.unwrap();
    let server_task = tokio::spawn(fut);
    let client = reqwest::Client::new();

    // 1. ProMa-Engines manga source encodes SManga.url / SChapter.url to base64url (no pad).
    let long_url = format!("/manga/{}", "a".repeat(500));
    let resp = client
        .post(format!(
            "http://127.0.0.1:{}/api/source/suwayomi-6084907896154116083/keys-from-urls",
            handle.port
        ))
        .header(crate::DESKTOP_HEADER, &handle.activate_token)
        .json(&json!({
            "manga": ["/manga/kagurabachii.v92q7", long_url],
            "chapters": ["q0n4kd5", "/manga/got-dropped-into-a-ghost-story/ch-1"]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), reqwest::StatusCode::OK);
    let payload: serde_json::Value = resp.json().await.unwrap();
    assert_eq!(payload["data"]["supported"], true);
    assert_eq!(
        payload["data"]["manga"][0].as_str(),
        Some(
            base64::Engine::encode(
                &base64::engine::general_purpose::URL_SAFE_NO_PAD,
                b"/manga/kagurabachii.v92q7"
            )
            .as_str()
        )
    );
    // Encoded length > 512 chars returns null rather than violating key length caps.
    assert!(payload["data"]["manga"][1].is_null());
    assert_eq!(
        payload["data"]["chapters"][0].as_str(),
        Some(
            base64::Engine::encode(&base64::engine::general_purpose::URL_SAFE_NO_PAD, b"q0n4kd5")
                .as_str()
        )
    );

    // 2. Aniyomi sources also resolve via base64url.
    let resp_anime = client
        .post(format!(
            "http://127.0.0.1:{}/api/source/aniyomi-42/keys-from-urls",
            handle.port
        ))
        .header(crate::DESKTOP_HEADER, &handle.activate_token)
        .json(&json!({ "manga": ["/anime/frieren"], "chapters": [] }))
        .send()
        .await
        .unwrap();
    assert_eq!(resp_anime.status(), reqwest::StatusCode::OK);
    let anime_payload: serde_json::Value = resp_anime.json().await.unwrap();
    assert_eq!(anime_payload["data"]["supported"], true);
    assert_eq!(
        anime_payload["data"]["manga"][0].as_str(),
        Some(
            base64::Engine::encode(
                &base64::engine::general_purpose::URL_SAFE_NO_PAD,
                b"/anime/frieren"
            )
            .as_str()
        )
    );

    // 3. Invalid payloads (empty string) return 400.
    let bad = client
        .post(format!(
            "http://127.0.0.1:{}/api/source/suwayomi-1/keys-from-urls",
            handle.port
        ))
        .header(crate::DESKTOP_HEADER, &handle.activate_token)
        .json(&json!({ "manga": [""] }))
        .send()
        .await
        .unwrap();
    assert_eq!(bad.status(), reqwest::StatusCode::BAD_REQUEST);

    // 4. External/legacy Suwayomi resolves URLs already in its DB to integer IDs via GraphQL,
    //    and returns supported: false when unreachable or no URLs exist in its DB yet.
    let suw_dir = dir.join("suwayomi");
    std::fs::create_dir_all(&suw_dir).unwrap();
    std::fs::write(
        dir.join("suwayomi.json"),
        serde_json::to_vec(&json!({ "mode": "external", "url": "http://127.0.0.1:4567" })).unwrap(),
    )
    .unwrap();
    let legacy = client
        .post(format!(
            "http://127.0.0.1:{}/api/source/suwayomi-1/keys-from-urls",
            handle.port
        ))
        .header(crate::DESKTOP_HEADER, &handle.activate_token)
        .json(&json!({ "manga": ["/manga/a"], "chapters": ["/ch/1"] }))
        .send()
        .await
        .unwrap();
    assert_eq!(legacy.status(), reqwest::StatusCode::OK);
    let legacy_payload: serde_json::Value = legacy.json().await.unwrap();
    assert_eq!(legacy_payload["data"]["supported"], false);
    assert_eq!(legacy_payload["data"]["manga"], json!([null]));
    assert_eq!(legacy_payload["data"]["chapters"], json!([null]));

    // 5. When legacy Suwayomi IS reachable and already knows a manga URL, return its integer ID
    //    and leave unknown URLs null so the client only live-searches the missing ones.
    let mock_suw = axum::Router::new().route(
        "/api/graphql",
        axum::routing::post(|| async {
            axum::Json(json!({
                "data": {
                    "mangas": {
                        "nodes": [
                            { "id": 1083, "url": "/manga/kagurabachii.v92q7/" }
                        ]
                    }
                }
            }))
        }),
    );
    let suw_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let suw_addr = suw_listener.local_addr().unwrap();
    let suw_task = tokio::spawn(async move {
        axum::serve(suw_listener, mock_suw).await.unwrap();
    });
    std::fs::write(
        dir.join("suwayomi.json"),
        serde_json::to_vec(&json!({ "mode": "external", "url": format!("http://{suw_addr}") }))
            .unwrap(),
    )
    .unwrap();
    let legacy_known = client
        .post(format!(
            "http://127.0.0.1:{}/api/source/suwayomi-6084907896154116083/keys-from-urls",
            handle.port
        ))
        .header(crate::DESKTOP_HEADER, &handle.activate_token)
        .json(&json!({
            "manga": ["/manga/kagurabachii.v92q7", "/manga/unknown-title"],
            "chapters": ["/ch/1"]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(legacy_known.status(), reqwest::StatusCode::OK);
    let known_payload: serde_json::Value = legacy_known.json().await.unwrap();
    assert_eq!(known_payload["data"]["supported"], true);
    assert_eq!(known_payload["data"]["manga"], json!(["1083", null]));
    assert_eq!(known_payload["data"]["chapters"], json!([null]));
    suw_task.abort();

    server_task.abort();
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn restore_accepts_over_50k_chapters_and_library_update_fetches_chapters_directly() {
    use axum::{http::StatusCode as AxumStatus, routing::post, Json, Router};

    // 1. Restore preview/validation does NOT reject backups with >50,000 chapters.
    let dir = temp_dir("restore-50k-and-updates");
    let db_path = dir.join("test.db");
    {
        let conn = db::open_db(&db_path).unwrap();
        migrations::ensure_schema(&conn).unwrap();
    }
    let chapters: Vec<serde_json::Value> = (1..=50_005)
        .map(|n| {
            json!({
                "id": format!("ch-{n}"),
                "source_chapter_key": format!("ch-{n}"),
                "url": format!("/manga/epic/ch-{n}"),
                "name": format!("Chapter {n}"),
                "scanlator": null,
                "chapter_number": n as f64,
                "last_page_read": 0,
                "is_read": n <= 5,
                "is_bookmark": false,
                "release_date": null,
                "page_count": null,
            })
        })
        .collect();
    let preview = crate::restore::preview_restore_for_user(
        &db_path,
        None,
        &json!({
            "version": 2,
            "mode": "merge",
            "expectedUserId": null,
            "manga": [{
                "id": "m-1",
                "source": "suwayomi-1",
                "slug": "L21hbmdhL2VwaWM",
                "title": "Epic",
                "author": "Author",
                "artist": null,
                "thumbnail_url": "none",
                "description": "",
                "genres": "",
                "status": "ONGOING",
                "rating": null,
                "chapters": chapters,
            }],
            "library": [],
            "history": [],
        }),
    )
    .expect("backups with >50k chapters must be accepted");
    assert_eq!(preview["incoming"]["chapters"].as_u64(), Some(50_005));

    // 2. ProMa-Engines library update fetches `/chapters` directly (even if `/details` fails),
    //    and surfaces HTTP 500 errors from `/chapters` instead of silently returning `[]`.
    let mock = Router::new()
        .route("/health", axum::routing::get(|| async { AxumStatus::OK }))
        .route(
            "/manga/sources/1/details",
            post(|| async { (AxumStatus::INTERNAL_SERVER_ERROR, "details broken") }),
        )
        .route(
            "/manga/sources/1/chapters",
            post(|| async {
                Json(json!([
                    {
                        "url": "/manga/epic/ch-1",
                        "name": "Chapter 1",
                        "chapterNumber": 1.0,
                        "dateUpload": 1_700_000_000_000_i64
                    },
                    {
                        "url": "/manga/epic/ch-2",
                        "name": "Chapter 2",
                        "chapterNumber": 2.0,
                        "dateUpload": 1_700_000_100_000_i64
                    }
                ]))
            }),
        )
        .route(
            "/manga/sources/2/chapters",
            post(|| async {
                (
                    AxumStatus::INTERNAL_SERVER_ERROR,
                    Json(json!({ "error": "upstream blocked" })),
                )
            }),
        );

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let mock_task = tokio::spawn(async move {
        axum::serve(listener, mock).await.unwrap();
    });

    let anime_data = dir.join("anime-engine").join("data");
    std::fs::create_dir_all(&anime_data).unwrap();
    std::fs::write(anime_data.join("engine.db"), b"").unwrap();
    let mgr = crate::engines::EngineManager::new(dir.clone(), reqwest::Client::new());
    mgr.set_mock_anime_connection_for_tests(&format!("http://{addr}"), "test-token")
        .await;

    let slug = base64::Engine::encode(
        &base64::engine::general_purpose::URL_SAFE_NO_PAD,
        b"/manga/epic",
    );
    let fetched = mgr
        .suwayomi_source_chapters("1", &slug)
        .await
        .expect("suwayomi_source_chapters must succeed directly even if /details is 500");
    assert_eq!(fetched.len(), 2);
    assert_eq!(fetched[0]["name"].as_str(), Some("Chapter 1"));
    assert!(
        fetched[0]["release_date"]
            .as_str()
            .unwrap_or("")
            .starts_with("2023-11-14"),
        "dateUpload should convert to RFC3339 release_date"
    );

    let err = mgr
        .suwayomi_source_chapters("2", &slug)
        .await
        .expect_err("HTTP 500 from /chapters must return Err, never silent []");
    assert!(err.contains("upstream blocked"), "unexpected err: {err}");

    mock_task.abort();
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
#[ignore = "live test against locally installed FlareSolverr binary"]
async fn live_managed_flaresolverr_cleans_orphans_and_starts() {
    let data_dir = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("apps")
        .join("server")
        .join("data");
    let anime_dir = data_dir.join("anime-engine");
    let mgr = crate::solver::ProMaSolverManager::new(
        data_dir,
        anime_dir,
        reqwest::Client::new(),
        reqwest::Client::new(),
    );
    assert!(
        mgr.find_installed_flaresolverr().is_some(),
        "FlareSolverr must be installed in apps/server/data/anime-engine/flaresolverr"
    );
    let url = mgr
        .ensure_managed_flaresolverr_running()
        .await
        .expect("FlareSolverr should clean orphaned processes and start cleanly");
    println!("Managed FlareSolverr started at {url}");
    let test_res = mgr
        .test_connection(Some("flaresolverr"), None)
        .await
        .expect("FlareSolverr /health check should pass");
    println!("test_connection result: {test_res}");
    assert_eq!(test_res["ok"], true);
    mgr.stop_managed_flaresolverr().await;
}
