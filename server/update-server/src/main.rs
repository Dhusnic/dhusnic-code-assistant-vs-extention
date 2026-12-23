//! Infraon update server: serves the signed update manifest and the .vsix packages the extension downloads.
//!
//! Design: the extension (src/core/updater.ts) already authenticates every release with an ed25519 signature, so this
//! server is deliberately dumb and read-only. It has no dependencies (std only), keeps nothing in memory, and serves
//! just three kinds of request out of one directory:
//!   GET|HEAD /infraon-assistant/updates/latest.json   the manifest written by scripts/sign-update.js
//!   GET|HEAD /infraon-assistant/updates/<name>.vsix   a package named in the manifest
//!   GET|HEAD /infraon-assistant/downloads/<name>.zip  first-install packages (from --downloads-dir)
//!   GET      /healthz                                 "ok"
//! Anything else is 404/405. File names are matched against a strict whitelist, so there is no path traversal.
//! Publishing is "copy the .vsix, then latest.json into the directory"; nothing needs a restart.
//!
//! Usage: infraon-update-server [--dir <updates dir>] [--downloads-dir <dir>] [--listen <addr:port>]
//!   env INFRAON_UPDATE_DIR (default ./updates), INFRAON_DOWNLOADS_DIR (default ./downloads),
//!   INFRAON_UPDATE_LISTEN (default 0.0.0.0:8787)

use std::fs::File;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::Duration;

const PREFIX: &str = "/infraon-assistant/updates/";
const DOWNLOADS_PREFIX: &str = "/infraon-assistant/downloads/";
const MAX_CONNECTIONS: usize = 64;
const IO_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_HEADER_LINE: u64 = 8 * 1024;
const MAX_HEADERS: usize = 100;

fn main() {
    let mut dir = std::env::var("INFRAON_UPDATE_DIR").unwrap_or_else(|_| "./updates".into());
    let mut downloads = std::env::var("INFRAON_DOWNLOADS_DIR").unwrap_or_else(|_| "./downloads".into());
    let mut listen = std::env::var("INFRAON_UPDATE_LISTEN").unwrap_or_else(|_| "0.0.0.0:8787".into());
    let mut args = std::env::args().skip(1);
    while let Some(a) = args.next() {
        match a.as_str() {
            "--dir" => dir = args.next().unwrap_or_else(|| die("--dir needs a value")),
            "--downloads-dir" => downloads = args.next().unwrap_or_else(|| die("--downloads-dir needs a value")),
            "--listen" => listen = args.next().unwrap_or_else(|| die("--listen needs a value")),
            "-h" | "--help" => {
                println!("infraon-update-server [--dir <updates dir>] [--downloads-dir <dir>] [--listen <addr:port>]");
                return;
            }
            other => die(&format!("unknown argument {other}")),
        }
    }
    let root = Arc::new(Roots { updates: PathBuf::from(dir), downloads: PathBuf::from(downloads) });
    let listener = TcpListener::bind(&listen).unwrap_or_else(|e| die(&format!("cannot listen on {listen}: {e}")));
    eprintln!("serving {} on http://{listen}{PREFIX} and {} on {DOWNLOADS_PREFIX}", root.updates.display(), root.downloads.display());
    let active = Arc::new(AtomicUsize::new(0));
    for conn in listener.incoming() {
        let Ok(stream) = conn else { continue };
        if active.fetch_add(1, Ordering::SeqCst) >= MAX_CONNECTIONS {
            active.fetch_sub(1, Ordering::SeqCst);
            let _ = respond(&stream, 503, "Service Unavailable", &[], b"busy\n", false);
            continue;
        }
        let (root, active) = (root.clone(), active.clone());
        thread::spawn(move || {
            let _ = handle(stream, &root);
            active.fetch_sub(1, Ordering::SeqCst);
        });
    }
}

fn die(msg: &str) -> ! {
    eprintln!("infraon-update-server: {msg}");
    std::process::exit(2);
}

