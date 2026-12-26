//! Hosted and desktop share the v1 signed extension listing envelope.

use base64::{engine::general_purpose, Engine};
use ring::signature::{UnparsedPublicKey, ED25519};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use url::Url;

pub(crate) const UNSIGNED_REPOSITORY: &str = "Unsigned repository";
const TRUST_KEYS_ENV: &str = "EXTENSION_REPOSITORY_TRUST_KEYS";
// RFC 8410 SubjectPublicKeyInfo prefix for a 32-byte Ed25519 public key.
const ED25519_SPKI: &[u8] = &[
    0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
];

type Keys = HashMap<String, [u8; 32]>;
pub(crate) struct ExtensionTrust(Option<Keys>);

#[derive(Deserialize)]
struct KeyConfig {
    key_id: String,
    public_key: String,
}

#[derive(Deserialize, Serialize)]
struct Bundle {
    sha256: String,
    size: usize,
}

#[derive(Deserialize, Serialize)]
struct SignedSource {
    source_key: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    family_key: Option<String>,
    name: String,
    lang: String,
    version: String,
    entry_url: String,
    base_url: String,
    allowed_hosts: Vec<String>,
    #[serde(rename = "isNSFW")]
    is_nsfw: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    content_rating: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    homepage: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    icon_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    api_version: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    version_code: Option<i64>,
    bundle: Bundle,
    #[serde(skip_serializing_if = "Option::is_none")]
    expires_at: Option<String>,
}

#[derive(Serialize)]
struct Envelope<'a> {
    format: &'static str,
    repository_url: &'a str,
    source: &'a SignedSource,
}

fn repo_key(raw: &str) -> Result<String, String> {
    let mut url = Url::parse(raw).map_err(|_| "Invalid trusted repository URL")?;
    url.set_fragment(None);
    Ok(url.as_str().trim_end_matches('/').to_string())
}

impl ExtensionTrust {
    pub(crate) fn load(repository_url: &str, acknowledge_unsigned: bool) -> Result<Self, String> {
        let raw = match std::env::var(TRUST_KEYS_ENV) {
            Ok(value) => value,
            Err(std::env::VarError::NotPresent) => "{}".into(),
            Err(_) => return Err(format!("{TRUST_KEYS_ENV} must be valid UTF-8 JSON")),
        };
        Self::from_config(&raw, repository_url, acknowledge_unsigned)
    }

    fn from_config(
        raw: &str,
        repository_url: &str,
        acknowledge_unsigned: bool,
    ) -> Result<Self, String> {
        let entries: HashMap<String, Vec<KeyConfig>> = serde_json::from_str(raw)
            .map_err(|_| format!("{TRUST_KEYS_ENV} must map repository URLs to public keys"))?;
        let mut configured = HashMap::new();
        for (url, entries) in entries {
            let canonical = repo_key(&url)?;
            let mut keys = HashMap::new();
            for key in entries {
                let der = general_purpose::STANDARD
                    .decode(&key.public_key)
                    .map_err(|_| "Invalid trusted signing key encoding")?;
                let raw_key = der
                    .strip_prefix(ED25519_SPKI)
                    .and_then(|bytes| <[u8; 32]>::try_from(bytes).ok())
                    .ok_or("Expected an Ed25519 SPKI public key")?;
                if key.key_id.is_empty()
                    || key.key_id.len() > 100
                    || keys.insert(key.key_id, raw_key).is_some()
                {
                    return Err("Invalid or duplicate trusted signing key ID".into());
                }
            }
            if keys.is_empty() || configured.insert(canonical, keys).is_some() {
                return Err("Trusted repository configuration is empty or ambiguous".into());
            }
        }
        let keys = configured.remove(&repo_key(repository_url)?);
        if keys.is_none() && !acknowledge_unsigned {
            return Err(format!(
                "{UNSIGNED_REPOSITORY}: confirm to run code from this source."
            ));
        }
        Ok(Self(keys))
    }

