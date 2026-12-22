use std::io;
use std::os::unix::process::ExitStatusExt;
use std::process::ExitStatus;
use tokio::process::{Child, Command};

pub(super) const MODE: &str = "processGroup";

pub(super) struct Group(libc::pid_t);

pub(super) fn spawn(cmd: &mut Command) -> io::Result<(Child, Group)> {
    let child = cmd.process_group(0).spawn()?;
    let pid = child.id().expect("unreaped child") as libc::pid_t;
    Ok((child, Group(pid)))
}

pub(super) fn terminate_main(child: &mut Child) {
    if let Some(pid) = child.id() {
        // The direct child stays ours until wait() reaps it.
        unsafe { libc::kill(pid as libc::pid_t, libc::SIGTERM) };
    }
}

impl Group {
    pub(super) fn empty(&mut self) -> bool {
        // Signal zero only probes existence. EPERM is not evidence of exit.
        if self.0 > 1
            && unsafe { libc::kill(-self.0, 0) } == -1
            && io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
        {
            self.0 = 0;
        }
        self.0 == 0
    }

    pub(super) fn terminate(&self, force: bool) -> bool {
        let sig = if force { libc::SIGKILL } else { libc::SIGTERM };
        self.0 > 1 && unsafe { libc::kill(-self.0, sig) == 0 }
    }
}

impl Drop for Group {
    fn drop(&mut self) {
        // A task can be aborted at the channel's hard shutdown deadline.
        self.terminate(true);
    }
}

pub(super) fn signal(status: &ExitStatus) -> Option<&'static str> {
    Some(match status.signal()? {
        libc::SIGHUP => "SIGHUP",
        libc::SIGINT => "SIGINT",
        libc::SIGQUIT => "SIGQUIT",
        libc::SIGILL => "SIGILL",
        libc::SIGTRAP => "SIGTRAP",
        libc::SIGABRT => "SIGABRT",
        libc::SIGBUS => "SIGBUS",
        libc::SIGFPE => "SIGFPE",
        libc::SIGKILL => "SIGKILL",
        libc::SIGUSR1 => "SIGUSR1",
        libc::SIGSEGV => "SIGSEGV",
        libc::SIGUSR2 => "SIGUSR2",
        libc::SIGPIPE => "SIGPIPE",
        libc::SIGALRM => "SIGALRM",
        libc::SIGTERM => "SIGTERM",
        libc::SIGXCPU => "SIGXCPU",
        libc::SIGXFSZ => "SIGXFSZ",
        libc::SIGSYS => "SIGSYS",
        _ => "UNKNOWN",
    })
}
