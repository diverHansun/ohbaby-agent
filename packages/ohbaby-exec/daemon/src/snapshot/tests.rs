use super::*;
use crate::read_file::MAX_SCAN;
use std::{fs, io, path::PathBuf};
use tokio::time::{sleep, timeout as within};

struct Short<'a>(&'a [u8]);

impl Read for Short<'_> {
    fn read(&mut self, dst: &mut [u8]) -> io::Result<usize> {
        let n = dst.len().min(1);
        Read::read(&mut self.0, &mut dst[..n])
    }
}

#[test]
fn sequential_reads_ignore_declared_length_and_only_zero_means_eof() {
    for text in ["processor: 0\n", "45000\n", "", "中文\r\n🍃"] {
        let page = lines(Short(text.as_bytes()), 1, 2000, MAX_SCAN).unwrap();
        assert_eq!(page.reason, "eof");
        assert_eq!(page.bytes, text.as_bytes());
        assert_eq!(page.scanned, text.len() as u64);
    }
    struct Fail;
    impl Read for Fail {
        fn read(&mut self, _: &mut [u8]) -> io::Result<usize> {
            Err(io::ErrorKind::PermissionDenied.into())
        }
    }
    for page in [
        lines(Short(b"4").chain(Fail), 1, 2, MAX_SCAN),
        model(Short(b"abc").chain(Fail)),
    ] {
        assert_eq!(page.unwrap_err().code, "EACCES");
    }
    assert!(lines(Short(b"abc\0"), 1, 2, MAX_SCAN).is_err());
}

#[test]
fn counts_skips_and_lookahead_without_claiming_eof_or_splitting_characters() {
    let text = "a\r\n二\r\nend".as_bytes();
    let page = lines(text, 2, 1, MAX_SCAN).unwrap();
    assert_eq!(
        (page.start, page.scanned, page.reason),
        (3, text.len() as u64, "lineLimit")
    );
    assert_eq!(page.bytes, "二\r\n".as_bytes());
    assert_eq!(
        lines(Short(b"abc\n"), 1, 1, MAX_SCAN).unwrap().reason,
        "eof"
    );
    let past = lines(Short(text), 8, 2, MAX_SCAN).unwrap();
    assert_eq!(
        (past.start, past.scanned, past.reason),
        (text.len() as u64, text.len() as u64, "eof")
    );
    assert_eq!(lines(text, 3, 2, 4).unwrap_err().code, "LIMIT_EXCEEDED");
    let limited = lines(text, 2, 2, 7).unwrap();
    assert_eq!(
        (limited.reason, limited.bytes),
        ("byteLimit", "二".as_bytes().to_vec())
    );
    for suffix in ["\r\n", "汉字"] {
        let long = "x".repeat(MAX_OUTPUT - 1) + suffix;
        let page = lines(long.as_bytes(), 1, 2, MAX_SCAN).unwrap();
        assert_eq!(page.bytes.len(), MAX_OUTPUT - 1);
        assert_eq!(page.reason, "byteLimit");
    }
    assert_eq!(
        lines(&vec![b'a'; MAX_OUTPUT][..], 1, 1, MAX_SCAN)
            .unwrap()
            .reason,
        "eof"
    );
}

fn decode(mut data: &[u8]) -> Vec<serde_json::Value> {
    let mut frames = vec![];
    while !data.is_empty() {
        let len = u32::from_be_bytes(data[..4].try_into().unwrap()) as usize;
        frames.push(serde_json::from_slice(&data[4..len + 4]).unwrap());
        data = &data[len + 4..];
    }
    frames
}

#[test]
fn complete_property_only_before_any_chunk_including_split_terminator() {
    for raw in [b"pi".as_slice(), b"pi\0"] {
        assert_eq!(model(Short(raw)).unwrap().bytes, raw);
    }
    let mut bytes = vec![b'a'; CHUNK];
    bytes.push(0);
    let valid = decode(&frames(9, model(&bytes[..])));
    assert_eq!(valid.len(), 3);
    assert_eq!(valid[1]["data"], json!({"offset":CHUNK,"base64":"AA=="}));
    assert_eq!(
        valid[2]["value"],
        json!({"startByte":0,"sizeBytes":CHUNK+1,"scannedBytes":CHUNK+1,"stopReason":"eof"})
    );
    for raw in [
        b"\0".as_slice(),
        b"a\0b",
        b"a\0\0",
        b"\xff\0",
        &vec![b'a'; MAX_OUTPUT + 1],
    ] {
        let bad = decode(&frames(7, model(Short(raw))));
        assert_eq!(bad.len(), 1);
        assert_eq!(bad[0]["type"], "error");
        if raw.len() > MAX_OUTPUT {
            assert_eq!(bad[0]["code"], "LIMIT_EXCEEDED");
        } else {
            assert_eq!(bad[0]["code"], "BINARY_FILE");
        }
    }
    let temp = decode(&frames(42, lines(Short(b"45000\n"), 1, 2, MAX_SCAN)));
    assert_eq!(temp[0]["data"], json!({"offset":0,"base64":"NDUwMDAK"}));
    assert_eq!(
        temp[1],
        json!({"id":42,"type":"result","value":{"startByte":0,"sizeBytes":6,"scannedBytes":6,"stopReason":"eof"}})
    );
}