/// Reads one request line and discards the headers; every response closes the connection.
fn handle(stream: TcpStream, root: &Roots) -> io::Result<()> {
    stream.set_read_timeout(Some(IO_TIMEOUT))?;
    stream.set_write_timeout(Some(IO_TIMEOUT))?;
    let mut reader = BufReader::new(stream.try_clone()?);
    let mut line = String::new();
    reader.by_ref().take(MAX_HEADER_LINE).read_line(&mut line)?;
    for _ in 0..MAX_HEADERS {
        let mut h = String::new();
        let n = reader.by_ref().take(MAX_HEADER_LINE).read_line(&mut h)?;
        if n == 0 || h == "\r\n" || h == "\n" {
            break;
        }
    }
    let mut parts = line.split_whitespace();
    let (method, target) = (parts.next().unwrap_or(""), parts.next().unwrap_or(""));
    let head_only = method == "HEAD";
    if method != "GET" && !head_only {
        return respond(&stream, 405, "Method Not Allowed", &[("Allow", "GET, HEAD")], b"method not allowed\n", false);
    }
    let path = target.split(['?', '#']).next().unwrap_or("");
    if path == "/healthz" {
        return respond(&stream, 200, "OK", &[("Content-Type", "text/plain")], b"ok\n", head_only);
    }
    let (name, dir, kind) = if let Some(n) = path.strip_prefix(PREFIX) {
        (n, &root.updates, classify(n))
    } else if let Some(n) = path.strip_prefix(DOWNLOADS_PREFIX) {
        (n, &root.downloads, classify_download(n))
    } else {
        return not_found(&stream, head_only);
    };
    let Some((content_type, cache, disposition)) = kind else { return not_found(&stream, head_only) };
    let Ok(file) = File::open(dir.join(name)) else { return not_found(&stream, head_only) };
    let len = file.metadata()?.len();
    let mut head = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: {content_type}\r\nContent-Length: {len}\r\nCache-Control: {cache}\r\n{disposition}X-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n"
    )
    .into_bytes();
    let mut out = &stream;
    out.write_all(&mut head)?;
    if !head_only {
        io::copy(&mut BufReader::new(file), &mut out)?;
    }
    out.flush()
}

struct Roots {
    updates: PathBuf,
    downloads: PathBuf,
}

type Kind = Option<(&'static str, &'static str, &'static str)>; // content type, cache policy, extra header line

fn safe_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 128
        && !name.starts_with('.')
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-' || b == b'_')
}

/// Only `latest.json` and `<safe name>.vsix` are served from the updates directory.
fn classify(name: &str) -> Kind {
    if name == "latest.json" {
        return Some(("application/json", "no-cache", "")); // clients must see a new release at once
    }
    if safe_name(name) && name.ends_with(".vsix") {
        return Some(("application/octet-stream", "public, max-age=31536000, immutable", "")); // versioned names never change
    }
    None
}

/// Only `<safe name>.zip` is served from the downloads directory, as an attachment.
fn classify_download(name: &str) -> Kind {
    if safe_name(name) && name.ends_with(".zip") {
        return Some(("application/zip", "no-cache", "Content-Disposition: attachment\r\n"));
    }
    None
}

fn not_found(stream: &TcpStream, head_only: bool) -> io::Result<()> {
    respond(stream, 404, "Not Found", &[("Content-Type", "text/plain")], b"not found\n", head_only)
}

fn respond(mut stream: &TcpStream, code: u16, reason: &str, headers: &[(&str, &str)], body: &[u8], head_only: bool) -> io::Result<()> {
    let mut s = format!("HTTP/1.1 {code} {reason}\r\nContent-Length: {}\r\nConnection: close\r\n", body.len());
    for (k, v) in headers {
        s.push_str(&format!("{k}: {v}\r\n"));
    }
    s.push_str("\r\n");
    stream.write_all(s.as_bytes())?;
    if !head_only {
        stream.write_all(body)?;
    }
    stream.flush()
}

#[cfg(test)]
mod tests {
    use super::classify;

    #[test]
    fn serves_only_manifest_and_vsix() {
        assert!(classify("latest.json").is_some());
        assert!(classify("infraon-code-assistant-0.38.2.vsix").is_some());
        assert!(super::classify_download("InfraonCodeAssistant-Installer-0.38.2.zip").is_some());
        assert!(super::classify_download("latest.json").is_none() && super::classify_download("../a.zip").is_none());
        for bad in ["", "../etc/passwd", "a/b.vsix", ".hidden.vsix", "x.zip", "latest.json.bak", "a b.vsix", "%2e%2e.vsix"] {
            assert!(classify(bad).is_none(), "{bad}");
        }
    }
}
