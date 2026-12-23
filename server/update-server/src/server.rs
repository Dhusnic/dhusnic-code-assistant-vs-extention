//! Accept loop, bounded worker pool and request handling.
//!
//! One thread accepts connections and hands them to a fixed pool of workers through a bounded queue. When the queue
//! is full the connection is answered with 503 right away, so overload costs a few bytes instead of memory. A worker
//! serves a connection until the client closes it, it idles out, or it has made `max_requests_per_conn` requests.
//! Shutdown: once `stop` is set the loop stops accepting, queued connections are served, keep-alive connections are
//! closed after their current request, and `serve` returns when every worker is done (bounded by the I/O timeouts).

use crate::config::Config;
use crate::files::{self, Range, Route};
use crate::http::{self, Body, Read1, Reject, Request, Response};
use crate::metrics::Metrics;
use std::fs::File;
use std::io::{self, BufReader};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicBool, Ordering::Relaxed};
use std::sync::mpsc::{sync_channel, TrySendError};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

pub struct Server {
    listener: TcpListener,
    cfg: Config,
    metrics: Arc<Metrics>,
}

impl Server {
    pub fn bind(cfg: Config) -> io::Result<Server> {
        let listener = TcpListener::bind(&cfg.listen)?;
        listener.set_nonblocking(true)?;
        Ok(Server { listener, cfg, metrics: Arc::new(Metrics::default()) })
    }

    pub fn local_addr(&self) -> io::Result<SocketAddr> { self.listener.local_addr() }
    pub fn metrics(&self) -> Arc<Metrics> { self.metrics.clone() }

    /// Serves until `stop` becomes true, then drains and returns.
    pub fn serve(&self, stop: &AtomicBool) {
        let (tx, rx) = sync_channel::<(TcpStream, SocketAddr)>(self.cfg.queue);
        let rx = Mutex::new(rx);
        thread::scope(|scope| {
            for _ in 0..self.cfg.workers {
                scope.spawn(|| loop {
                    let job = rx.lock().unwrap_or_else(|e| e.into_inner()).recv();
                    match job {
                        Ok((stream, peer)) => self.run_connection(stream, peer, stop),
                        Err(_) => break, // the sender is gone and the queue is empty
                    }
                });
            }
            while !stop.load(Relaxed) {
                match self.listener.accept() {
                    Ok((stream, peer)) => {
                        // Some platforms hand out sockets that inherit the listener's non-blocking mode.
                        let _ = stream.set_nonblocking(false);
                        self.metrics.connections.fetch_add(1, Relaxed);
                        match tx.try_send((stream, peer)) {
                            Ok(()) => {}
                            Err(TrySendError::Full((stream, peer))) => self.refuse_busy(&stream, peer),
                            Err(TrySendError::Disconnected(_)) => break,
                        }
                    }
                    Err(e) if e.kind() == io::ErrorKind::WouldBlock => thread::sleep(Duration::from_millis(20)),
                    Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
                    // Out of file descriptors or a reset before accept: back off instead of spinning.
                    Err(_) => thread::sleep(Duration::from_millis(100)),
                }
            }
            drop(tx);
        });
    }

    fn refuse_busy(&self, stream: &TcpStream, peer: SocketAddr) {
        let _ = stream.set_write_timeout(Some(Duration::from_millis(200)));
        let r = Response::text(503, "Service Unavailable", "busy, retry shortly").with("Retry-After", "1");
        let _ = r.write_to(stream, false, false);
        self.metrics.rejected_busy.fetch_add(1, Relaxed);
        self.metrics.record(503, 0);
        self.log(peer, "-", 503, 0, Duration::ZERO);
    }

    fn log(&self, peer: SocketAddr, request: &str, status: u16, bytes: u64, took: Duration) {
        if !self.cfg.quiet {
            eprintln!("{} \"{}\" {} {}B {}ms", peer.ip(), request, status, bytes, took.as_millis());
        }
    }

    fn run_connection(&self, stream: TcpStream, peer: SocketAddr, stop: &AtomicBool) {
        self.metrics.active_connections.fetch_add(1, Relaxed);
        if catch_unwind(AssertUnwindSafe(|| self.connection(&stream, peer, stop))).is_err() {
            self.metrics.panics.fetch_add(1, Relaxed);
            eprintln!("{} panic while serving; connection dropped", peer.ip());
        }
        self.metrics.active_connections.fetch_sub(1, Relaxed);
    }

