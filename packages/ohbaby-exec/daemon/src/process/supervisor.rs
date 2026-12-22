// The supervisor is single-threaded. Only it waits for adopted orphans;
// Tokio in the worker waits for command leaders.
use std::io;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

static SUPERVISED: AtomicBool = AtomicBool::new(false);
const CHILDREN: &str = "/proc/thread-self/children";

pub(super) fn active() -> bool {
    SUPERVISED.load(Ordering::Relaxed)
}

/// Call once, before constructing Tokio or starting any threads.
pub fn supervise() {
    if std::fs::read(CHILDREN).is_err() {
        return;
    }
    // The child restores the inherited mask before registering its own
    // signal handlers. It does not inherit PR_SET_CHILD_SUBREAPER.
    unsafe {
        let mut set = std::mem::zeroed();
        let mut old = std::mem::zeroed();
        libc::sigemptyset(&mut set);
        for sig in [libc::SIGCHLD, libc::SIGINT, libc::SIGHUP, libc::SIGTERM] {
            libc::sigaddset(&mut set, sig);
        }
        if libc::sigprocmask(libc::SIG_BLOCK, &set, &mut old) != 0 {
            return;
        }
        if libc::prctl(libc::PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) == 0 {
            match libc::fork() {
                -1 => {
                    libc::prctl(libc::PR_SET_CHILD_SUBREAPER, 0, 0, 0, 0);
                }
                0 => SUPERVISED.store(true, Ordering::Relaxed),
                worker => std::process::exit(monitor(worker, &set)),
            }
        }
        libc::sigprocmask(libc::SIG_SETMASK, &old, std::ptr::null_mut());
    }
}

fn monitor(worker: libc::pid_t, signals: &libc::sigset_t) -> i32 {
    let mut exit = None;
    let mut stopping: Option<Instant> = None;
    let mut adopted = None;
    loop {
        loop {
            let mut status = 0;
            // WNOHANG returns zero when a child is still alive. Only ECHILD
            // proves that there are no descendants left to adopt.
            let pid = unsafe { libc::waitpid(-1, &mut status, libc::WNOHANG) };
            if pid == 0 {
                break;
            }
            if pid < 0 {
                if io::Error::last_os_error().kind() == io::ErrorKind::Interrupted {
                    continue;
                }
                return exit.unwrap_or(1);
            }
            if pid == worker {
                exit = Some(if libc::WIFEXITED(status) {
                    libc::WEXITSTATUS(status)
                } else {
                    128 + libc::WTERMSIG(status)
                });
            }
        }
        if let Some(code) = exit {
            let elapsed = adopted.get_or_insert_with(Instant::now).elapsed();
            if elapsed > Duration::from_millis(500) {
                return code;
            }
            let sig = if elapsed > super::GRACE {
                libc::SIGKILL
            } else {
                libc::SIGTERM
            };
            // No other thread reaps these direct children between listing
            // and signalling, so their PIDs cannot have been recycled.
            if let Ok(pids) = std::fs::read_to_string(CHILDREN) {
                for pid in pids
                    .split_whitespace()
                    .filter_map(|s| s.parse::<i32>().ok())
                {
                    if pid > 1 {
                        unsafe { libc::kill(pid, sig) };
                    }
                }
            }
        } else if let Some(start) = stopping
            && start.elapsed() > crate::SHUTDOWN + Duration::from_millis(200)
        {
            unsafe { libc::kill(worker, libc::SIGKILL) };
            if start.elapsed() > crate::SHUTDOWN + Duration::from_millis(500) {
                return 1;
            }
        }
        let tick = libc::timespec {
            tv_sec: 0,
            tv_nsec: 20_000_000,
        };
        let wait = if stopping.is_some() || exit.is_some() {
            &tick as *const _
        } else {
            std::ptr::null()
        };
        // Sleep until a child exits or the caller requests shutdown. A short
        // timer is needed only while enforcing the shutdown deadline.
        let sig = unsafe { libc::sigtimedwait(signals, std::ptr::null_mut(), wait) };
        if matches!(sig, libc::SIGINT | libc::SIGHUP | libc::SIGTERM)
            && exit.is_none()
            && stopping.is_none()
        {
            stopping = Some(Instant::now());
            unsafe { libc::kill(worker, sig) };
        }
    }
}
