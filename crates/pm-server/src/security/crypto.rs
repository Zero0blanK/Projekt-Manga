//! AES-256-GCM at-rest secret encryption (Node `tokenCrypto.ts` compatible) & password hashing.

use aes_gcm::{
    aead::{Aead, KeyInit},
    Aes256Gcm, Nonce,
};
use base64::Engine;
use hmac::Hmac;
use pbkdf2::pbkdf2;
use rand::{Rng, RngExt};
use sha2::{Digest, Sha256};
use std::path::Path;

const PBKDF2_ITERS: u32 = 100_000;

/// Encodes raw bytes (such as SHA-256 digests) as lowercase hexadecimal.
pub fn hex_lower(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

fn decode_hex_32(raw: &str) -> Option<[u8; 32]> {
    if raw.len() != 64 || !raw.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let bytes: Vec<u8> = (0..32)
        .map(|i| u8::from_str_radix(&raw[i * 2..i * 2 + 2], 16).ok())
        .collect::<Option<Vec<u8>>>()?;
    bytes.try_into().ok()
}

fn decode_raw_key(raw: &str) -> Option<[u8; 32]> {
    let trimmed = raw.trim().trim_matches('"').trim_matches('\'');
    if trimmed.is_empty() {
        return None;
    }
    if let Some(hex) = decode_hex_32(trimmed) {
        return Some(hex);
    }
    if let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(trimmed) {
        return bytes.try_into().ok();
    }
    None
}

fn read_dotenv_token_key(data_dir: &Path) -> Option<String> {
    let parent_env = data_dir.parent()?.join(".env");
    let raw = std::fs::read_to_string(parent_env).ok()?;
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if let Some((k, v)) = trimmed.split_once('=') {
            if k.trim() == "TOKEN_ENCRYPTION_KEY" {
                let val = v.trim().trim_matches('"').trim_matches('\'');
                if !val.is_empty() {
                    return Some(val.to_string());
                }
            }
        }
    }
    None
}

fn load_pm_secret_key(data_dir: &Path) -> Option<[u8; 32]> {
    let key_path = data_dir.join("pm-secret.key");
    let raw = std::fs::read_to_string(&key_path).ok()?;
    decode_raw_key(&raw)
}

fn write_secret_key_file(path: &Path, encoded: &str) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("Create secret key dir: {e}"))?;
    }
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(path)
            .map_err(|e| format!("Open secret key file: {e}"))?;
        f.write_all(encoded.as_bytes())
            .map_err(|e| format!("Write secret key file: {e}"))?;
    }
    #[cfg(not(unix))]
    {
        std::fs::write(path, encoded).map_err(|e| format!("Write secret key file: {e}"))?;
    }
    Ok(())
}

fn load_or_create_key(data_dir: &Path) -> Result<[u8; 32], String> {
    if let Ok(env_key) = std::env::var("TOKEN_ENCRYPTION_KEY") {
        let trimmed = env_key.trim();
        if !trimmed.is_empty() {
            if let Some(decoded) = decode_raw_key(trimmed) {
                return Ok(decoded);
            }
            let key: [u8; 32] = Sha256::digest(trimmed.as_bytes()).into();
            return Ok(key);
        }
    }
    if let Some(dotenv_key) = read_dotenv_token_key(data_dir) {
        if let Some(decoded) = decode_raw_key(&dotenv_key) {
            return Ok(decoded);
        }
    }
    if let Some(existing) = load_pm_secret_key(data_dir) {
        return Ok(existing);
    }
    let key: [u8; 32] = rand::rng().random();
    let encoded = base64::engine::general_purpose::STANDARD.encode(key);
    write_secret_key_file(&data_dir.join("pm-secret.key"), &encoded)?;
    Ok(key)
}

