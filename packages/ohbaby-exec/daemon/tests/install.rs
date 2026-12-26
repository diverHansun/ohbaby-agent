//! Independent processes, real executable copies and OS file locks.
use serde_json::{Value, json};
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
    let info = hello(&mut one);
    assert_eq!(info["protocol"], 1);
    assert_eq!(
        Path::new(info["ohbabyHome"].as_str().unwrap())
            .canonicalize()
            .unwrap(),
        root.parent().unwrap().canonicalize().unwrap(),
    );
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
            // Child::wait closes the piped stdin, which would also stop the
            // surviving worker. Keep it open through the lock assertion.
            let _input = child.stdin.take().unwrap();
            child.kill().unwrap();
            child.wait().unwrap();
            assert!(has_open(worker as u32, &lock(root, A)));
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

const C: &str = "cccccccccccccccccccccccccccccccc";
const D: &str = "dddddddddddddddddddddddddddddddd";

fn entry(id: &str) -> Value {
    let platform = match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        os => os,
    };
    let arch = match std::env::consts::ARCH {
        "aarch64" => "arm64",
        "x86_64" => "x64",
        cpu => cpu,
    };
    json!({
        "id":id, "version":env!("CARGO_PKG_VERSION"), "platform":platform, "arch":arch,
        "path": format!("copies/{}/ohbaby-exec{}", id, std::env::consts::EXE_SUFFIX),
        "sha256":"b".repeat(64),
    })
}

fn publish(
    candidate: &str,
    current: Option<&str>,
    previous: Option<&str>,
    keep: Option<&str>,
) -> Value {
    json!({"op":"publish", "candidate":entry(candidate), "current":current, "previous":previous, "keep":keep})
}

fn record(root: &Path) -> Value {
    serde_json::from_slice(&fs::read(root.join("install.json")).unwrap()).unwrap()
}

fn send(mut child: Child, action: &Value) -> Child {
    serde_json::to_writer(child.stdin.take().unwrap(), action).unwrap();
    child
}

fn status(child: Child) -> String {
    let out = child.wait_with_output().unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let reply: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(reply.as_object().unwrap().len(), 1);
    reply["status"].as_str().unwrap().to_owned()
}

fn maintain(root: &Path, id: &str, action: &Value) -> String {
    status(send(
        command(root, id, "--maintain").spawn().unwrap(),
        action,
    ))
}

#[test]
fn concurrent_repair_keeps_the_healthy_backup_and_never_adopts_the_loser() {
    let dir = setup(&[A, B, C, D]);
    let root = dir.path();
    assert_eq!(maintain(root, A, &publish(A, None, None, None)), "ok");
    let reader = File::open(root.join("install.json")).unwrap();
    assert_eq!(maintain(root, B, &publish(B, Some(A), None, Some(A))), "ok");
    let earlier: Value = serde_json::from_reader(reader).unwrap();
    assert_eq!(earlier["current"]["id"], A);
    assert_eq!(record(root)["current"]["id"], B);
    let c = command(root, C, "--maintain").spawn().unwrap();
    let d = command(root, D, "--maintain").spawn().unwrap();
    wait_until(|| in_use(&lock(root, C)) && in_use(&lock(root, D)));
    assert!(
        !in_use(&root.join("install.lock")),
        "no installation lock while reading stdin"
    );
    let repair = |id| publish(id, Some(B), Some(A), Some(A));
    let c = send(c, &repair(C));
    let d = send(d, &repair(D));
    let mut statuses = [status(c), status(d)];
    statuses.sort();
    assert!(matches!(statuses[0].as_str(), "busy" | "changed"));
    assert_eq!(statuses[1], "ok");
    let after = record(root);
    let (winner, loser) = if after["current"]["id"] == C {
        (C, D)
    } else {
        (D, C)
    };
    assert_eq!(
        after,
        json!({"format":1, "current":entry(winner), "previous":entry(A), "pendingCleanup":[B]})
    );
    assert_eq!(maintain(root, loser, &repair(loser)), "changed");
    assert_eq!(
        maintain(root, loser, &publish(loser, Some(winner), None, None)),
        "changed"
    );
    assert_eq!(record(root), after);
    assert!(binary(root, loser).exists() && lock(root, loser).exists());
}

