//! Minimal HTTP/1.1: a request parser with hard limits and a deadline, and a response writer. Only what a static
//! file server needs: GET/HEAD, no request bodies, keep-alive, Range and conditional headers.

use std::fs::File;
use std::io::{self, BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::net::TcpStream;
use std::time::{Duration, Instant};

pub const MAX_LINE: usize = 8 * 1024;
pub const MAX_HEADERS: usize = 64;

#[derive(Debug, PartialEq)]
pub struct Request {
    pub method: String,
    /// The request target without query or fragment.
    pub path: String,
    pub if_none_match: Option<String>,
    pub range: Option<String>,
    /// True when the connection may serve another request after this one.
    pub keep_alive: bool,
}

/// A request that cannot be served; the answer is sent and the connection closed.
#[derive(Debug, PartialEq)]
pub struct Reject(pub u16, pub &'static str);

pub enum Read1 {
    Request(Request),
    /// The client closed the connection, or sat idle past the limit, before sending anything.
    Closed,
}

fn is_timeout(e: &io::Error) -> bool {
    matches!(e.kind(), io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut)
}

/// Reads one line (without its terminator). `Ok(None)` at end of stream.
fn read_line(r: &mut impl BufRead) -> Result<Option<String>, io::Error> {
    let mut buf = Vec::new();
    let n = r.by_ref().take(MAX_LINE as u64 + 1).read_until(b'\n', &mut buf)?;
    if n == 0 { return Ok(None); }
    if buf.len() > MAX_LINE { return Err(io::Error::new(io::ErrorKind::InvalidData, "line too long")); }
    if buf.last() != Some(&b'\n') { return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "truncated")); }
    buf.pop();
    if buf.last() == Some(&b'\r') { buf.pop(); }
    String::from_utf8(buf).map(Some).map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "not utf-8"))
}

/// Waits up to `idle` for a request to start, then gives the client `header_timeout` in total to finish sending it.
pub fn read_request(r: &mut BufReader<TcpStream>, idle: Duration, header_timeout: Duration) -> Result<Read1, Reject> {
    let sock = r.get_ref().try_clone().map_err(|_| Reject(500, "Internal Server Error"))?;
    let _ = sock.set_read_timeout(Some(idle));
    let first = match read_line(r) {
        Ok(Some(l)) => l,
        Ok(None) => return Ok(Read1::Closed),
        Err(e) if is_timeout(&e) => return Ok(Read1::Closed),
        Err(e) if e.kind() == io::ErrorKind::InvalidData => return Err(Reject(414, "URI Too Long")),
        Err(_) => return Ok(Read1::Closed),
    };
    let deadline = Instant::now() + header_timeout;
    let mut lines = Vec::new();
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() { return Err(Reject(408, "Request Timeout")); }
        let _ = sock.set_read_timeout(Some(left));
        match read_line(r) {
            Ok(Some(l)) if l.is_empty() => break,
            Ok(Some(l)) => {
                if lines.len() >= MAX_HEADERS { return Err(Reject(431, "Request Header Fields Too Large")); }
                lines.push(l);
            }
            Ok(None) => return Ok(Read1::Closed),
            Err(e) if is_timeout(&e) => return Err(Reject(408, "Request Timeout")),
            Err(e) if e.kind() == io::ErrorKind::InvalidData => return Err(Reject(431, "Request Header Fields Too Large")),
            Err(_) => return Ok(Read1::Closed),
        }
    }
    parse(&first, &lines).map(Read1::Request)
}

/// Parses an already-read request line and header lines.
pub fn parse(first: &str, headers: &[String]) -> Result<Request, Reject> {
    let bad = Reject(400, "Bad Request");
    let mut p = first.split(' ');
    let (Some(method), Some(target), Some(version), None) = (p.next(), p.next(), p.next(), p.next()) else { return Err(bad) };
    let http11 = match version { "HTTP/1.1" => true, "HTTP/1.0" => false, _ => return Err(Reject(505, "HTTP Version Not Supported")) };
    if method.is_empty() || !method.bytes().all(|b| b.is_ascii_uppercase()) { return Err(bad); }
    if !target.starts_with('/') || target.bytes().any(|b| b < 0x21 || b == 0x7f) { return Err(bad); }
    let path = target.split(['?', '#']).next().unwrap_or("").to_string();
    let mut req = Request { method: method.to_string(), path, if_none_match: None, range: None, keep_alive: http11 };
    for h in headers {
        let Some((name, value)) = h.split_once(':') else { return Err(bad) };
        let value = value.trim();
        match name.to_ascii_lowercase().as_str() {
            "connection" => {
                let v = value.to_ascii_lowercase();
                if v.split(',').any(|t| t.trim() == "close") { req.keep_alive = false; }
                else if v.split(',').any(|t| t.trim() == "keep-alive") { req.keep_alive = true; }
            }
            "if-none-match" => req.if_none_match = Some(value.to_string()),
            "range" => req.range = Some(value.to_string()),
            // A body would have to be read to keep the connection in sync; static files never need one.
            "transfer-encoding" => return Err(bad),
            "content-length" if value != "0" => return Err(bad),
            _ => {}
        }
    }
    Ok(req)
}

