//! Routing and file rules: which URLs exist, which file names may be opened, ETags, and Range parsing.

use crate::config::Config;
use std::path::PathBuf;
use std::time::UNIX_EPOCH;

pub const UPDATES_PREFIX: &str = "/infraon-assistant/updates/";
pub const DOWNLOADS_PREFIX: &str = "/infraon-assistant/downloads/";

/// How a file is served.
#[derive(Debug, PartialEq, Clone, Copy)]
pub struct Kind {
    pub content_type: &'static str,
    pub cache_control: &'static str,
    pub attachment: bool,
}

#[derive(Debug, PartialEq)]
pub enum Route {
    Health,
    Metrics,
    File { path: PathBuf, kind: Kind },
}

/// A name is safe when it cannot leave its directory or name a hidden or partial file.
pub fn safe_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 128
        && !name.starts_with('.')
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
}

/// Releases: `latest.json` and `<safe name>.vsix`.
pub fn update_kind(name: &str) -> Option<Kind> {
    if name == "latest.json" {
        // Clients must see a new release at once; they revalidate with the ETag.
        return Some(Kind { content_type: "application/json", cache_control: "no-cache", attachment: false });
    }
    if safe_name(name) && name.ends_with(".vsix") {
        // Versioned names never change.
        return Some(Kind { content_type: "application/octet-stream", cache_control: "public, max-age=31536000, immutable", attachment: false });
    }
    None
}

/// First-install packages: `<safe name>.zip`, always a download.
pub fn download_kind(name: &str) -> Option<Kind> {
    if safe_name(name) && name.ends_with(".zip") {
        return Some(Kind { content_type: "application/zip", cache_control: "no-cache", attachment: true });
    }
    None
}

pub fn route(path: &str, cfg: &Config) -> Option<Route> {
    match path {
        "/healthz" => return Some(Route::Health),
        "/metrics" => return Some(Route::Metrics),
        _ => {}
    }
    if let Some(name) = path.strip_prefix(UPDATES_PREFIX) {
        return update_kind(name).map(|kind| Route::File { path: cfg.updates_dir.join(name), kind });
    }
    if let Some(name) = path.strip_prefix(DOWNLOADS_PREFIX) {
        return download_kind(name).map(|kind| Route::File { path: cfg.downloads_dir.join(name), kind });
    }
    None
}

/// A strong validator from size and modification time. Publishing replaces the file, which changes both.
pub fn etag(meta: &std::fs::Metadata) -> String {
    let secs = meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_nanos()).unwrap_or(0);
    format!("\"{:x}-{:x}\"", secs, meta.len())
}

/// True when an If-None-Match header lists this ETag (weak prefixes ignored) or `*`.
pub fn etag_matches(header: &str, etag: &str) -> bool {
    header.split(',').map(str::trim).any(|t| t == "*" || t.trim_start_matches("W/") == etag)
}

#[derive(Debug, PartialEq)]
pub enum Range {
    /// No usable Range header: send the whole file.
    Whole,
    /// Inclusive byte positions.
    Part { start: u64, end: u64 },
    /// Outside the file: answer 416.
    Unsatisfiable,
}

/// Single-range `bytes=` requests. Multi-range and other units are ignored (the whole file is sent, which RFC 9110 allows).
pub fn parse_range(header: Option<&str>, size: u64) -> Range {
    let Some(spec) = header.and_then(|h| h.trim().strip_prefix("bytes=")) else { return Range::Whole };
    if spec.contains(',') { return Range::Whole; }
    let Some((a, b)) = spec.trim().split_once('-') else { return Range::Whole };
    let (a, b) = (a.trim(), b.trim());
    if size == 0 { return Range::Unsatisfiable; }
    if a.is_empty() {
        // Suffix: the last n bytes.
        let Ok(n) = b.parse::<u64>() else { return Range::Whole };
        if n == 0 { return Range::Unsatisfiable; }
        return Range::Part { start: size.saturating_sub(n), end: size - 1 };
    }
    let Ok(start) = a.parse::<u64>() else { return Range::Whole };
    let end = if b.is_empty() { size - 1 } else { match b.parse::<u64>() { Ok(e) => e.min(size - 1), Err(_) => return Range::Whole } };
    if start >= size || start > end { return Range::Unsatisfiable; }
    Range::Part { start, end }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serves_only_whitelisted_files() {
        assert!(update_kind("latest.json").is_some());
        assert!(update_kind("infraon-code-assistant-0.38.2.vsix").is_some());
        assert!(download_kind("InfraonCodeAssistant-Installer-0.38.2.zip").is_some());
        for bad in ["", "../etc/passwd", "a/b.vsix", ".hidden.vsix", "x.zip", "latest.json.bak", "a b.vsix", "%2e%2e.vsix", "a.vsix.part", "ä.vsix"] {
            assert!(update_kind(bad).is_none(), "{bad}");
        }
        assert!(download_kind("latest.json").is_none() && download_kind("../a.zip").is_none() && download_kind("a.vsix").is_none());
        assert!(update_kind(&format!("{}.vsix", "a".repeat(200))).is_none());
    }

    #[test]
    fn routes() {
        let c = Config::default();
        assert_eq!(route("/healthz", &c), Some(Route::Health));
        assert_eq!(route("/metrics", &c), Some(Route::Metrics));
        assert!(matches!(route("/infraon-assistant/updates/latest.json", &c), Some(Route::File { .. })));
        assert!(route("/infraon-assistant/updates/", &c).is_none());
        assert!(route("/infraon-assistant/updates/../../etc/passwd", &c).is_none());
        assert!(route("/", &c).is_none());
    }

    #[test]
    fn etag_matching() {
        assert!(etag_matches("\"a\", \"b\"", "\"b\""));
        assert!(etag_matches("W/\"a\"", "\"a\""));
        assert!(etag_matches("*", "\"a\""));
        assert!(!etag_matches("\"c\"", "\"a\""));
    }

    #[test]
    fn ranges() {
        assert_eq!(parse_range(None, 100), Range::Whole);
        assert_eq!(parse_range(Some("bytes=0-9"), 100), Range::Part { start: 0, end: 9 });
        assert_eq!(parse_range(Some("bytes=90-"), 100), Range::Part { start: 90, end: 99 });
        assert_eq!(parse_range(Some("bytes=-10"), 100), Range::Part { start: 90, end: 99 });
        assert_eq!(parse_range(Some("bytes=-500"), 100), Range::Part { start: 0, end: 99 });
        assert_eq!(parse_range(Some("bytes=50-5000"), 100), Range::Part { start: 50, end: 99 });
        assert_eq!(parse_range(Some("bytes=100-"), 100), Range::Unsatisfiable);
        assert_eq!(parse_range(Some("bytes=9-3"), 100), Range::Unsatisfiable);
        assert_eq!(parse_range(Some("bytes=0-1,5-6"), 100), Range::Whole);
        assert_eq!(parse_range(Some("items=0-1"), 100), Range::Whole);
        assert_eq!(parse_range(Some("bytes=a-b"), 100), Range::Whole);
        assert_eq!(parse_range(Some("bytes=0-1"), 0), Range::Unsatisfiable);
    }
}
