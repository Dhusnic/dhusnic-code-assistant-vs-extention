//! Infraon update server: serves the signed update manifest and the packages the extension downloads.
//!
//! Design: the extension (src/core/updater.ts) authenticates every release with an ed25519 signature, so the server
//! is deliberately dumb, read-only and dependency-free (std only). Modules:
//!   config   settings from flags and environment, with validation
//!   http     request parsing with hard limits and deadlines, response writing
//!   files    routing, the file-name whitelist, ETag and Range handling
//!   metrics  lock-free counters behind GET /metrics
//!   server   accept loop, bounded worker pool, keep-alive, graceful shutdown
//!
//! Robustness: every read and write has a timeout and a deadline (no slow-client stalls), request size is capped,
//! only whitelisted names are opened, a full queue answers 503 instead of growing, and a panic while serving one
//! connection is caught and costs that connection only.
//! Scalability: a fixed pool of worker threads fed by a bounded queue, keep-alive connections, ETag/304 and Range so
//! clients revalidate and resume instead of re-downloading, and long-lived cache headers on immutable packages so a
//! reverse proxy or CDN can sit in front. File bodies are copied with io::copy, which uses sendfile on Linux.
//! Publishing needs no restart: put the .vsix in place, then latest.json (scripts/publish-release.sh does both,
//! atomically).

pub mod config;
pub mod files;
pub mod http;
pub mod metrics;
pub mod server;

pub use config::Config;
pub use server::Server;