pub enum Body {
    Empty,
    Bytes(Vec<u8>),
    /// `len` bytes of the file starting at `offset`.
    File { file: File, offset: u64, len: u64 },
}

pub struct Response {
    pub status: u16,
    pub reason: &'static str,
    pub headers: Vec<(&'static str, String)>,
    pub body: Body,
}

impl Response {
    pub fn text(status: u16, reason: &'static str, text: &str) -> Response {
        Response { status, reason, headers: vec![("Content-Type", "text/plain; charset=utf-8".into())], body: Body::Bytes(format!("{text}\n").into_bytes()) }
    }

    pub fn with(mut self, name: &'static str, value: impl Into<String>) -> Response {
        self.headers.push((name, value.into()));
        self
    }

    pub fn content_length(&self) -> u64 {
        match &self.body { Body::Empty => 0, Body::Bytes(b) => b.len() as u64, Body::File { len, .. } => *len }
    }

    /// Writes the response and returns the body bytes sent. `head_only` sends the same headers without the body.
    pub fn write_to(self, mut out: &TcpStream, keep_alive: bool, head_only: bool) -> io::Result<u64> {
        let len = self.content_length();
        let mut head = format!("HTTP/1.1 {} {}\r\n", self.status, self.reason);
        for (k, v) in &self.headers { head.push_str(&format!("{k}: {v}\r\n")); }
        let not_modified = self.status == 304;
        if !not_modified { head.push_str(&format!("Content-Length: {len}\r\n")); }
        head.push_str("X-Content-Type-Options: nosniff\r\n");
        head.push_str(if keep_alive { "Connection: keep-alive\r\n\r\n" } else { "Connection: close\r\n\r\n" });
        out.write_all(head.as_bytes())?;
        if head_only || not_modified { out.flush()?; return Ok(0); }
        let sent = match self.body {
            Body::Empty => 0,
            Body::Bytes(b) => { out.write_all(&b)?; b.len() as u64 }
            Body::File { mut file, offset, len } => {
                if offset > 0 { file.seek(SeekFrom::Start(offset))?; }
                // A whole file is copied from the File itself so io::copy can use sendfile.
                if offset == 0 && file.metadata()?.len() == len { io::copy(&mut file, &mut out)? } else { io::copy(&mut file.take(len), &mut out)? }
            }
        };
        out.flush()?;
        Ok(sent)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(first: &str, h: &[&str]) -> Result<Request, Reject> {
        parse(first, &h.iter().map(|s| s.to_string()).collect::<Vec<_>>())
    }

    #[test]
    fn parses_a_normal_request() {
        let r = p("GET /a/b.vsix?x=1 HTTP/1.1", &["Host: h", "Range: bytes=0-9", "If-None-Match: \"e\""]).unwrap();
        assert_eq!((r.method.as_str(), r.path.as_str(), r.keep_alive), ("GET", "/a/b.vsix", true));
        assert_eq!(r.range.as_deref(), Some("bytes=0-9"));
        assert_eq!(r.if_none_match.as_deref(), Some("\"e\""));
    }

    #[test]
    fn keep_alive_follows_version_and_connection_header() {
        assert!(!p("GET / HTTP/1.0", &[]).unwrap().keep_alive);
        assert!(p("GET / HTTP/1.0", &["Connection: Keep-Alive"]).unwrap().keep_alive);
        assert!(!p("GET / HTTP/1.1", &["connection: close"]).unwrap().keep_alive);
    }

    #[test]
    fn rejects_malformed_requests() {
        for first in ["", "GET", "GET /", "GET / HTTP/1.1 x", "get / HTTP/1.1", "GET x HTTP/1.1", "GET /a\x01 HTTP/1.1"] {
            assert_eq!(p(first, &[]), Err(Reject(400, "Bad Request")), "{first:?}");
        }
        assert_eq!(p("GET / HTTP/2", &[]).unwrap_err().0, 505);
        assert!(p("GET / HTTP/1.1", &["no colon"]).is_err());
        assert!(p("GET / HTTP/1.1", &["Transfer-Encoding: chunked"]).is_err());
        assert!(p("GET / HTTP/1.1", &["Content-Length: 5"]).is_err());
        assert!(p("GET / HTTP/1.1", &["Content-Length: 0"]).is_ok());
    }
}