    fn connection(&self, stream: &TcpStream, peer: SocketAddr, stop: &AtomicBool) {
        let cfg = &self.cfg;
        let _ = stream.set_write_timeout(Some(cfg.write_timeout));
        let _ = stream.set_nodelay(true);
        let Ok(clone) = stream.try_clone() else { return };
        let mut reader = BufReader::with_capacity(4096, clone);
        for served in 1..=cfg.max_requests_per_conn {
            let req = match http::read_request(&mut reader, cfg.idle_timeout, cfg.header_timeout) {
                Ok(Read1::Request(r)) => r,
                Ok(Read1::Closed) => return,
                Err(Reject(code, reason)) => {
                    let sent = Response::text(code, reason, reason).write_to(stream, false, false).unwrap_or(0);
                    self.metrics.record(code, sent);
                    self.log(peer, "-", code, sent, Duration::ZERO);
                    return;
                }
            };
            let started = Instant::now();
            let keep = req.keep_alive && served < cfg.max_requests_per_conn && !stop.load(Relaxed);
            let head_only = req.method == "HEAD";
            let response = self.handle(&req);
            let status = response.status;
            let sent = response.write_to(stream, keep, head_only);
            let bytes = *sent.as_ref().unwrap_or(&0);
            self.metrics.record(status, bytes);
            self.log(peer, &format!("{} {}", req.method, req.path), status, bytes, started.elapsed());
            if sent.is_err() || !keep { return; }
        }
    }

    fn handle(&self, req: &Request) -> Response {
        if req.method != "GET" && req.method != "HEAD" {
            return Response::text(405, "Method Not Allowed", "method not allowed").with("Allow", "GET, HEAD");
        }
        match files::route(&req.path, &self.cfg) {
            None => Response::text(404, "Not Found", "not found"),
            Some(Route::Health) => Response::text(200, "OK", "ok").with("Cache-Control", "no-store"),
            Some(Route::Metrics) => Response {
                status: 200,
                reason: "OK",
                headers: vec![("Content-Type", "text/plain; version=0.0.4".into()), ("Cache-Control", "no-store".into())],
                body: Body::Bytes(self.metrics.render().into_bytes()),
            },
            Some(Route::File { path, kind }) => serve_file(req, &path, kind),
        }
    }
}

fn serve_file(req: &Request, path: &std::path::Path, kind: files::Kind) -> Response {
    let not_found = || Response::text(404, "Not Found", "not found");
    let file = match File::open(path) {
        Ok(f) => f,
        Err(e) if e.kind() == io::ErrorKind::NotFound || e.kind() == io::ErrorKind::PermissionDenied => return not_found(),
        Err(_) => return Response::text(500, "Internal Server Error", "internal error"),
    };
    let Ok(meta) = file.metadata() else { return Response::text(500, "Internal Server Error", "internal error") };
    if !meta.is_file() { return not_found(); }
    let size = meta.len();
    let etag = files::etag(&meta);
    let base = |mut r: Response| {
        r = r.with("ETag", etag.clone()).with("Cache-Control", kind.cache_control).with("Accept-Ranges", "bytes");
        if kind.attachment { r = r.with("Content-Disposition", "attachment"); }
        r
    };
    if req.if_none_match.as_deref().is_some_and(|h| files::etag_matches(h, &etag)) {
        return base(Response { status: 304, reason: "Not Modified", headers: vec![], body: Body::Empty });
    }
    let ctype = |r: Response| r.with("Content-Type", kind.content_type);
    match files::parse_range(req.range.as_deref(), size) {
        Range::Whole => base(ctype(Response { status: 200, reason: "OK", headers: vec![], body: Body::File { file, offset: 0, len: size } })),
        Range::Part { start, end } => base(ctype(Response { status: 206, reason: "Partial Content", headers: vec![], body: Body::File { file, offset: start, len: end - start + 1 } }))
            .with("Content-Range", format!("bytes {start}-{end}/{size}")),
        Range::Unsatisfiable => Response::text(416, "Range Not Satisfiable", "range not satisfiable").with("Content-Range", format!("bytes */{size}")),
    }
}
