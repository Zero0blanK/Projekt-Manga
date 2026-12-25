//! Plain-JSON newline-delimited IPC contract matching `apps/extensions/sandbox/types.ts`.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;

#[derive(Debug, Deserialize)]
#[serde(tag = "kind")]
pub enum ParentMessage {
    #[serde(rename = "source-call")]
    SourceCall {
        id: u64,
        method: String,
        #[serde(default)]
        args: Vec<Value>,
    },
    #[serde(rename = "fetch")]
    FetchResponse(FetchProxyResponse),
}

#[derive(Debug, Deserialize)]
pub struct FetchProxyResponse {
    pub id: u64,
    pub ok: bool,
    #[serde(default)]
    pub status: u16,
    #[serde(default, rename = "statusText")]
    pub status_text: String,
    #[serde(default)]
    pub headers: HashMap<String, String>,
    #[serde(default, rename = "bodyBase64")]
    pub body_base64: String,
    #[serde(default)]
    pub error: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct SerializedSourceError {
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", rename = "sourceId")]
    pub source_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", rename = "statusCode")]
    pub status_code: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(tag = "kind")]
pub enum ChildMessage {
    #[serde(rename = "source-call")]
    SourceCallOk { id: u64, ok: bool, result: Value },
    #[serde(rename = "source-call")]
    SourceCallErr {
        id: u64,
        ok: bool,
        error: SerializedSourceError,
    },
    #[serde(rename = "fetch")]
    FetchRequest {
        id: u64,
        url: String,
        method: String,
        headers: HashMap<String, String>,
        body: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none", rename = "callId")]
        call_id: Option<u64>,
    },
    #[allow(dead_code)]
    #[serde(rename = "fetch-abort")]
    FetchAbort { id: u64 },
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn deserializes_source_call_with_and_without_args() {
        let with_args: ParentMessage = serde_json::from_str(
            r#"{"kind":"source-call","id":7,"method":"fetchManga","args":["popular",{"limit":10}]}"#,
        )
        .expect("valid source-call");
        match with_args {
            ParentMessage::SourceCall { id, method, args } => {
                assert_eq!(id, 7);
                assert_eq!(method, "fetchManga");
                assert_eq!(args.len(), 2);
            }
            _ => panic!("expected SourceCall"),
        }

        let no_args: ParentMessage =
            serde_json::from_str(r#"{"kind":"source-call","id":8,"method":"getCapabilities"}"#)
                .expect("default empty args");
        match no_args {
            ParentMessage::SourceCall { id, method, args } => {
                assert_eq!(id, 8);
                assert_eq!(method, "getCapabilities");
                assert!(args.is_empty());
            }
            _ => panic!("expected SourceCall"),
        }
    }

    #[test]
    fn deserializes_fetch_response_and_rejects_unknown_kind() {
        let resp: ParentMessage = serde_json::from_str(
            r#"{"kind":"fetch","id":3,"ok":true,"status":200,"statusText":"OK","headers":{"content-type":"text/plain"},"bodyBase64":"aGk="}"#,
        )
        .expect("valid fetch response");
        match resp {
            ParentMessage::FetchResponse(r) => {
                assert_eq!(r.id, 3);
                assert!(r.ok);
                assert_eq!(r.status, 200);
                assert_eq!(r.status_text, "OK");
                assert_eq!(r.headers.get("content-type").map(String::as_str), Some("text/plain"));
                assert_eq!(r.body_base64, "aGk=");
                assert!(r.error.is_none());
            }
            _ => panic!("expected FetchResponse"),
        }

        let unknown: Result<ParentMessage, _> =
            serde_json::from_str(r#"{"kind":"eval","id":1}"#);
        assert!(unknown.is_err());

        let malformed: Result<ParentMessage, _> = serde_json::from_str("{not json");
        assert!(malformed.is_err());
    }

    #[test]
    fn serializes_child_messages_matching_ipc_schema() {
        let err_msg = ChildMessage::SourceCallErr {
            id: 4,
            ok: false,
            error: SerializedSourceError {
                message: "Timed out".into(),
                code: Some("TIMEOUT".into()),
                source_id: None,
                status_code: Some(504),
                reason: None,
                detail: None,
                url: None,
            },
        };
        let v: Value = serde_json::to_value(&err_msg).unwrap();
        assert_eq!(
            v,
            json!({
                "kind": "source-call",
                "id": 4,
                "ok": false,
                "error": {
                    "message": "Timed out",
                    "code": "TIMEOUT",
                    "statusCode": 504
                }
            })
        );

        let fetch_req = ChildMessage::FetchRequest {
            id: 9,
            url: "https://example.test/api".into(),
            method: "GET".into(),
            headers: HashMap::new(),
            body: None,
            call_id: Some(4),
        };
        let fv: Value = serde_json::to_value(&fetch_req).unwrap();
        assert_eq!(fv["kind"], "fetch");
        assert_eq!(fv["callId"], 4);

        let abort = serde_json::to_value(ChildMessage::FetchAbort { id: 9 }).unwrap();
        assert_eq!(abort, json!({ "kind": "fetch-abort", "id": 9 }));
    }
}
