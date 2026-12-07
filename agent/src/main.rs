//! kumoagent - runs KumoPortal jobs as root on the KumoMTA server.
//!
//! Why: PHP-FPM requests are short-lived and run as www-data. Deploys, restarts and
//! certificate requests take minutes and need root. The PHP backend only *queues* a job;
//! this small daemon (systemd, root) runs it and streams the output to a file that PHP reads.
//!
//! Spool layout (default /var/lib/kumoportal/agent, override with KUMOAGENT_SPOOL):
//!   queue/<id>.sh        job script written by PHP (atomically: write .tmp, then rename)
//!   queue/<id>.timeout   optional, seconds (default 3600)
//!   queue/<id>.cancel    created by PHP to cancel a queued or running job
//!   out/<id>.log         combined stdout+stderr, appended live
//!   out/<id>.exit        exit code when finished ("124" = timeout, "130" = cancelled)
//!
//! Only files owned by the spool directory's owner are accepted (so only the portal user
//! can queue work). Job ids must be digits. Uses only the Rust standard library.

use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::thread::sleep;
use std::time::{Duration, Instant};

const MAX_PARALLEL: usize = 4;

struct Running {
    child: Child,
    started: Instant,
    timeout: Duration,
}

fn spool() -> PathBuf {
    PathBuf::from(std::env::var("KUMOAGENT_SPOOL").unwrap_or_else(|_| "/var/lib/kumoportal/agent".into()))
}

fn log(msg: &str) {
    eprintln!("kumoagent: {msg}");
}

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 20 && id.bytes().all(|b| b.is_ascii_digit())
}

fn finish(out: &Path, id: &str, code: i32, note: &str) {
    if !note.is_empty() {
        if let Ok(mut f) = OpenOptions::new().append(true).create(true).open(out.join(format!("{id}.log"))) {
            let _ = writeln!(f, "\n{note}");
        }
    }
    let tmp = out.join(format!("{id}.exit.tmp"));
    if fs::write(&tmp, format!("{code}\n")).is_ok() {
        let _ = fs::rename(&tmp, out.join(format!("{id}.exit")));
    }
}

fn kill_group(child: &Child) {
    // the job runs in its own process group, so kill the whole tree (bash + children)
    let _ = Command::new("kill").args(["-KILL", "--", &format!("-{}", child.id())]).status();
}

fn start(q: &Path, out: &Path, id: &str) -> Option<Running> {
    let script = q.join(format!("{id}.sh"));
    let timeout = fs::read_to_string(q.join(format!("{id}.timeout")))
        .ok()
        .and_then(|s| s.trim().parse::<u64>().ok())
        .unwrap_or(3600)
        .clamp(5, 6 * 3600);
    let running = out.join(format!("{id}.sh"));
    if fs::rename(&script, &running).is_err() {
        return None;
    }
    let _ = fs::remove_file(q.join(format!("{id}.timeout")));
    let logf = match File::create(out.join(format!("{id}.log"))) {
        Ok(f) => f,
        Err(e) => {
            log(&format!("job {id}: cannot create log: {e}"));
            return None;
        }
    };
    let _ = fs::set_permissions(out.join(format!("{id}.log")), fs::Permissions::from_mode(0o640));
    let err = logf.try_clone().ok()?;
    match Command::new("bash")
        .arg(&running)
        .stdin(Stdio::null())
        .stdout(Stdio::from(logf))
        .stderr(Stdio::from(err))
        .process_group(0)
        .spawn()
    {
        Ok(child) => {
            log(&format!("job {id}: started (timeout {timeout}s)"));
            Some(Running { child, started: Instant::now(), timeout: Duration::from_secs(timeout) })
        }
        Err(e) => {
            finish(out, id, 127, &format!("kumoagent: cannot start bash: {e}"));
            None
        }
    }
}

fn queued(q: &Path, owner: u32) -> Vec<String> {
    let mut ids: Vec<String> = fs::read_dir(q)
        .map(|rd| {
            rd.flatten()
                .filter_map(|e| {
                    let name = e.file_name().into_string().ok()?;
                    let id = name.strip_suffix(".sh")?.to_string();
                    let md = e.metadata().ok()?;
                    (valid_id(&id) && md.is_file() && md.uid() == owner).then_some(id)
                })
                .collect()
        })
        .unwrap_or_default();
    ids.sort_by_key(|s| s.parse::<u64>().unwrap_or(0));
    ids
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.get(1).map(String::as_str) == Some("--version") {
        println!("kumoagent {}", env!("CARGO_PKG_VERSION"));
        return;
    }
    let root = spool();
    let (q, out) = (root.join("queue"), root.join("out"));
    for d in [&q, &out] {
        if let Err(e) = fs::create_dir_all(d) {
            log(&format!("cannot create {}: {e}", d.display()));
            std::process::exit(1);
        }
    }
    let owner = fs::metadata(&q).map(|m| m.uid()).unwrap_or(0);
    log(&format!("watching {} (accepting jobs owned by uid {owner})", q.display()));
    let once = args.get(1).map(String::as_str) == Some("--once"); // for tests: run until idle
    let mut jobs: HashMap<String, Running> = HashMap::new();
    loop {
        // start new jobs
        for id in queued(&q, owner) {
            if jobs.len() >= MAX_PARALLEL || jobs.contains_key(&id) {
                break;
            }
            if q.join(format!("{id}.cancel")).exists() {
                let _ = fs::remove_file(q.join(format!("{id}.sh")));
                let _ = fs::remove_file(q.join(format!("{id}.cancel")));
                finish(&out, &id, 130, "kumoagent: cancelled before start");
                continue;
            }
            if let Some(r) = start(&q, &out, &id) {
                jobs.insert(id, r);
            }
        }
        // check running jobs
        let mut done = vec![];
        for (id, r) in jobs.iter_mut() {
            if q.join(format!("{id}.cancel")).exists() {
                kill_group(&r.child);
                let _ = r.child.wait();
                let _ = fs::remove_file(q.join(format!("{id}.cancel")));
                finish(&out, id, 130, "kumoagent: job cancelled");
                done.push(id.clone());
            } else if r.started.elapsed() > r.timeout {
                kill_group(&r.child);
                let _ = r.child.wait();
                finish(&out, id, 124, &format!("kumoagent: timed out after {}s", r.timeout.as_secs()));
                done.push(id.clone());
            } else if let Ok(Some(st)) = r.child.try_wait() {
                finish(&out, id, st.code().unwrap_or(1), "");
                done.push(id.clone());
            }
        }
        for id in done {
            let _ = fs::remove_file(out.join(format!("{id}.sh")));
            log(&format!("job {id}: finished"));
            jobs.remove(&id);
        }
        if once && jobs.is_empty() && queued(&q, owner).is_empty() {
            return;
        }
        sleep(Duration::from_millis(250));
    }
}