fn candidate_decryption_keys(data_dir: &Path) -> Result<Vec<[u8; 32]>, String> {
    let mut keys = Vec::new();
    let primary = load_or_create_key(data_dir)?;
    keys.push(primary);
    // Legacy fallback 1: older Rust builds SHA-256 hashed TOKEN_ENCRYPTION_KEY directly.
    if let Ok(env_key) = std::env::var("TOKEN_ENCRYPTION_KEY") {
        let trimmed = env_key.trim();
        if !trimmed.is_empty() {
            let legacy: [u8; 32] = Sha256::digest(trimmed.as_bytes()).into();
            if !keys.contains(&legacy) {
                keys.push(legacy);
            }
        }
    }
    // Legacy fallback 2: secrets written with pm-secret.key before sharing .env's TOKEN_ENCRYPTION_KEY.
    if let Some(file_key) = load_pm_secret_key(data_dir) {
        if !keys.contains(&file_key) {
            keys.push(file_key);
        }
    }
    Ok(keys)
}

/// Encrypts using Node `tokenCrypto.ts` compatible format: `iv_b64:authTag_b64:ciphertext_b64`.
pub fn encrypt_secret(data_dir: &Path, plaintext: &str) -> Result<String, String> {
    let key = load_or_create_key(data_dir)?;
    let cipher = Aes256Gcm::new_from_slice(&key).map_err(|e| format!("Cipher init: {e}"))?;
    let nonce_bytes: [u8; 12] = rand::rng().random();
    let nonce = Nonce::from(nonce_bytes);
    let ct_with_tag = cipher
        .encrypt(&nonce, plaintext.as_bytes())
        .map_err(|e| format!("Encrypt failed: {e}"))?;
    if ct_with_tag.len() < 16 {
        return Err("Ciphertext shorter than GCM tag".to_string());
    }
    let split = ct_with_tag.len() - 16;
    let ct = &ct_with_tag[..split];
    let tag = &ct_with_tag[split..];
    Ok(format!(
        "{}:{}:{}",
        base64::engine::general_purpose::STANDARD.encode(nonce_bytes),
        base64::engine::general_purpose::STANDARD.encode(tag),
        base64::engine::general_purpose::STANDARD.encode(ct),
    ))
}

fn try_decrypt_gcm(key: &[u8; 32], nonce_bytes: &[u8], ct_with_tag: &[u8]) -> Option<String> {
    let nonce_arr: [u8; 12] = nonce_bytes.try_into().ok()?;
    let nonce = Nonce::from(nonce_arr);
    let cipher = Aes256Gcm::new_from_slice(key).ok()?;
    let pt = cipher.decrypt(&nonce, ct_with_tag).ok()?;
    String::from_utf8(pt).ok()
}

/// Decrypts both Node `iv_b64:authTag_b64:ciphertext_b64` and legacy Rust `v1:<b64>` formats.
pub fn decrypt_secret(data_dir: &Path, ciphertext: &str) -> Result<String, String> {
    let keys = candidate_decryption_keys(data_dir)?;

    // Format 1: Node `iv_b64:authTag_b64:ciphertext_b64`
    if !ciphertext.starts_with("v1:") {
        let parts: Vec<&str> = ciphertext.split(':').collect();
        if parts.len() == 3 {
            let iv = base64::engine::general_purpose::STANDARD
                .decode(parts[0])
                .map_err(|e| format!("Decode iv: {e}"))?;
            let tag = base64::engine::general_purpose::STANDARD
                .decode(parts[1])
                .map_err(|e| format!("Decode tag: {e}"))?;
            let ct = base64::engine::general_purpose::STANDARD
                .decode(parts[2])
                .map_err(|e| format!("Decode ciphertext: {e}"))?;
            if iv.len() != 12 || tag.len() != 16 {
                return Err("Invalid GCM iv/tag length".to_string());
            }
            let mut combined = Vec::with_capacity(ct.len() + tag.len());
            combined.extend_from_slice(&ct);
            combined.extend_from_slice(&tag);
            for key in &keys {
                if let Some(pt) = try_decrypt_gcm(key, &iv, &combined) {
                    return Ok(pt);
                }
            }
            return Err("Secret could not be decrypted with current key".to_string());
        }
    }

    // Format 2: Legacy Rust `v1:<base64(nonce || ciphertext || tag)>`
    let raw = ciphertext.strip_prefix("v1:").unwrap_or(ciphertext);
    let combined = base64::engine::general_purpose::STANDARD
        .decode(raw)
        .map_err(|e| format!("Decode ciphertext: {e}"))?;
    if combined.len() < 28 {
        return Err("Ciphertext too short".to_string());
    }
    for key in &keys {
        if let Some(pt) = try_decrypt_gcm(key, &combined[..12], &combined[12..]) {
            return Ok(pt);
        }
    }
    Err("Secret could not be decrypted with current key".to_string())
}

