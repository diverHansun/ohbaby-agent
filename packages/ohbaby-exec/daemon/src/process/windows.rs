use std::io;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::process::ExitStatus;
use std::ptr::{null, null_mut};
use tokio::process::{Child, Command};
use windows_sys::Win32::{
    Foundation::INVALID_HANDLE_VALUE,
    System::{
        Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, TH32CS_SNAPTHREAD, THREADENTRY32, Thread32First, Thread32Next,
        },
        JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
            JOBOBJECT_BASIC_ACCOUNTING_INFORMATION, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
            JobObjectBasicAccountingInformation, JobObjectExtendedLimitInformation,
            QueryInformationJobObject, SetInformationJobObject, TerminateJobObject,
        },
        Threading::{
            CREATE_NO_WINDOW, CREATE_SUSPENDED, OpenThread, ResumeThread, THREAD_SUSPEND_RESUME,
        },
    },
};

pub(super) const MODE: &str = "windowsJob";
pub(super) struct Group(OwnedHandle);

pub(super) fn spawn(cmd: &mut Command) -> io::Result<(Child, Group)> {
    // Null security attributes make the job handle non-inheritable.
    let job = unsafe {
        let raw = CreateJobObjectW(null(), null());
        if raw.is_null() {
            return Err(io::Error::last_os_error());
        }
        let handle = OwnedHandle::from_raw_handle(raw);
        let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if SetInformationJobObject(
            raw,
            JobObjectExtendedLimitInformation,
            (&raw const info).cast(),
            size_of_val(&info) as u32,
        ) == 0
        {
            return Err(io::Error::last_os_error());
        }
        handle
    };
    let child = spawn_in_job(cmd, &job)?;
    Ok((child, Group(job)))
}

fn spawn_in_job(cmd: &mut Command, job: &OwnedHandle) -> io::Result<Child> {
    // Any failure before resume drops the kill-on-drop child and the job.
    let child = cmd
        .creation_flags(CREATE_NO_WINDOW | CREATE_SUSPENDED)
        .spawn()?;
    let handle = child.raw_handle().expect("unreaped child");
    if unsafe { AssignProcessToJobObject(job.as_raw_handle(), handle) } == 0 {
        return Err(io::Error::last_os_error());
    }
    resume(child.id().expect("unreaped child"))?;
    Ok(child)
}

#[cfg(test)]
#[tokio::test]
async fn failed_job_assignment_never_runs_the_command() {
    let dir = tempfile::tempdir().unwrap();
    let mut cmd = Command::new("cmd.exe");
    cmd.current_dir(dir.path())
        .args(["/d", "/c", "echo ran > marker"])
        .kill_on_drop(true);
    // A real handle of the wrong object type forces AssignProcessToJobObject
    // to fail without modifying the runner's own job.
    let wrong_job: OwnedHandle = std::fs::File::create(dir.path().join("file"))
        .unwrap()
        .into();
    assert!(spawn_in_job(&mut cmd, &wrong_job).is_err());
    let marker = dir.path().join("marker");
    assert!(!marker.exists());
    let (mut child, _job) = spawn(&mut cmd).unwrap();
    assert!(child.wait().await.unwrap().success());
    assert!(marker.exists());
}

// std::process does not retain the primary thread handle. A newly created
// suspended child has not run any code yet and has only its primary thread.
fn resume(pid: u32) -> io::Result<()> {
    unsafe {
        let raw = CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0);
        if raw == INVALID_HANDLE_VALUE {
            return Err(io::Error::last_os_error());
        }
        let _snapshot = OwnedHandle::from_raw_handle(raw);
        let mut entry = THREADENTRY32::default();
        entry.dwSize = size_of_val(&entry) as u32;
        let mut found = Thread32First(raw, &mut entry);
        while found != 0 {
            if entry.th32OwnerProcessID == pid {
                let thread = OpenThread(THREAD_SUSPEND_RESUME, 0, entry.th32ThreadID);
                if thread.is_null() {
                    return Err(io::Error::last_os_error());
                }
                let _thread = OwnedHandle::from_raw_handle(thread);
                if ResumeThread(thread) != 1 {
                    return Err(io::Error::other("unable to resume suspended command"));
                }
                return Ok(());
            }
            found = Thread32Next(raw, &mut entry);
        }
        Err(io::Error::last_os_error())
    }
}

pub(super) fn terminate_main(child: &mut Child) {
    let _ = child.start_kill();
}

impl Group {
    pub(super) fn empty(&self) -> bool {
        let mut counts = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION::default();
        let ok = unsafe {
            QueryInformationJobObject(
                self.0.as_raw_handle(),
                JobObjectBasicAccountingInformation,
                (&raw mut counts).cast(),
                size_of_val(&counts) as u32,
                null_mut(),
            )
        };
        ok != 0 && counts.ActiveProcesses == 0
    }

    pub(super) fn terminate(&self, _force: bool) -> bool {
        unsafe { TerminateJobObject(self.0.as_raw_handle(), 1) != 0 }
    }
}

pub(super) fn signal(_: &ExitStatus) -> Option<&'static str> {
    None
}
