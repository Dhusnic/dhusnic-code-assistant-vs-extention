//! End-to-end tests: a real server on an ephemeral port, driven with raw TCP.

use infraon_update_server::{Config, Server};
use std::fs;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

struct Fixture {
    addr: SocketAddr,
    stop: &'static AtomicBool,
    dir: PathBuf,
    metrics: Arc<infraon_update_server::metrics::Metrics>,
    handle: Option<std::thread::JoinHandle<()>>,
}

impl Fixture {
    fn start(tweak: impl FnOnce(&mut Config)) -> Fixture {
        static N: AtomicUsize = AtomicUsize::new(0);
        let dir = std::env::temp_dir().join(format!("infraon-us-{}-{}", std::process::id(), N.fetch_add(1, Ordering::SeqCst)));
        let (up, dl) = (dir.join("updates"), dir.join("downloads"));
        fs::create_dir_all(&up).unwrap();
        fs::create_dir_all(&dl).unwrap();
        fs::write(up.join("latest.json"), r#"{"version":"1.2.3"}"#).unwrap();
        fs::write(up.join("pkg-1.2.3.vsix"), (0..=255u8).cycle().take(1000).collect::<Vec<u8>>()).unwrap();
        fs::write(dl.join("Installer-1.2.3.zip"), b"zipbytes").unwrap();
        fs::write(up.join("secret.txt"), b"nope").unwrap();
        let mut cfg = Config { updates_dir: up, downloads_dir: dl, listen: "127.0.0.1:0".into(), quiet: true, workers: 4, queue: 8, ..Config::default() };
        tweak(&mut cfg);
        let server = Server::bind(cfg).unwrap();
        let addr = server.local_addr().unwrap();
        let metrics = server.metrics();
        let stop: &'static AtomicBool = Box::leak(Box::new(AtomicBool::new(false)));
        let handle = std::thread::spawn(move || server.serve(stop));
        Fixture { addr, stop, dir, metrics, handle: Some(handle) }
    }

    fn conn(&self) -> TcpStream {
        let s = TcpStream::connect(self.addr).unwrap();
        s.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        s
    }

    /// One request on a fresh connection, read until the server closes it.
    fn get(&self, raw: &str) -> Reply {
        let mut s = self.conn();
        s.write_all(raw.as_bytes()).unwrap();
        let mut buf = Vec::new();
        let _ = s.read_to_end(&mut buf);
        Reply::parse(&buf)
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(h) = self.handle.take() { let _ = h.join(); }
        let _ = fs::remove_dir_all(&self.dir);
    }
}

struct Reply { status: u16, head: String, body: Vec<u8> }

impl Reply {
    fn parse(buf: &[u8]) -> Reply {
        let at = buf.windows(4).position(|w| w == b"\r\n\r\n").expect("no header end");
        let head = String::from_utf8_lossy(&buf[..at]).to_string();
        let status = head.split(' ').nth(1).and_then(|s| s.parse().ok()).expect("no status");
        Reply { status, head, body: buf[at + 4..].to_vec() }
    }
    fn header(&self, name: &str) -> Option<String> {
        self.head.lines().skip(1).find_map(|l| {
            let (k, v) = l.split_once(':')?;
            k.eq_ignore_ascii_case(name).then(|| v.trim().to_string())
        })
    }
}

fn req(path: &str, extra: &str) -> String { format!("GET {path} HTTP/1.1\r\nHost: t\r\nConnection: close\r\n{extra}\r\n") }
const MANIFEST: &str = "/infraon-assistant/updates/latest.json";
const PKG: &str = "/infraon-assistant/updates/pkg-1.2.3.vsix";

#[test]
fn serves_manifest_package_and_installer() {
    let f = Fixture::start(|_| {});
    let m = f.get(&req(MANIFEST, ""));
    assert_eq!(m.status, 200);
    assert_eq!(m.header("content-type").as_deref(), Some("application/json"));
    assert_eq!(m.header("cache-control").as_deref(), Some("no-cache"));
    assert_eq!(m.body, br#"{"version":"1.2.3"}"#);
    let p = f.get(&req(PKG, ""));
    assert_eq!((p.status, p.body.len()), (200, 1000));
    assert!(p.header("cache-control").unwrap().contains("immutable"));
    let z = f.get(&req("/infraon-assistant/downloads/Installer-1.2.3.zip", ""));
    assert_eq!((z.status, z.body.as_slice()), (200, &b"zipbytes"[..]));
    assert_eq!(z.header("content-disposition").as_deref(), Some("attachment"));
    assert_eq!(f.get(&req("/healthz", "")).body, b"ok\n");
}

#[test]
fn only_whitelisted_files_and_methods() {
    let f = Fixture::start(|_| {});
    for path in ["/infraon-assistant/updates/secret.txt", "/infraon-assistant/updates/../updates/secret.txt", "/infraon-assistant/updates/%2e%2e/x.vsix",
        "/infraon-assistant/updates/missing.vsix", "/infraon-assistant/updates/", "/infraon-assistant/downloads/pkg-1.2.3.vsix", "/"] {
        assert_eq!(f.get(&req(path, "")).status, 404, "{path}");
    }
    let post = f.get("POST /healthz HTTP/1.1\r\nConnection: close\r\n\r\n");
    assert_eq!(post.status, 405);
    assert_eq!(post.header("allow").as_deref(), Some("GET, HEAD"));
    assert_eq!(f.get("POST /healthz HTTP/1.1\r\nContent-Length: 4\r\nConnection: close\r\n\r\nabcd").status, 400);
    assert_eq!(f.get("garbage\r\n\r\n").status, 400);
    assert_eq!(f.get("GET / HTTP/2\r\n\r\n").status, 505);
}

#[test]
fn head_sends_headers_without_body() {
    let f = Fixture::start(|_| {});
    let r = f.get(&format!("HEAD {PKG} HTTP/1.1\r\nConnection: close\r\n\r\n"));
    assert_eq!((r.status, r.body.len()), (200, 0));
    assert_eq!(r.header("content-length").as_deref(), Some("1000"));
}

#[test]
fn etag_revalidation_returns_304() {
    let f = Fixture::start(|_| {});
    let tag = f.get(&req(MANIFEST, "")).header("etag").unwrap();
    let r = f.get(&req(MANIFEST, &format!("If-None-Match: {tag}\r\n")));
    assert_eq!((r.status, r.body.len()), (304, 0));
    assert_eq!(f.get(&req(MANIFEST, "If-None-Match: \"other\"\r\n")).status, 200);
}

#[test]
fn range_requests_resume_a_download() {
    let f = Fixture::start(|_| {});
    let expect: Vec<u8> = (0..=255u8).cycle().take(1000).collect();
    let part = f.get(&req(PKG, "Range: bytes=990-\r\n"));
    assert_eq!(part.status, 206);
    assert_eq!(part.header("content-range").as_deref(), Some("bytes 990-999/1000"));
    assert_eq!(part.body, &expect[990..]);
    assert_eq!(f.get(&req(PKG, "Range: bytes=10-19\r\n")).body, &expect[10..20]);
    let bad = f.get(&req(PKG, "Range: bytes=5000-\r\n"));
    assert_eq!(bad.status, 416);
    assert_eq!(bad.header("content-range").as_deref(), Some("bytes */1000"));
}

#[test]
fn keep_alive_serves_several_requests_on_one_connection() {
    let f = Fixture::start(|_| {});
    let mut s = f.conn();
    for _ in 0..3 {
        s.write_all(b"GET /healthz HTTP/1.1\r\nHost: t\r\n\r\n").unwrap();
        let mut got = Vec::new();
        let mut b = [0u8; 256];
        while !got.ends_with(b"ok\n") { let n = s.read(&mut b).unwrap(); assert!(n > 0, "closed early"); got.extend_from_slice(&b[..n]); }
        assert!(String::from_utf8_lossy(&got).contains("Connection: keep-alive"));
    }
}

#[test]
fn closes_after_the_request_limit() {
    let f = Fixture::start(|c| c.max_requests_per_conn = 2);
    let mut s = f.conn();
    s.write_all(b"GET /healthz HTTP/1.1\r\n\r\nGET /healthz HTTP/1.1\r\n\r\n").unwrap();
    let mut all = Vec::new();
    s.read_to_end(&mut all).unwrap(); // the server closes after the second answer
    let text = String::from_utf8_lossy(&all);
    assert_eq!(text.matches("HTTP/1.1 200").count(), 2);
    assert!(text.contains("Connection: close"));
}

#[test]
fn slow_or_oversized_requests_are_cut_off() {
    let f = Fixture::start(|c| c.header_timeout = Duration::from_secs(1));
    let mut s = f.conn();
    s.write_all(b"GET /healthz HTTP/1.1\r\nX-Slow: ").unwrap(); // never finishes
    let mut out = Vec::new();
    let _ = s.read_to_end(&mut out);
    assert!(String::from_utf8_lossy(&out).starts_with("HTTP/1.1 408"));
    let long = format!("GET /{} HTTP/1.1\r\n\r\n", "a".repeat(10_000));
    assert_eq!(f.get(&long).status, 414);
    let many: String = (0..100).map(|i| format!("H{i}: v\r\n")).collect();
    assert_eq!(f.get(&format!("GET /healthz HTTP/1.1\r\n{many}\r\n")).status, 431);
}

#[test]
fn a_full_queue_answers_503_and_recovers() {
    let f = Fixture::start(|c| { c.workers = 1; c.queue = 1; });
    // One idle connection occupies the only worker, one more fills the queue; the third is refused.
    let a = f.conn();
    std::thread::sleep(Duration::from_millis(200));
    let b = f.conn();
    std::thread::sleep(Duration::from_millis(200));
    let r = f.get(&req("/healthz", ""));
    assert_eq!(r.status, 503);
    assert_eq!(r.header("retry-after").as_deref(), Some("1"));
    drop((a, b));
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(f.get(&req("/healthz", "")).status, 200);
    assert!(f.metrics.rejected_busy.load(Ordering::Relaxed) >= 1);
}

#[test]
fn serves_many_clients_at_once() {
    let f = Fixture::start(|c| { c.workers = 8; c.queue = 64; });
    let addr = f.addr;
    let threads: Vec<_> = (0..32).map(|_| std::thread::spawn(move || {
        let mut s = TcpStream::connect(addr).unwrap();
        s.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
        s.write_all(format!("GET {PKG} HTTP/1.1\r\nConnection: close\r\n\r\n").as_bytes()).unwrap();
        let mut buf = Vec::new();
        s.read_to_end(&mut buf).unwrap();
        Reply::parse(&buf).body.len()
    })).collect();
    for t in threads { assert_eq!(t.join().unwrap(), 1000); }
}

#[test]
fn metrics_count_requests() {
    let f = Fixture::start(|_| {});
    f.get(&req("/healthz", ""));
    f.get(&req("/nope", ""));
    let m = String::from_utf8(f.get(&req("/metrics", "")).body).unwrap();
    assert!(m.contains("infraon_requests_total 2"), "{m}");
    assert!(m.contains("infraon_responses_total{class=\"4xx\"} 1"), "{m}");
}

#[test]
fn stops_accepting_after_shutdown() {
    let f = Fixture::start(|_| {});
    assert_eq!(f.get(&req("/healthz", "")).status, 200);
    f.stop.store(true, Ordering::SeqCst);
    std::thread::sleep(Duration::from_millis(300));
    // The listener is closed once serve() returns, or at least nothing answers.
    let answered = TcpStream::connect_timeout(&f.addr, Duration::from_millis(500)).map(|mut s| {
        s.set_read_timeout(Some(Duration::from_millis(500))).unwrap();
        let _ = s.write_all(b"GET /healthz HTTP/1.1\r\n\r\n");
        let mut b = [0u8; 1];
        s.read(&mut b).unwrap_or(0) > 0
    }).unwrap_or(false);
    assert!(!answered);
}
