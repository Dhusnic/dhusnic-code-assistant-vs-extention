//! Counters for GET /metrics (Prometheus text format). Atomics only: updating them never blocks a worker.

use std::sync::atomic::{AtomicU64, Ordering::Relaxed};

#[derive(Default)]
pub struct Metrics {
    pub requests: AtomicU64,
    pub status_2xx: AtomicU64,
    pub status_3xx: AtomicU64,
    pub status_4xx: AtomicU64,
    pub status_5xx: AtomicU64,
    pub bytes_sent: AtomicU64,
    pub connections: AtomicU64,
    pub active_connections: AtomicU64,
    pub rejected_busy: AtomicU64,
    pub panics: AtomicU64,
}

impl Metrics {
    pub fn record(&self, status: u16, bytes: u64) {
        self.requests.fetch_add(1, Relaxed);
        self.bytes_sent.fetch_add(bytes, Relaxed);
        let class = match status {
            200..=299 => &self.status_2xx,
            300..=399 => &self.status_3xx,
            400..=499 => &self.status_4xx,
            _ => &self.status_5xx,
        };
        class.fetch_add(1, Relaxed);
    }

    pub fn render(&self) -> String {
        let g = |a: &AtomicU64| a.load(Relaxed);
        let mut s = String::new();
        let mut line = |name: &str, help: &str, kind: &str, labels: &str, v: u64| {
            s.push_str(&format!("# HELP {name} {help}\n# TYPE {name} {kind}\n{name}{labels} {v}\n"));
        };
        line("infraon_requests_total", "Requests answered.", "counter", "", g(&self.requests));
        line("infraon_bytes_sent_total", "Response body bytes sent.", "counter", "", g(&self.bytes_sent));
        line("infraon_connections_total", "Connections accepted.", "counter", "", g(&self.connections));
        line("infraon_active_connections", "Connections being served now.", "gauge", "", g(&self.active_connections));
        line("infraon_rejected_busy_total", "Connections refused with 503 because the queue was full.", "counter", "", g(&self.rejected_busy));
        line("infraon_panics_total", "Connections that ended in a caught panic.", "counter", "", g(&self.panics));
        let mut by_class = String::new();
        for (c, a) in [("2xx", &self.status_2xx), ("3xx", &self.status_3xx), ("4xx", &self.status_4xx), ("5xx", &self.status_5xx)] {
            by_class.push_str(&format!("infraon_responses_total{{class=\"{c}\"}} {}\n", g(a)));
        }
        s.push_str("# HELP infraon_responses_total Responses by status class.\n# TYPE infraon_responses_total counter\n");
        s.push_str(&by_class);
        s
    }
}
