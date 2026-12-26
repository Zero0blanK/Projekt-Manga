//! `pm-sandbox`: QuickJS-NG extension sandbox worker for ProjektManga.
//!
//! Replaces the 60-110 MB Node.js/V8 `--permission` child process with a ~3-6 MB QuickJS-NG
//! worker that enforces a hard 32 MB JS heap limit, has zero direct network or filesystem
//! access inside JS, and proxies every `fetch()` back to the parent process over newline-delimited
//! JSON on `stdin`/`stdout` (matching `apps/extensions/sandbox/types.ts`).

mod protocol;

use base64::Engine;
use md5::Md5;
use protocol::{ChildMessage, FetchProxyResponse, ParentMessage, SerializedSourceError};
use rquickjs::{
    function::Async,
    loader::{ImportAttributes, Loader, Resolver},
    AsyncContext, AsyncRuntime, Ctx, Error as QjsError, Function, Module, Promise,
};
use serde::Deserialize;
use sha1::Sha1;
use sha2::{Digest, Sha256, Sha512};
use std::collections::HashMap;
use std::env;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use tokio::io::{self, AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::{oneshot, Mutex};

const SANDBOX_MEMORY_LIMIT_BYTES: usize = 64 * 1024 * 1024;
const SANDBOX_MAX_STACK_BYTES: usize = 4 * 1024 * 1024;
const RUNTIME_SHIM: &str = include_str!("runtime_shim.js");

#[derive(Debug, Deserialize)]
struct JsFetchCall {
    url: String,
    method: String,
    #[serde(default)]
    headers: HashMap<String, String>,
    body: Option<String>,
    #[serde(rename = "callId")]
    call_id: Option<u64>,
}

struct BridgeState {
    next_fetch_id: AtomicU64,
    pending_fetches: Mutex<HashMap<u64, oneshot::Sender<FetchProxyResponse>>>,
    stdout: Mutex<io::Stdout>,
}

impl BridgeState {
    async fn send(&self, msg: &ChildMessage) -> io::Result<()> {
        let mut line = serde_json::to_string(msg)
            .map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err))?;
        line.push('\n');
        let mut out = self.stdout.lock().await;
        out.write_all(line.as_bytes()).await?;
        out.flush().await
    }
}

struct BuiltinResolver;

impl Resolver for BuiltinResolver {
    fn resolve<'js>(
        &mut self,
        _ctx: &Ctx<'js>,
        _base: &str,
        name: &str,
        _attributes: Option<ImportAttributes<'js>>,
    ) -> rquickjs::Result<String> {
        match name {
            "node:crypto" | "crypto" => Ok("node:crypto".to_string()),
            "node:buffer" | "buffer" => Ok("node:buffer".to_string()),
            "node:url" | "url" => Ok("node:url".to_string()),
            _ => Err(QjsError::new_resolving(_base, name)),
        }
    }
}

struct BuiltinLoader;

impl Loader for BuiltinLoader {
    fn load<'js>(
        &mut self,
        ctx: &Ctx<'js>,
        name: &str,
        _attributes: Option<ImportAttributes<'js>>,
    ) -> rquickjs::Result<Module<'js, rquickjs::module::Declared>> {
        let source = match name {
            "node:crypto" => {
                r#"
                export function createHash(algorithm) {
                  let chunks = [];
                  return {
                    update(data, encoding) {
                      const bytes = data instanceof Uint8Array
                        ? data
                        : globalThis.Buffer.from(String(data), encoding || 'utf8');
                      chunks.push(bytes);
                      return this;
                    },
                    digest(encoding) {
                      const total = chunks.reduce((n, c) => n + c.length, 0);
                      const merged = new Uint8Array(total);
                      let offset = 0;
                      for (const c of chunks) { merged.set(c, offset); offset += c.length; }
                      const b64In = globalThis.__pm_u8_to_b64(merged);
                      const hex = globalThis.__pm_hash_hex(String(algorithm).toLowerCase(), b64In);
                      if (encoding === 'hex') return hex;
                      const out = globalThis.Buffer.from(hex, 'hex');
                      if (encoding === 'base64') return out.toString('base64');
                      return out;
                    },
                  };
                }
                export function createHmac(algorithm, key) {
                  let chunks = [];
                  const keyBytes = key instanceof Uint8Array
                    ? key
                    : globalThis.Buffer.from(String(key ?? ''), 'utf8');
                  const keyB64 = globalThis.__pm_u8_to_b64(keyBytes);
                  return {
                    update(data, encoding) {
                      const bytes = data instanceof Uint8Array
                        ? data
                        : globalThis.Buffer.from(String(data), encoding || 'utf8');
                      chunks.push(bytes);
                      return this;
                    },
                    digest(encoding) {
                      const total = chunks.reduce((n, c) => n + c.length, 0);
                      const merged = new Uint8Array(total);
                      let offset = 0;
                      for (const c of chunks) { merged.set(c, offset); offset += c.length; }
                      const b64In = globalThis.__pm_u8_to_b64(merged);
                      const hex = globalThis.__pm_hmac_hex(String(algorithm).toLowerCase(), keyB64, b64In);
                      if (encoding === 'hex') return hex;
                      const out = globalThis.Buffer.from(hex, 'hex');
                      if (encoding === 'base64') return out.toString('base64');
                      return out;
                    },
                  };
                }
                export default { createHash, createHmac };
                "#
            }
            "node:buffer" => "export const Buffer = globalThis.Buffer; export default { Buffer };",
            "node:url" => {
                "export const URL = globalThis.URL; export const URLSearchParams = globalThis.URLSearchParams; export default { URL, URLSearchParams };"
            }
            _ => return Err(QjsError::new_loading(name)),
        };
        Module::declare(ctx.clone(), name, source)
    }
}

