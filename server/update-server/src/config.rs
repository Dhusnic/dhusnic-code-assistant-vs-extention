//! Settings: command-line flags override environment variables, which override the defaults. Invalid values are a
//! start-up error, never a silent fallback.

use std::path::PathBuf;
use std::time::Duration;

#[derive(Debug, Clone)]
pub struct Config {
    pub updates_dir: PathBuf,
    pub downloads_dir: PathBuf,
    pub listen: String,
    /// Worker threads serving connections.
    pub workers: usize,
    /// Accepted connections waiting for a worker; beyond this the server answers 503.
    pub queue: usize,
    /// How long a keep-alive connection may sit idle between requests.
    pub idle_timeout: Duration,
    /// How long a client has to send a complete request once it started one.
    pub header_timeout: Duration,
    /// How long a single write may stall (a client that stops reading).
    pub write_timeout: Duration,
    /// Requests served on one connection before it is closed (lets workers rotate between clients).
    pub max_requests_per_conn: u32,
    /// No access log lines.
    pub quiet: bool,
}

impl Default for Config {
    fn default() -> Self {
        let cpus = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(2);
        let workers = (cpus * 2).clamp(4, 64);
        Config {
            updates_dir: "./updates".into(),
            downloads_dir: "./downloads".into(),
            listen: "0.0.0.0:8787".into(),
            workers,
            queue: workers * 8,
            idle_timeout: Duration::from_secs(10),
            header_timeout: Duration::from_secs(10),
            write_timeout: Duration::from_secs(30),
            max_requests_per_conn: 100,
            quiet: false,
        }
    }
}

pub const USAGE: &str = "infraon-update-server [options]
  --dir <path>             releases (latest.json, *.vsix)      env INFRAON_UPDATE_DIR      (./updates)
  --downloads-dir <path>   first-install zips                  env INFRAON_DOWNLOADS_DIR   (./downloads)
  --listen <addr:port>     address to listen on                env INFRAON_UPDATE_LISTEN   (0.0.0.0:8787)
  --workers <n>            worker threads, 1-512               env INFRAON_WORKERS         (2 x CPUs, 4-64)
  --queue <n>              waiting connections before 503      env INFRAON_QUEUE           (8 x workers)
  --idle-timeout <secs>    keep-alive idle limit               env INFRAON_IDLE_TIMEOUT    (10)
  --header-timeout <secs>  time to send a full request         env INFRAON_HEADER_TIMEOUT  (10)
  --write-timeout <secs>   time a write may stall              env INFRAON_WRITE_TIMEOUT   (30)
  --quiet                  no access log                       env INFRAON_QUIET=1
  -h, --help               this text";

impl Config {
    /// `env` looks up an environment variable (injectable so tests need no process state).
    pub fn parse(args: impl IntoIterator<Item = String>, env: impl Fn(&str) -> Option<String>) -> Result<Config, String> {
        let mut c = Config::default();
        let (mut workers, mut queue) = (None, None);
        let num = |name: &str, v: &str, lo: u64, hi: u64| -> Result<u64, String> {
            v.trim().parse::<u64>().ok().filter(|n| (lo..=hi).contains(n)).ok_or_else(|| format!("{name} must be a number from {lo} to {hi}, got '{v}'"))
        };
        let secs = |name: &str, v: &str| num(name, v, 1, 3600).map(Duration::from_secs);
        if let Some(v) = env("INFRAON_UPDATE_DIR") { c.updates_dir = v.into(); }
        if let Some(v) = env("INFRAON_DOWNLOADS_DIR") { c.downloads_dir = v.into(); }
        if let Some(v) = env("INFRAON_UPDATE_LISTEN") { c.listen = v; }
        if let Some(v) = env("INFRAON_WORKERS") { workers = Some(num("INFRAON_WORKERS", &v, 1, 512)? as usize); }
        if let Some(v) = env("INFRAON_QUEUE") { queue = Some(num("INFRAON_QUEUE", &v, 1, 100_000)? as usize); }
        if let Some(v) = env("INFRAON_IDLE_TIMEOUT") { c.idle_timeout = secs("INFRAON_IDLE_TIMEOUT", &v)?; }
        if let Some(v) = env("INFRAON_HEADER_TIMEOUT") { c.header_timeout = secs("INFRAON_HEADER_TIMEOUT", &v)?; }
        if let Some(v) = env("INFRAON_WRITE_TIMEOUT") { c.write_timeout = secs("INFRAON_WRITE_TIMEOUT", &v)?; }
        if matches!(env("INFRAON_QUIET").as_deref(), Some("1") | Some("true")) { c.quiet = true; }

        let mut it = args.into_iter();
        while let Some(a) = it.next() {
            let mut value = |name: &str| it.next().ok_or_else(|| format!("{name} needs a value"));
            match a.as_str() {
                "--dir" => c.updates_dir = value("--dir")?.into(),
                "--downloads-dir" => c.downloads_dir = value("--downloads-dir")?.into(),
                "--listen" => c.listen = value("--listen")?,
                "--workers" => workers = Some(num("--workers", &value("--workers")?, 1, 512)? as usize),
                "--queue" => queue = Some(num("--queue", &value("--queue")?, 1, 100_000)? as usize),
                "--idle-timeout" => c.idle_timeout = secs("--idle-timeout", &value("--idle-timeout")?)?,
                "--header-timeout" => c.header_timeout = secs("--header-timeout", &value("--header-timeout")?)?,
                "--write-timeout" => c.write_timeout = secs("--write-timeout", &value("--write-timeout")?)?,
                "--quiet" => c.quiet = true,
                other => return Err(format!("unknown argument {other}")),
            }
        }
        if let Some(w) = workers { c.workers = w; c.queue = w * 8; }
        if let Some(q) = queue { c.queue = q; }
        Ok(c)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(args: &[&str], env: &[(&str, &str)]) -> Result<Config, String> {
        let env: Vec<(String, String)> = env.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
        Config::parse(args.iter().map(|s| s.to_string()), move |k| env.iter().find(|(n, _)| n == k).map(|(_, v)| v.clone()))
    }

    #[test]
    fn flags_override_env_and_defaults() {
        let c = parse(&["--listen", "127.0.0.1:9"], &[("INFRAON_UPDATE_LISTEN", "0.0.0.0:1"), ("INFRAON_UPDATE_DIR", "/x")]).unwrap();
        assert_eq!(c.listen, "127.0.0.1:9");
        assert_eq!(c.updates_dir, PathBuf::from("/x"));
        assert_eq!(parse(&[], &[]).unwrap().downloads_dir, PathBuf::from("./downloads"));
    }

    #[test]
    fn workers_scale_the_queue_unless_set() {
        assert_eq!(parse(&["--workers", "5"], &[]).unwrap().queue, 40);
        assert_eq!(parse(&["--workers", "5", "--queue", "3"], &[]).unwrap().queue, 3);
    }

    #[test]
    fn rejects_bad_values() {
        for bad in [&["--workers", "0"][..], &["--workers", "x"], &["--idle-timeout", "0"], &["--nope"], &["--dir"]] {
            assert!(parse(bad, &[]).is_err(), "{bad:?}");
        }
        assert!(parse(&[], &[("INFRAON_WORKERS", "9999")]).is_err());
    }
}
