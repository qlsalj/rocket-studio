pub mod cloudflare;
pub mod mcp;
pub mod mcp_clients;
pub mod mihomo;
pub mod net;
pub mod projects;
pub mod publish;
pub mod rulesets;
pub mod secrets;
pub mod subscription;
pub mod updates;

/// Constant-time byte slice equality check for bearer tokens and secret URL paths.
pub(crate) fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}