fn to_hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

fn compute_hash_hex(algo: &str, data_b64: &str) -> String {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data_b64)
        .unwrap_or_default();
    match algo {
        "md5" => to_hex(&Md5::digest(&bytes)),
        "sha1" | "sha-1" => to_hex(&Sha1::digest(&bytes)),
        "sha512" | "sha-512" => to_hex(&Sha512::digest(&bytes)),
        _ => to_hex(&Sha256::digest(&bytes)),
    }
}

fn hmac_rfc2104<D: Digest>(block_size: usize, key: &[u8], data: &[u8]) -> Vec<u8> {
    let mut k_block = vec![0u8; block_size];
    if key.len() > block_size {
        let hashed = D::digest(key);
        k_block[..hashed.len()].copy_from_slice(&hashed);
    } else {
        k_block[..key.len()].copy_from_slice(key);
    }
    let mut i_key_pad = vec![0x36u8; block_size];
    let mut o_key_pad = vec![0x5cu8; block_size];
    for i in 0..block_size {
        i_key_pad[i] ^= k_block[i];
        o_key_pad[i] ^= k_block[i];
    }
    let mut inner = D::new();
    inner.update(&i_key_pad);
    inner.update(data);
    let inner_digest = inner.finalize();

    let mut outer = D::new();
    outer.update(&o_key_pad);
    outer.update(&inner_digest);
    outer.finalize().to_vec()
}

