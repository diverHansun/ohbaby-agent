//! Exercise the actual wire with frames a well-behaved client never sends.
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use std::{
    io::{Read, Write},
    path::Path,
    process::{Child, Command, Stdio},
};

struct Peer(Child);

impl Peer {
    fn open() -> Self {
        Self(
            Command::new(env!("CARGO_BIN_EXE_ohbaby-exec"))
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()
                .unwrap(),
        )
    }

    fn send(&mut self, body: Value) {
        let bytes = serde_json::to_vec(&body).unwrap();
        let input = self.0.stdin.as_mut().unwrap();
        input
            .write_all(&(bytes.len() as u32).to_be_bytes())
            .unwrap();
        if body["op"] == "hello" {
            for b in bytes {
                input.write_all(&[b]).unwrap();
            }
        } else {
            input.write_all(&bytes).unwrap();
        }
    }

    fn receive(&mut self) -> Value {
        let stream = self.0.stdout.as_mut().unwrap();
        let mut header = [0; 4];
        stream.read_exact(&mut header).unwrap();
        let len = u32::from_be_bytes(header) as usize;
        assert!((1..=65532).contains(&len));
        let mut body = vec![0; len];
        stream.read_exact(&mut body).unwrap();
        serde_json::from_slice(&body).unwrap()
    }

    fn hello(&mut self, protocol: u32) -> Value {
        self.send(json!({"type":"request","id":1,"op":"hello","params":{"protocol":protocol}}));
        self.receive()
    }

    fn upload(&mut self, root: &Path, id: u64, size: u64) {
        self.send(json!({"type":"request","id":id,"op":"fs.writeAtomic",
            "params":{"root":root,"path":root.join("note"),"sizeBytes":size}}));
    }

    fn chunk(&mut self, id: u64, offset: u64, bytes: &[u8]) {
        self.send(json!({"type":"event","id":id,"kind":"writeChunk",
            "data":{"offset":offset,"base64":STANDARD.encode(bytes)}}));
    }
}

impl Drop for Peer {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

#[test]
fn wrong_version_gets_one_refusal_and_duplicate_id_ends_the_channel() {
    let mut wrong = Peer::open();
    let error = wrong.hello(2);
    assert_eq!(error["code"], "PROTOCOL_MISMATCH");
    assert_eq!(error["protocol"], 1);
    assert!(wrong.0.wait().unwrap().success());

    let mut peer = Peer::open();
    assert_eq!(peer.hello(1)["type"], "result");
    peer.send(json!({"type":"request","id":1,"op":"fs.stat","params":{}}));
    assert!(!peer.0.wait().unwrap().success());
}

// macOS filesystems reject malformed names before read_dir can see them.
#[cfg(target_os = "linux")]
#[test]
fn readdir_omits_only_unrepresentable_names() {
    use std::os::unix::ffi::OsStrExt;

    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    std::fs::create_dir(root.join(std::ffi::OsStr::from_bytes(b"bad\xff"))).unwrap();
    std::fs::create_dir(root.join("ok")).unwrap();
    let mut peer = Peer::open();
    assert_eq!(peer.hello(1)["type"], "result");
    peer.send(
        json!({"type":"request","op":"fs.readdir","id":2,"params":{"root":root,"path":root}}),
    );
    let entries = peer.receive();
    assert_eq!(entries["data"]["entries"][0]["name"], "ok");
    assert_eq!(peer.receive()["value"], json!({"count":1,"skipped":1}));
}

#[test]
fn invalid_and_over_window_chunks_abort_only_the_upload() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let mut peer = Peer::open();
    let window = peer.hello(1)["value"]["writeWindowBytes"].as_u64().unwrap();
    peer.upload(&root, 2, 8);
    peer.chunk(2, 0, b"one");
    assert_eq!(peer.receive()["data"]["writtenBytes"], 3);
    peer.chunk(2, 2, b"two");
    peer.send(json!({"type":"cancel","id":2}));
    assert_eq!(peer.receive()["code"], "EINVAL");
    peer.chunk(2, 3, b"late");
    peer.upload(&root, 3, window + 2);
    peer.chunk(3, 0, &vec![0; window as usize + 1]);
    assert_eq!(peer.receive()["code"], "LIMIT_EXCEEDED");
    peer.send(json!({"type":"request","op":"fs.stat","id":4,"params":{"root":root,"path":root}}));
    assert_eq!(peer.receive()["value"]["kind"], "directory");
    assert_eq!(root.read_dir().unwrap().count(), 0);
    assert!(peer.0.wait().unwrap().success());
}

#[test]
fn eof_mid_frame_removes_a_partially_written_file() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let mut peer = Peer::open();
    peer.hello(1);
    peer.upload(&root, 2, 80);
    peer.chunk(2, 0, b"data");
    assert_eq!(peer.receive()["kind"], "writeProgress");
    assert_eq!(root.read_dir().unwrap().count(), 1);
    peer.0
        .stdin
        .take()
        .unwrap()
        .write_all(&[0, 0, 0, 20, b'{'])
        .unwrap();
    assert!(peer.0.wait().unwrap().success());
    assert_eq!(root.read_dir().unwrap().count(), 0);
}

#[test]
fn full_queue_still_accepts_a_cancel_and_releases_the_slot() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let mut peer = Peer::open();
    peer.hello(1);
    // Fill both running upload slots, then leave the other requests queued.
    for id in 2..34 {
        peer.upload(&root, id, 10);
        if id < 4 {
            peer.chunk(id, 0, b"a");
            assert_eq!(peer.receive()["kind"], "writeProgress");
        }
    }
    peer.send(json!({"type":"request","id":34,"op":"fs.stat","params":{"root":root,"path":root}}));
    assert_eq!(peer.receive()["code"], "BUSY");
    peer.send(json!({"type":"cancel","id":33}));
    let stopped = peer.receive();
    assert_eq!(stopped["id"], 33);
    assert_eq!(stopped["code"], "CANCELLED");
    peer.send(json!({"type":"request","id":35,"op":"fs.stat","params":{"root":root,"path":root}}));
    assert_eq!(peer.receive()["value"]["kind"], "directory");
    assert!(peer.0.wait().unwrap().success());
    assert_eq!(root.read_dir().unwrap().count(), 0);
}
