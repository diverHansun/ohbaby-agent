//! Independent processes, real executable copies and OS file locks.
use serde_json::Value;
use std::fs::{self, File, TryLockError};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

const A: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const B: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const SOURCE: &str = env!("CARGO_BIN_EXE_ohbaby-exec");

fn binary(root: &Path, id: &str) -> PathBuf {
    root.join("copies")
        .join(id)
        .join(Path::new(SOURCE).file_name().unwrap())
}

fn lock(root: &Path, id: &str) -> PathBuf {
    root.join("locks").join(format!("{id}.lock"))
}

fn setup(ids: &[&str]) -> tempfile::TempDir {
    let root = tempfile::Builder::new()
        .prefix("installation test ")
        .tempdir()
        .unwrap();
    fs::create_dir(root.path().join("locks")).unwrap();
    for id in ids {
        let file = binary(root.path(), id);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::copy(SOURCE, file).unwrap();
        File::create_new(lock(root.path(), id)).unwrap();
    }
    root
}

fn command(root: &Path, id: &str, mode: &str) -> Command {
    let mut cmd = Command::new(binary(root, id));
    cmd.arg(mode)
        .arg(root)
        .arg(id)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped());
    cmd
}

fn greeting() -> Vec<u8> {
    let frame = br#"{"type":"request","id":1,"op":"hello","params":{"protocol":1}}"#;
    [&(frame.len() as u32).to_be_bytes()[..], frame].concat()
}

fn hello(child: &mut Child) -> Value {
    child
        .stdin
        .as_mut()
        .unwrap()
        .write_all(&greeting())
        .unwrap();
    let mut header = [0; 4];
    let out = child.stdout.as_mut().unwrap();
    out.read_exact(&mut header).unwrap();
    let size = u32::from_be_bytes(header) as usize;
    assert!((1..=65532).contains(&size));
    let mut buf = vec![0; size];
    out.read_exact(&mut buf).unwrap();
    let reply: Value = serde_json::from_slice(&buf).unwrap();
    assert_eq!(reply["type"], "result");
    reply["value"].clone()
}

fn in_use(path: &Path) -> bool {
    let file = File::options().read(true).write(true).open(path).unwrap();
    match file.try_lock() {
        Ok(()) => false,
        Err(TryLockError::WouldBlock) => true,
        Err(e) => panic!("{e:?}"),
    }
}

fn wait_until(mut condition: impl FnMut() -> bool) {
    let start = Instant::now();
    while !condition() {
        assert!(start.elapsed() < Duration::from_secs(5), "timed out");
        std::thread::sleep(Duration::from_millis(5));
    }
}

#[test]
fn shared_until_last_exit() {
    let dir = setup(&[A]);
    let root = dir.path();
    let usage = lock(root, A);
    let mut one = command(root, A, "--managed").spawn().unwrap();
    let mut two = command(root, A, "--managed").spawn().unwrap();
    assert_eq!(hello(&mut one)["protocol"], 1);
    hello(&mut two);
    assert!(in_use(&usage));
    assert!(one.wait().unwrap().success());
    assert!(in_use(&usage));
    two.kill().unwrap();
    two.wait().unwrap();
    drop(two);
    wait_until(|| !in_use(&usage));
}

#[test]
fn missing_lock_wrong_image_and_bad_arguments_never_enter_the_protocol() {
    let dir = setup(&[A, B]);
    let root = dir.path();
    fs::remove_file(lock(root, A)).unwrap();
    for (mode, arg, id) in [
        ("--managed", root, A),
        ("--managed", root, B),
        ("--managed", root, "../id"),
        ("--managed", Path::new("."), A),
        ("--other", root, A),
    ] {
        let mut child = Command::new(binary(root, A))
            .arg(mode)
            .arg(arg)
            .arg(id)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let _ = child.stdin.take().unwrap().write_all(&greeting());
        let out = child.wait_with_output().unwrap();
        assert!(!out.status.success() && out.stdout.is_empty());
    }
    assert!(!lock(root, A).exists());
    assert!(!root.join("install.json").exists());
}

#[cfg(target_os = "linux")]
fn has_open(pid: u32, path: &Path) -> bool {
    fs::read_dir(format!("/proc/{pid}/fd"))
        .unwrap()
        .flatten()
        .any(|entry| entry.path().read_link().is_ok_and(|p| p == path))
}

#[cfg(target_os = "macos")]
fn has_open(pid: u32, path: &Path) -> bool {
    Command::new("/usr/sbin/lsof")
        .args(["-a", "-p", &pid.to_string()])
        .arg(path)
        .output()
        .unwrap()
        .status
        .success()
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
fn original_directory_and_lock_must_still_match_after_obtaining_the_lock() {
    for replace_lock in [false, true] {
        let dir = setup(&[A]);
        let root = dir.path();
        let path = lock(root, A);
        let guard = File::open(&path).unwrap();
        guard.lock().unwrap();
        let mut child = command(root, A, "--managed")
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        // The program has been loaded. Hold it at the shared lock before
        // replacing the path with a different inode containing the same bytes.
        wait_until(|| has_open(child.id(), &path));
        assert!(child.try_wait().unwrap().is_none());
        if replace_lock {
            fs::remove_file(&path).unwrap();
            File::create_new(&path).unwrap();
        } else {
            let program = binary(root, A);
            let folder = program.parent().unwrap();
            fs::rename(folder, root.join("moved")).unwrap();
            fs::create_dir(folder).unwrap();
            fs::copy(SOURCE, &program).unwrap();
        }
        child.stdin.take().unwrap().write_all(&greeting()).unwrap();
        drop(guard);
        let out = child.wait_with_output().unwrap();
        assert!(!out.status.success() && out.stdout.is_empty());
        assert!(String::from_utf8_lossy(&out.stderr).contains("Invalid executor installation"));
    }
}

#[cfg(target_os = "linux")]
#[test]
fn either_linux_process_keeps_the_usage_lock_alone() {
    for kill_supervisor in [true, false] {
        let dir = setup(&[A]);
        let root = dir.path();
        let mut child = command(root, A, "--managed").spawn().unwrap();
        let info = hello(&mut child);
        if info["cleanupMode"] == "processGroup" {
            assert!(child.wait().unwrap().success());
            return;
        }
        let parent = child.id();
        let workers = fs::read_to_string(format!("/proc/{parent}/task/{parent}/children")).unwrap();
        let worker = workers.trim().parse::<i32>().unwrap();
        if kill_supervisor {
            child.kill().unwrap();
            child.wait().unwrap();
            assert!(in_use(&lock(root, A)));
            assert_eq!(unsafe { libc::kill(worker, libc::SIGKILL) }, 0);
        } else {
            // Keep the supervisor from immediately reaping and exiting.
            let stopped = |pid, state| {
                fs::read_to_string(format!("/proc/{pid}/status"))
                    .unwrap()
                    .lines()
                    .any(|line| line.starts_with("State:") && line.contains(state))
            };
            assert_eq!(unsafe { libc::kill(parent as i32, libc::SIGSTOP) }, 0);
            wait_until(|| stopped(parent as i32, "(stopped)"));
            assert_eq!(unsafe { libc::kill(worker, libc::SIGKILL) }, 0);
            wait_until(|| stopped(worker, "(zombie)"));
            assert!(in_use(&lock(root, A)));
            child.kill().unwrap();
            child.wait().unwrap();
        }
        wait_until(|| !in_use(&lock(root, A)));
    }
}