#[test]
fn fallback_is_protected_and_registered_before_handshake_without_switching_versions() {
    let dir = setup(&[A, B, C]);
    let root = dir.path();
    assert_eq!(maintain(root, A, &publish(A, None, None, None)), "ok");
    let mut child = command(root, B, "--managed")
        .arg("--fallback")
        .spawn()
        .unwrap();
    wait_until(|| record(root)["pendingCleanup"] == json!([B]));
    assert!(in_use(&lock(root, B)));
    hello(&mut child);
    assert_eq!(maintain(root, C, &publish(C, Some(A), None, Some(A))), "ok");
    assert_eq!(
        record(root),
        json!({"format":1, "current":entry(C), "previous":entry(A), "pendingCleanup":[B]})
    );
    assert!(child.wait().unwrap().success());
    assert!(!in_use(&lock(root, B)));
}

#[test]
fn interrupted_input_and_busy_installation_do_not_switch_or_register() {
    let dir = setup(&[A, B]);
    let root = dir.path();
    let mut child = command(root, A, "--maintain").spawn().unwrap();
    serde_json::to_writer(child.stdin.as_mut().unwrap(), &publish(A, None, None, None)).unwrap();
    wait_until(|| in_use(&lock(root, A)));
    child.kill().unwrap();
    child.wait().unwrap();
    assert!(!in_use(&lock(root, A)));
    let guard = File::create_new(root.join("install.lock")).unwrap();
    guard.lock().unwrap();
    assert_eq!(maintain(root, A, &publish(A, None, None, None)), "busy");
    let mut fallback = command(root, B, "--managed")
        .arg("--fallback")
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let _ = fallback.stdin.take().unwrap().write_all(&greeting());
    let out = fallback.wait_with_output().unwrap();
    assert_eq!(out.status.code(), Some(46));
    assert!(out.stdout.is_empty());
    assert!(!root.join("install.json").exists());
    assert!(!in_use(&lock(root, B)));
    drop(guard);
    assert_eq!(maintain(root, A, &publish(A, None, None, None)), "ok");
    let mut retry = command(root, B, "--managed")
        .arg("--fallback")
        .spawn()
        .unwrap();
    hello(&mut retry);
    assert!(retry.wait().unwrap().success());
    assert_eq!(record(root)["pendingCleanup"], json!([B]));

    // A duplicate registration is a data error, never a retryable lock miss.
    let denied = command(root, B, "--managed")
        .arg("--fallback")
        .output()
        .unwrap();
    assert_eq!(denied.status.code(), Some(1));
    assert!(denied.stdout.is_empty());
    assert_eq!(record(root)["pendingCleanup"], json!([B]));
}

fn reject(root: &Path, id: &str, bytes: &[u8]) {
    let mut child = command(root, id, "--maintain")
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let _ = child.stdin.take().unwrap().write_all(bytes);
    let out = child.wait_with_output().unwrap();
    assert!(!out.status.success() && out.stdout.is_empty());
}

#[test]
fn refuse_unknown_records_and_invalid_publication_without_mutation() {
    let dir = setup(&[A]);
    let root = dir.path();
    let path = root.join("install.json");
    let request = publish(A, None, None, None);
    let mut bad_version = entry(B);
    bad_version["version"] = json!("01.0.0");
    for invalid in [
        json!([1, null, null, []]),
        json!({"format":1, "current":bad_version,"previous":null,"pendingCleanup":[]}),
        json!({"format":2, "current":null,"previous":null,"pendingCleanup":[]}),
        json!({"format":1, "current":null,"pendingCleanup":[]}),
        json!({"format":1, "current":null,"previous":null,"pendingCleanup":[], "other":42}),
        json!({"format":1, "current":null,"previous":null,"pendingCleanup":[B,B]}),
        json!({"format":1, "current":null,"previous":null,"pendingCleanup":["../file"]}),
        json!({"format":1, "current":entry(B),"previous":null,"pendingCleanup":[B]}),
        Value::Null,
    ] {
        let bytes = if invalid.is_null() {
            b"{".to_vec()
        } else {
            serde_json::to_vec(&invalid).unwrap()
        };
        fs::write(&path, &bytes).unwrap();
        reject(root, A, &serde_json::to_vec(&request).unwrap());
        assert_eq!(fs::read(&path).unwrap(), bytes);
    }
    fs::remove_file(&path).unwrap();
    let mut invalid = request.clone();
    invalid.as_object_mut().unwrap().remove("current");
    reject(root, A, &serde_json::to_vec(&invalid).unwrap());
    for (field, value) in [
        ("path", "../other"),
        ("id", B),
        ("sha256", "42"),
        ("version", "99.99.99"),
        ("arch", "other"),
    ] {
        let mut invalid = request.clone();
        invalid["candidate"][field] = json!(value);
        reject(root, A, &serde_json::to_vec(&invalid).unwrap());
    }
    reject(root, A, format!("{request} {request}").as_bytes());
    reject(
        root,
        A,
        format!("{request}{}", " ".repeat(64 * 1024)).as_bytes(),
    );
    reject(
        root,
        A,
        &serde_json::to_vec(&publish(A, None, None, Some(B))).unwrap(),
    );
    assert!(!path.exists());
}