    /// Return the verified metadata used for installation, excluding unsigned legacy aliases.
    pub(crate) fn verify(
        &self,
        repository_url: &str,
        source_key: &str,
        entry: Value,
    ) -> Result<Value, String> {
        let Some(keys) = self.0.as_ref() else {
            return Ok(entry);
        };
        let signature = entry
            .get("signature")
            .ok_or("The trusted repository did not sign this source")?;
        if signature["algorithm"].as_str() != Some("ed25519") {
            return Err("The trusted repository must use Ed25519".into());
        }
        let key = signature["key_id"]
            .as_str()
            .and_then(|id| keys.get(id))
            .ok_or("The repository signing key is not trusted or has been revoked")?;
        let value = signature["value"]
            .as_str()
            .ok_or("Missing extension signature")?;
        let signature = general_purpose::URL_SAFE_NO_PAD
            .decode(value)
            .map_err(|_| "Invalid extension signature")?;
        let mut source: SignedSource =
            serde_json::from_value(entry).map_err(|_| "Invalid trusted extension listing")?;
        if source.source_key != source_key
            || source.bundle.size == 0
            || source.bundle.size > 10 * 1024 * 1024
        {
            return Err("Invalid source identity or signed bundle size".into());
        }
        source.name = source.name.trim().to_string();
        source.lang = source.lang.trim().to_string();
        source.version = source.version.trim().to_string();
        source.entry_url = source.entry_url.trim().to_string();
        source.base_url = source.base_url.trim().to_string();
        source
            .allowed_hosts
            .iter_mut()
            .for_each(|host| *host = host.trim().to_ascii_lowercase());
        for field in [
            &mut source.description,
            &mut source.homepage,
            &mut source.icon_url,
        ] {
            if let Some(value) = field.as_mut() {
                *value = value.trim().to_string();
            }
        }
        let payload = serde_json::to_vec(&Envelope {
            format: "projekt-manga-extension-signature-v1",
            repository_url,
            source: &source,
        })
        .map_err(|_| "Could not encode the signed listing")?;
        UnparsedPublicKey::new(&ED25519, key)
            .verify(&payload, &signature)
            .map_err(|_| "Invalid extension signature")?;
        if let Some(expiry) = &source.expires_at {
            let expiry = chrono::DateTime::parse_from_rfc3339(expiry)
                .map_err(|_| "Invalid extension signature expiration")?;
            if expiry <= chrono::Utc::now() {
                return Err("The signed extension listing has expired".into());
            }
        }
        serde_json::to_value(source)
            .map_err(|_| "Could not encode verified extension listing".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ring::{
        rand::SystemRandom,
        signature::{Ed25519KeyPair, KeyPair},
    };
    use serde_json::json;

    const REPO: &str = "https://fixture.example/index.json";

    #[test]
    fn trusted_listing_uses_hosted_field_order_and_rejects_changes() {
        let signed_text = concat!(
            r#"{"format":"projekt-manga-extension-signature-v1","repository_url":"https://fixture.example/index.json","source":{"source_key":"fixture","name":"Fixture","lang":"en","version":"1.0.0","entry_url":"https://fixture.example/source.js","base_url":"https://fixture.example","allowed_hosts":["fixture.example"],"isNSFW":false,"bundle":{"sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","size":21}}}"#
        );
        let random = SystemRandom::new();
        let pkcs8 = Ed25519KeyPair::generate_pkcs8(&random).unwrap();
        let key = Ed25519KeyPair::from_pkcs8(pkcs8.as_ref()).unwrap();
        let der = [ED25519_SPKI, key.public_key().as_ref()].concat();
        let config = json!({ (REPO): [{"key_id": "fixture", "public_key": general_purpose::STANDARD.encode(der)}] });
        let trust = ExtensionTrust::from_config(&config.to_string(), REPO, true).unwrap();
        let mut source = serde_json::from_str::<Value>(signed_text).unwrap()["source"].clone();
        source["signature"] = json!({
            "algorithm": "ed25519",
            "key_id": "fixture",
            "value": general_purpose::URL_SAFE_NO_PAD.encode(key.sign(signed_text.as_bytes()).as_ref()),
        });
        source["is_nsfw"] = json!(true); // Unverified legacy aliases never reach the installer.
        let verified = trust.verify(REPO, "fixture", source.clone()).unwrap();
        assert_eq!(verified["isNSFW"], false);
        assert!(verified.get("is_nsfw").is_none());
        source["bundle"]["size"] = json!(22);
        assert!(trust.verify(REPO, "fixture", source).is_err());
        assert!(ExtensionTrust::from_config("{}", REPO, false).is_err());
        assert!(ExtensionTrust::from_config("{}", REPO, true).is_ok());
        assert!(ExtensionTrust::from_config("broken", REPO, true).is_err());
    }
}
