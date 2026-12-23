//! Command-line entry point: parse settings, bind, install signal handlers, serve until SIGINT/SIGTERM.
//! See lib.rs for the design and config.rs for the settings.

use infraon_update_server::config::{Config, USAGE};
use infraon_update_server::files::{DOWNLOADS_PREFIX, UPDATES_PREFIX};
use infraon_update_server::Server;
use std::sync::atomic::{AtomicBool, Ordering};

static STOP: AtomicBool = AtomicBool::new(false);

#[cfg(unix)]
fn install_signal_handlers() {
    extern "C" fn on_signal(_: i32) { STOP.store(true, Ordering::SeqCst); }
    extern "C" { fn signal(signum: i32, handler: usize) -> usize; }
    // SAFETY: the handler only stores to an atomic, which is async-signal-safe. SIGINT = 2, SIGTERM = 15.
    unsafe {
        signal(2, on_signal as *const () as usize);
        signal(15, on_signal as *const () as usize);
    }
}
#[cfg(not(unix))]
fn install_signal_handlers() {}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.iter().any(|a| a == "-h" || a == "--help") {
        println!("{USAGE}");
        return;
    }
    let cfg = Config::parse(args, |k| std::env::var(k).ok()).unwrap_or_else(|e| fail(&format!("{e}\n\n{USAGE}")));
    for (what, dir) in [("releases", &cfg.updates_dir), ("downloads", &cfg.downloads_dir)] {
        if !dir.is_dir() { eprintln!("warning: {what} directory {} does not exist yet", dir.display()); }
    }
    let server = Server::bind(cfg.clone()).unwrap_or_else(|e| fail(&format!("cannot listen on {}: {e}", cfg.listen)));
    install_signal_handlers();
    eprintln!(
        "listening on http://{}  releases {} ({UPDATES_PREFIX})  downloads {} ({DOWNLOADS_PREFIX})  workers {} queue {}",
        server.local_addr().map(|a| a.to_string()).unwrap_or_default(), cfg.updates_dir.display(), cfg.downloads_dir.display(), cfg.workers, cfg.queue,
    );
    server.serve(&STOP);
    eprintln!("stopped");
}

fn fail(msg: &str) -> ! {
    eprintln!("infraon-update-server: {msg}");
    std::process::exit(2);
}