fn collect(id: &str) -> Value {
    json!({"op":"collect", "id":id})
}

#[test]
fn old_copy_survives_two_upgrades_until_its_last_user_exits() {
    let dir = setup(&[A, B, C, D]);
    let root = dir.path();
    assert_eq!(maintain(root, A, &publish(A, None, None, None)), "ok");
    let mut first = command(root, A, "--managed").spawn().unwrap();
    let mut last = command(root, A, "--managed").spawn().unwrap();
    hello(&mut first);
    hello(&mut last);

    assert_eq!(maintain(root, B, &publish(B, Some(A), None, Some(A))), "ok");
    assert_eq!(
        maintain(root, C, &publish(C, Some(B), Some(A), Some(B))),
        "ok"
    );
    assert_eq!(maintain(root, C, &collect(A)), "busy");
    assert!(first.wait().unwrap().success());
    assert_eq!(maintain(root, C, &collect(A)), "busy");
    assert_eq!(record(root)["pendingCleanup"], json!([A]));
    assert!(binary(root, A).exists() && lock(root, A).exists());

    assert!(last.wait().unwrap().success());
    assert_eq!(maintain(root, C, &collect(A)), "ok");
    assert!(!binary(root, A).parent().unwrap().exists() && !lock(root, A).exists());
    assert_eq!(maintain(root, C, &collect(A)), "changed");
    assert_eq!(maintain(root, C, &collect(B)), "changed");
    assert_eq!(maintain(root, B, &collect(C)), "changed");
    assert_eq!(maintain(root, B, &collect(D)), "changed");
    assert_eq!(
        record(root),
        json!({"format":1,"current":entry(C),"previous":entry(B),"pendingCleanup":[]})
    );
    for id in [B, C, D] {
        assert!(binary(root, id).exists() && lock(root, id).exists());
    }
    assert!(root.join("install.lock").is_file());
}

#[test]
fn failed_delete_keeps_registration_and_unknown_files_then_resumes_by_id() {
    let dir = setup(&[A, B]);
    let root = dir.path();
    let mut fallback = command(root, A, "--managed")
        .arg("--fallback")
        .spawn()
        .unwrap();
    hello(&mut fallback);
    assert_eq!(maintain(root, B, &collect(A)), "busy");
    assert!(fallback.wait().unwrap().success());
    let original = binary(root, A).parent().unwrap().to_path_buf();
    let retired = root.join(format!("copies/.deleting-{A}"));
    fs::write(original.join("unknown"), b"keep").unwrap();
    reject(root, B, &serde_json::to_vec(&collect(A)).unwrap());
    assert_eq!(fs::read(retired.join("unknown")).unwrap(), b"keep");
    assert!(!original.exists() && lock(root, A).exists());
    assert_eq!(record(root)["pendingCleanup"], json!([A]));
    fs::remove_file(retired.join("unknown")).unwrap();
    assert_eq!(maintain(root, B, &collect(A)), "ok");
    assert!(!retired.exists() && !lock(root, A).exists());
    assert_eq!(record(root)["pendingCleanup"], json!([]));
}