// Executed only in the fixture subprocess. The file is a release gate, not a
// device. A failed test cannot leave a permanently blocked child.
#[test]
fn blocked_reader() {
    let Some(root) = std::env::var_os("SNAPSHOT_FIXTURE") else {
        return;
    };
    struct Gate(PathBuf);
    impl Read for Gate {
        fn read(&mut self, _: &mut [u8]) -> io::Result<usize> {
            fs::write(self.0.join("ready"), std::process::id().to_string())?;
            for _ in 0..1500 {
                if self.0.join("release").exists() {
                    return Ok(0);
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(io::ErrorKind::TimedOut.into())
        }
    }
    let mut prefix = Vec::new();
    io::stdin().read_to_end(&mut prefix).unwrap();
    let _ = lines(Short(&prefix).chain(Gate(root.into())), 1, 2000, MAX_SCAN);
}

#[tokio::test]
async fn cancellation_and_timeout_kill_blocked_readers_and_reap_before_reuse() {
    static SLOT: Semaphore = Semaphore::const_new(1);
    for (prefix, cancel) in [
        (b"".as_slice(), true),
        (b"", false),
        (b"45", true),
        (b"45", false),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let mut command = Command::new(std::env::current_exe().unwrap());
        command
            .args(["--exact", "snapshot::tests::blocked_reader", "--nocapture"])
            .env("SNAPSHOT_FIXTURE", dir.path());
        let (ctx, mut rx) = Request::test_channel();
        let start = Instant::now();
        let task = deliver(&ctx, &SLOT, &mut command, prefix, DEADLINE);
        tokio::pin!(task);
        let pid = loop {
            tokio::select! {
                result=&mut task=>panic!("reader stopped before gate {result:?}"),
                _=sleep(Duration::from_millis(5))=>{}
            }
            if let Some(pid) = fs::read_to_string(dir.path().join("ready"))
                .ok()
                .and_then(|s| s.parse::<i32>().ok())
            {
                break pid;
            }
        };
        assert_eq!(SLOT.available_permits(), 0);
        let (mut other, _) = Request::test_channel();
        other.id = 3;
        other.out = ctx.out.clone();
        let mut queued = Command::new("must-not-launch");
        let error = deliver(&other, &SLOT, &mut queued, b"", Duration::from_millis(10))
            .await
            .unwrap_err();
        assert_eq!(error.code, "TIMEOUT");
        let file = dir.path().join("plain");
        fs::write(&file, "ok").unwrap();
        let path = file.canonicalize().unwrap();
        let request = other.clone();
        let receipt=other.blocking(move ||crate::fs::run(&request,"fs.read",json!({
            "root":path,"path":path,"mode":"lines","startLine":1,"lineLimit":1,"byteLimit":51200
        }))).await.unwrap();
        assert_eq!(receipt["sizeBytes"], 2);
        let chunk = decode(&rx.recv().await.unwrap());
        assert_eq!(chunk[0]["id"], 3);
        assert_eq!(chunk[0]["data"]["base64"], "b2s=");
        if cancel {
            ctx.cancel_for_test();
        }
        let error = task.await.unwrap_err();
        assert_eq!(error.code, if !cancel { "TIMEOUT" } else { "CANCELLED" });
        if !cancel {
            assert!(
                start.elapsed() >= DEADLINE && start.elapsed() < DEADLINE + Duration::from_secs(2)
            );
        }
        // The reaper has not been polled yet on this single-thread runtime.
        assert_eq!(SLOT.available_permits(), 0);
        let slot = within(Duration::from_secs(2), SLOT.acquire())
            .await
            .unwrap()
            .unwrap();
        // Signal zero probes for existence without changing process state.
        assert_eq!(unsafe { libc::kill(pid, 0) }, -1);
        assert_eq!(io::Error::last_os_error().raw_os_error(), Some(libc::ESRCH));
        drop(slot);
        assert!(rx.try_recv().is_err());
    }
}

#[tokio::test]
async fn spawn_errors_keep_their_io_classification() {
    static SLOT: Semaphore = Semaphore::const_new(1);
    let (ctx, _rx) = Request::test_channel();
    for (errno, code) in [
        (libc::EAGAIN, "BUSY"),
        (libc::EMFILE, "EIO"),
        (libc::EACCES, "EACCES"),
    ] {
        let mut command = Command::new(std::env::current_exe().unwrap());
        // Only construct an OS error after fork. No allocating or locking.
        unsafe {
            command.pre_exec(move || Err(io::Error::from_raw_os_error(errno)));
        }
        let error = deliver(&ctx, &SLOT, &mut command, b"", DEADLINE)
            .await
            .unwrap_err();
        assert_eq!(error.code, code);
        assert_eq!(SLOT.available_permits(), 1);
    }
}

#[tokio::test]
async fn cancelled_after_reader_exit_while_output_queue_is_full() {
    static SLOT: Semaphore = Semaphore::const_new(1);
    let (ctx, mut rx) = Request::test_channel();
    ctx.out.try_send(b"busy".to_vec()).unwrap();
    let mut command = Command::new(std::env::current_exe().unwrap());
    command.args(["--exact", "snapshot::tests::blocked_reader"]);
    let task = deliver(&ctx, &SLOT, &mut command, b"", DEADLINE);
    tokio::pin!(task);
    // Poll the reader first. It releases the slot before reserving output.
    tokio::select! {
        biased;
        result = &mut task => panic!("output should be blocked: {result:?}"),
        permit = SLOT.acquire() => drop(permit.unwrap()),
    }
    ctx.cancel_for_test();
    assert_eq!(task.await.unwrap_err().code, "CANCELLED");
    assert_eq!(rx.try_recv().unwrap(), b"busy");
    assert!(rx.try_recv().is_err());
}
