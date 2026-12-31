//! Authentication, cryptography, SSRF protection, desktop access control, and extension trust.

pub mod auth;
pub mod crypto;
pub(crate) mod desktop_access;
pub(crate) mod extension_trust;
pub mod ssrf;