#[cfg(windows)]
#[test]
fn blocked_retirement_preserves_the_pending_copy_until_windows_allows_rename() {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_FLAG_BACKUP_SEMANTICS, FILE_SHARE_READ, FILE_SHARE_WRITE,
    };

    let dir = setup(&[A, B]);
    let root = dir.path();
    let mut fallback = command(root, A, "--managed")
        .arg("--fallback")
        .spawn()
        .unwrap();
    hello(&mut fallback);
    assert!(fallback.wait().unwrap().success());
    // Keep the directory open without FILE_SHARE_DELETE across all retries.
    let held = File::options()
        .read(true)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
        .open(binary(root, A).parent().unwrap())
        .unwrap();
    reject(root, B, &serde_json::to_vec(&collect(A)).unwrap());
    assert!(binary(root, A).exists() && lock(root, A).exists());
    assert_eq!(record(root)["pendingCleanup"], json!([A]));
    drop(held);
    assert_eq!(maintain(root, B, &collect(A)), "ok");
    assert!(!binary(root, A).exists() && !lock(root, A).exists());
    assert_eq!(record(root)["pendingCleanup"], json!([]));
}

#[test]
fn only_an_empty_retirement_can_finish_without_the_lock() {
    let dir = setup(&[A, B]);
    let root = dir.path();
    let mut fallback = command(root, A, "--managed")
        .arg("--fallback")
        .spawn()
        .unwrap();
    hello(&mut fallback);
    assert!(fallback.wait().unwrap().success());
    fs::remove_file(lock(root, A)).unwrap();
    reject(root, B, &serde_json::to_vec(&collect(A)).unwrap());
    reject(root, B, &serde_json::to_vec(&collect(B)).unwrap());
    reject(root, B, &serde_json::to_vec(&collect("../copies")).unwrap());
    assert!(binary(root, A).exists() && !lock(root, A).exists());
    assert_eq!(record(root)["pendingCleanup"], json!([A]));
    fs::remove_file(binary(root, A)).unwrap();
    fs::remove_dir(binary(root, A).parent().unwrap()).unwrap();
    assert_eq!(maintain(root, B, &collect(A)), "ok");
    assert_eq!(record(root)["pendingCleanup"], json!([]));
}

#[cfg(unix)]
#[test]
fn cleanup_never_follows_a_redirected_copy() {
    let dir = setup(&[A, B]);
    let root = dir.path();
    let mut fallback = command(root, A, "--managed")
        .arg("--fallback")
        .spawn()
        .unwrap();
    hello(&mut fallback);
    assert!(fallback.wait().unwrap().success());
    let original = binary(root, A).parent().unwrap().to_owned();
    let moved = root.join("other");
    fs::rename(&original, &moved).unwrap();
    std::os::unix::fs::symlink(&moved, &original).unwrap();
    reject(root, B, &serde_json::to_vec(&collect(A)).unwrap());
    assert!(moved.join("ohbaby-exec").exists() && lock(root, A).exists());
    assert_eq!(record(root)["pendingCleanup"], json!([A]));
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[test]
fn business_child_does_not_inherit_usage_lock() {
    let dir = setup(&[A]);
    let root = dir.path().canonicalize().unwrap();
    let mut child = command(&root, A, "--managed").spawn().unwrap();
    hello(&mut child);
    let body = serde_json::to_vec(&json!({
        "type":"request","id":2,"op":"exec",
        "params":{"root":root, "cwd":root, "file":"/bin/sh",
            "args":["-c","echo $$ > child.pid; exec sleep 5"]},
    }))
    .unwrap();
    let input = child.stdin.as_mut().unwrap();
    input.write_all(&(body.len() as u32).to_be_bytes()).unwrap();
    input.write_all(&body).unwrap();
    let pid = || {
        fs::read_to_string(root.join("child.pid"))
            .ok()?
            .trim()
            .parse::<u32>()
            .ok()
    };
    wait_until(|| pid().is_some());
    assert!(!has_open(pid().unwrap(), &lock(&root, A)));
    assert!(in_use(&lock(&root, A)));
    assert!(child.wait().unwrap().success());
    assert!(!in_use(&lock(&root, A)));
}