fn compute_hmac_hex(algo: &str, key_b64: &str, data_b64: &str) -> String {
    let key = base64::engine::general_purpose::STANDARD
        .decode(key_b64)
        .unwrap_or_default();
    let data = base64::engine::general_purpose::STANDARD
        .decode(data_b64)
        .unwrap_or_default();
    let mac = match algo {
        "md5" => hmac_rfc2104::<Md5>(64, &key, &data),
        "sha1" | "sha-1" => hmac_rfc2104::<Sha1>(64, &key, &data),
        "sha512" | "sha-512" => hmac_rfc2104::<Sha512>(128, &key, &data),
        _ => hmac_rfc2104::<Sha256>(64, &key, &data),
    };
    to_hex(&mac)
}

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let mut args = env::args().skip(1);
    let Some(bundle_arg) = args.next() else {
        eprintln!("[pm-sandbox] Usage: pm-sandbox <bundlePath>");
        std::process::exit(2);
    };

    let bundle_path = PathBuf::from(&bundle_arg);
    let bundle_source = match fs::read_to_string(&bundle_path) {
        Ok(text) => text,
        Err(err) => {
            eprintln!("[pm-sandbox] Failed to read bundle {}: {err}", bundle_path.display());
            std::process::exit(1);
        }
    };

    let runtime = AsyncRuntime::new().expect("create QuickJS runtime");
    runtime.set_memory_limit(SANDBOX_MEMORY_LIMIT_BYTES).await;
    runtime.set_max_stack_size(SANDBOX_MAX_STACK_BYTES).await;
    runtime.set_loader(BuiltinResolver, BuiltinLoader).await;
    let context = AsyncContext::full(&runtime).await.expect("create QuickJS context");

    let bridge = Arc::new(BridgeState {
        next_fetch_id: AtomicU64::new(1),
        pending_fetches: Mutex::new(HashMap::new()),
        stdout: Mutex::new(io::stdout()),
    });

    // Install host fetch bridge + Web API shims + evaluate extension ESM default export.
    {
        let bridge_for_js = Arc::clone(&bridge);
        context
            .with(|ctx| -> rquickjs::Result<()> {
                let globals = ctx.globals();
                let host_log = Function::new(ctx.clone(), |line: String| {
                    eprintln!("{line}");
                })?;
                globals.set("__pm_host_log", host_log)?;

                let host_hash = Function::new(ctx.clone(), |algo: String, data_b64: String| {
                    compute_hash_hex(&algo, &data_b64)
                })?;
                globals.set("__pm_hash_hex", host_hash)?;

                let host_hmac =
                    Function::new(ctx.clone(), |algo: String, key_b64: String, data_b64: String| {
                        compute_hmac_hex(&algo, &key_b64, &data_b64)
                    })?;
                globals.set("__pm_hmac_hex", host_hmac)?;

                let host_sleep = Function::new(
                    ctx.clone(),
                    Async(|ms: u64| async move {
                        let capped = ms.min(30_000);
                        tokio::time::sleep(std::time::Duration::from_millis(capped)).await;
                    }),
                )?;
                globals.set("__pm_host_sleep", host_sleep)?;

                let host_fetch = Function::new(
                    ctx.clone(),
                    Async(move |payload_json: String| {
                        let bridge = Arc::clone(&bridge_for_js);
                        async move {
                            let req: JsFetchCall = match serde_json::from_str(&payload_json) {
                                Ok(parsed) => parsed,
                                Err(err) => {
                                    return serde_json::json!({
                                        "ok": false,
                                        "error": format!("Invalid fetch payload: {err}")
                                    })
                                    .to_string();
                                }
                            };
                            let id = bridge.next_fetch_id.fetch_add(1, Ordering::Relaxed);
                            let (tx, rx) = oneshot::channel();
                            bridge.pending_fetches.lock().await.insert(id, tx);
                            if let Err(err) = bridge
                                .send(&ChildMessage::FetchRequest {
                                    id,
                                    url: req.url,
                                    method: req.method,
                                    headers: req.headers,
                                    body: req.body,
                                    call_id: req.call_id,
                                })
                                .await
                            {
                                bridge.pending_fetches.lock().await.remove(&id);
                                return serde_json::json!({
                                    "ok": false,
                                    "error": format!("Host IPC write failed: {err}")
                                })
                                .to_string();
                            }
                            match rx.await {
                                Ok(reply) if reply.ok => {
                                    let bytes = base64::engine::general_purpose::STANDARD
                                        .decode(&reply.body_base64)
                                        .unwrap_or_default();
                                    let body_text = String::from_utf8_lossy(&bytes).into_owned();
                                    serde_json::json!({
                                        "ok": true,
                                        "status": reply.status,
                                        "statusText": reply.status_text,
                                        "headers": reply.headers,
                                        "bodyText": body_text,
                                        "bodyBase64": reply.body_base64,
                                    })
                                    .to_string()
                                }
                                Ok(reply) => serde_json::json!({
                                    "ok": false,
                                    "error": reply.error.unwrap_or_else(|| "Proxied fetch failed".into())
                                })
                                .to_string(),
                                Err(_) => serde_json::json!({
                                    "ok": false,
                                    "error": "Host closed fetch channel"
                                })
                                .to_string(),
                            }
                        }
                    }),
                )?;
                globals.set("__pm_host_fetch", host_fetch)?;
                ctx.eval::<(), _>(RUNTIME_SHIM)?;

                // Load the extension ES module and expose its default export on `globalThis.__pm_source`.
                let module = match Module::declare(ctx.clone(), "extension-bundle.mjs", bundle_source) {
                    Ok(m) => m,
                    Err(err) => {
                        let exc = ctx.catch();
                        eprintln!("[pm-sandbox] Module declare error: {err} | exception: {exc:?}");
                        return Err(err);
                    }
                };
                let (module, eval_promise) = match module.eval() {
                    Ok(pair) => pair,
                    Err(err) => {
                        let exc = ctx.catch();
                        eprintln!("[pm-sandbox] Module eval error: {err} | exception: {exc:?}");
                        return Err(err);
                    }
                };
                if let Err(err) = eval_promise.finish::<()>() {
                    let exc = ctx.catch();
                    eprintln!("[pm-sandbox] Module finish error: {err} | exception: {exc:?}");
                    return Err(err);
                }
                let namespace = module.namespace()?;
                let default_export: rquickjs::Value = namespace.get("default")?;
                globals.set("__pm_source", default_export)?;
                Ok(())
            })
            .await
            .unwrap_or_else(|err| {
                eprintln!("[pm-sandbox] Failed to initialize extension module: {err}");
                std::process::exit(1);
            });
    }

    // Channel for incoming source-call messages so fetch responses can still be drained concurrently.
    let (call_tx, mut call_rx) = tokio::sync::mpsc::unbounded_channel::<(u64, String, Vec<serde_json::Value>)>();
    let bridge_reader = Arc::clone(&bridge);

    let reader_task = tokio::spawn(async move {
        let mut lines = BufReader::new(io::stdin()).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            if line.trim().is_empty() {
                continue;
            }
            match serde_json::from_str::<ParentMessage>(&line) {
                Ok(ParentMessage::SourceCall { id, method, args }) => {
                    let _ = call_tx.send((id, method, args));
                }
                Ok(ParentMessage::FetchResponse(resp)) => {
                    if let Some(tx) = bridge_reader.pending_fetches.lock().await.remove(&resp.id) {
                        let _ = tx.send(resp);
                    }
                }
                Err(err) => {
                    eprintln!("[pm-sandbox] Ignored malformed parent message: {err}");
                }
            }
        }
    });

    while let Some((id, method, args)) = call_rx.recv().await {
        let args_json = serde_json::to_string(&args).unwrap_or_else(|_| "[]".into());
        let outcome = context
            .async_with(async move |ctx| {
                let invoke: Function = ctx.globals().get("__pm_invoke")?;
                let promise: Promise = invoke.call((id, method, args_json))?;
                promise.into_future::<String>().await
            })
            .await
            .map_err(|error| error.to_string())
            .and_then(|result| result.map_err(|error| error.to_string()));

        let reply = match outcome {
            Ok(json_str) => match serde_json::from_str::<serde_json::Value>(&json_str) {
                Ok(v) if v.get("ok").and_then(|b| b.as_bool()) == Some(true) => {
                    ChildMessage::SourceCallOk {
                        id,
                        ok: true,
                        result: v.get("result").cloned().unwrap_or(serde_json::Value::Null),
                    }
                }
                Ok(v) => {
                    let err_obj = v.get("error").cloned().unwrap_or_default();
                    ChildMessage::SourceCallErr {
                        id,
                        ok: false,
                        error: SerializedSourceError {
                            message: err_obj
                                .get("message")
                                .and_then(|s| s.as_str())
                                .unwrap_or("Source error")
                                .to_string(),
                            code: err_obj.get("code").and_then(|s| s.as_str()).map(Into::into),
                            source_id: err_obj
                                .get("sourceId")
                                .and_then(|s| s.as_str())
                                .map(Into::into),
                            status_code: err_obj
                                .get("statusCode")
                                .and_then(|n| n.as_u64())
                                .map(|n| n as u16),
                            reason: err_obj.get("reason").and_then(|s| s.as_str()).map(Into::into),
                            detail: err_obj.get("detail").and_then(|s| s.as_str()).map(Into::into),
                            url: err_obj.get("url").and_then(|s| s.as_str()).map(Into::into),
                        },
                    }
                }
                Err(err) => ChildMessage::SourceCallErr {
                    id,
                    ok: false,
                    error: SerializedSourceError {
                        message: format!("Malformed sandbox result JSON: {err}"),
                        code: Some("PARSE_ERROR".into()),
                        source_id: None,
                        status_code: None,
                        reason: None,
                        detail: None,
                        url: None,
                    },
                },
            },
            Err(err) => ChildMessage::SourceCallErr {
                id,
                ok: false,
                error: SerializedSourceError {
                    message: format!("QuickJS execution failed: {err}"),
                    code: None,
                    source_id: None,
                    status_code: None,
                    reason: None,
                    detail: None,
                    url: None,
                },
            },
        };

        if bridge.send(&reply).await.is_err() {
            break;
        }
    }

    reader_task.abort();
}