pub fn hash_password(password: &str) -> String {
    let mut salt = [0u8; 16];
    rand::rng().fill_bytes(&mut salt);
    let mut out = [0u8; 32];
    let _ = pbkdf2::<Hmac<Sha256>>(password.as_bytes(), &salt, PBKDF2_ITERS, &mut out);
    format!(
        "pbkdf2${PBKDF2_ITERS}${}${}",
        base64::engine::general_purpose::STANDARD.encode(salt),
        base64::engine::general_purpose::STANDARD.encode(out)
    )
}

pub fn verify_password(password: &str, stored: &str) -> bool {
    // Support Node apps/server bcrypt hashes ($2a$, $2b$, $2y$) alongside Rust pbkdf2 hashes
    // so accounts created on either Web or Desktop sign in seamlessly on both.
    if stored.starts_with("$2a$") || stored.starts_with("$2b$") || stored.starts_with("$2y$") {
        return bcrypt::verify(password, stored).unwrap_or(false);
    }
    let parts: Vec<&str> = stored.split('$').collect();
    if parts.len() != 4 || parts[0] != "pbkdf2" {
        return false;
    }
    let Ok(iters) = parts[1].parse::<u32>() else {
        return false;
    };
    let Ok(salt) = base64::engine::general_purpose::STANDARD.decode(parts[2]) else {
        return false;
    };
    let Ok(expected) = base64::engine::general_purpose::STANDARD.decode(parts[3]) else {
        return false;
    };
    if salt.is_empty() || expected.is_empty() {
        return false;
    }
    let mut actual = vec![0u8; expected.len()];
    let _ = pbkdf2::<Hmac<Sha256>>(password.as_bytes(), &salt, iters.clamp(1000, 1_000_000), &mut actual);
    constant_time_eq(&actual, &expected)
}

/// Verifies an Ed25519 signature (base64 or base64url) against a PEM-encoded SPKI Ed25519 public key.
pub fn verify_ed25519_spki_pem(pem: &str, message: &[u8], signature_b64: &str) -> Result<(), String> {
    const ED25519_SPKI_PREFIX: &[u8] = &[
        0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
    ];
    let body: String = pem
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with("-----"))
        .collect();
    let der = base64::engine::general_purpose::STANDARD
        .decode(body.as_bytes())
        .map_err(|_| "Invalid Ed25519 public key PEM".to_string())?;
    let raw_key = der
        .strip_prefix(ED25519_SPKI_PREFIX)
        .filter(|b| b.len() == 32)
        .ok_or_else(|| "Expected Ed25519 SPKI public key".to_string())?;
    let sig_trimmed = signature_b64.trim();
    let sig = base64::engine::general_purpose::STANDARD
        .decode(sig_trimmed)
        .or_else(|_| base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(sig_trimmed))
        .or_else(|_| base64::engine::general_purpose::URL_SAFE.decode(sig_trimmed))
        .map_err(|_| "Invalid Ed25519 signature encoding".to_string())?;
    ring::signature::UnparsedPublicKey::new(&ring::signature::ED25519, raw_key)
        .verify(message, &sig)
        .map_err(|_| "Invalid release signature".to_string())
}

pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

#[cfg(test)]
mod tests {
    use super::*;
    use ring::rand::SystemRandom;
    use ring::signature::{Ed25519KeyPair, KeyPair};

    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("pm-crypto-{tag}-{}", crate::db::new_id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn gcm_round_trip_and_tamper_rejection() {
        let dir = temp_dir("gcm");
        let ct = encrypt_secret(&dir, "super-secret-token").expect("encrypt");
        assert_eq!(ct.split(':').count(), 3);
        assert_eq!(decrypt_secret(&dir, &ct).expect("decrypt"), "super-secret-token");

        // Flip a byte in ciphertext / tag -> must fail authentication.
        let mut parts: Vec<String> = ct.split(':').map(ToString::to_string).collect();
        let mut raw_ct = base64::engine::general_purpose::STANDARD
            .decode(&parts[2])
            .unwrap();
        raw_ct[0] ^= 0xff;
        parts[2] = base64::engine::general_purpose::STANDARD.encode(raw_ct);
        let tampered = parts.join(":");
        assert!(decrypt_secret(&dir, &tampered).is_err());

        // Short/malformed payloads rejected cleanly.
        assert!(decrypt_secret(&dir, "v1:AAAA").is_err());
        assert!(decrypt_secret(&dir, "a:b:c").is_err());

        // Different data dir with different key cannot decrypt.
        let other = temp_dir("other");
        assert!(decrypt_secret(&other, &ct).is_err());

        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&other);
    }

    #[test]
    fn password_verification_rejects_empty_salt_or_hash_and_mismatches() {
        let hashed = hash_password("correct-horse-battery");
        assert!(verify_password("correct-horse-battery", &hashed));
        assert!(!verify_password("wrong-password", &hashed));
        // Empty salt / hash fields must never verify as true (constant_time_eq(&[], &[]) trap).
        assert!(!verify_password("anything", "pbkdf2$100000$$"));
        assert!(!verify_password("anything", "pbkdf2$100000$AAAA$"));
        assert!(!verify_password("anything", "pbkdf2$notanumber$AAAA$BBBB"));
        assert!(!verify_password("anything", "plaintext"));
        assert!(!constant_time_eq(b"abc", b"abcd"));
        assert!(constant_time_eq(b"abc", b"abc"));
    }

    #[test]
    fn ed25519_spki_pem_verifies_valid_signatures_and_rejects_tampering() {
        let rng = SystemRandom::new();
        let pkcs8 = Ed25519KeyPair::generate_pkcs8(&rng).unwrap();
        let key_pair = Ed25519KeyPair::from_pkcs8(pkcs8.as_ref()).unwrap();

        let mut spki = vec![
            0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
        ];
        spki.extend_from_slice(key_pair.public_key().as_ref());
        let pem = format!(
            "-----BEGIN PUBLIC KEY-----\n{}\n-----END PUBLIC KEY-----\n",
            base64::engine::general_purpose::STANDARD.encode(&spki)
        );

        let message = b"deadbeef *Projekt-Manga-Setup.exe\n";
        let sig = key_pair.sign(message);
        let sig_std = base64::engine::general_purpose::STANDARD.encode(sig.as_ref());
        let sig_url = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(sig.as_ref());

        assert!(verify_ed25519_spki_pem(&pem, message, &sig_std).is_ok());
        assert!(verify_ed25519_spki_pem(&pem, message, &sig_url).is_ok());
        assert!(verify_ed25519_spki_pem(&pem, b"tampered", &sig_std).is_err());
        assert!(verify_ed25519_spki_pem("not-a-pem", message, &sig_std).is_err());
        assert!(verify_ed25519_spki_pem(&pem, message, "!!!invalid-b64!!!").is_err());
    }
}
