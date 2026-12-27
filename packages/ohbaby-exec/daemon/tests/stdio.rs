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

#[test]
fn bound_mkdir_creates_one_level_and_returns_its_identity() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    #[cfg(windows)]
    let root = dunce::simplified(&root).to_owned();
    let mut peer = Peer::open();
    let hello = peer.hello(1);
    assert!(
        hello["value"]["capabilities"]
            .as_array()
            .unwrap()
            .contains(&json!("fs.parentIdentity"))
    );
    let mut id = 1;
    let mut request = |op: &str, params: Value| {
        id += 1;
        peer.send(json!({"type":"request","id":id,"op":op,"params":params}));
        peer.receive()
    };
    let identity = |stat: Value| {
        let v = &stat["value"]["version"];
        json!({"dev":v[0], "ino":v[1]})
    };
    let parent = identity(request("fs.stat", json!({"root":root,"path":root})));
    let child = root.join("child");
    let nested = child.join("nested");
    let mut params = json!({"root":root, "path":child, "parentIdentity":parent, "recursive":true});
    assert_eq!(request("fs.mkdir", params.clone())["code"], "EINVAL");
    assert!(!child.exists());
    params["recursive"] = json!(false);
    let first = request("fs.mkdir", params.clone());
    assert_eq!(first["value"]["path"], json!(child));
    let child_id = identity(request("fs.stat", json!({"root":root,"path":child})));
    assert_eq!(first["value"]["identity"], child_id);
    assert_eq!(request("fs.mkdir", params.clone())["code"], "EEXIST");
    params["path"] = json!(nested);
    assert_eq!(request("fs.mkdir", params.clone())["code"], "EINVAL");
    params["root"] = json!(child);
    params["parentIdentity"] = child_id;
    assert_eq!(
        request("fs.mkdir", params.clone())["value"]["path"],
        json!(nested)
    );

    std::fs::rename(&child, root.join("old")).unwrap();
    std::fs::create_dir(&child).unwrap();
    assert_eq!(
        request("fs.mkdir", params.clone())["code"],
        "VERSION_CONFLICT"
    );
    assert_eq!(child.read_dir().unwrap().count(), 0);
    let legacy = request(
        "fs.mkdir",
        json!({"root":root,"path":nested,"recursive":true}),
    );
    assert_eq!(legacy["value"], json!({}));
    assert!(nested.is_dir());
}

// The value, or the failure as it appears inside a combined reply.
fn outcome(mut reply: Value) -> Value {
    if reply["type"] == "result" {
        return reply["value"].take();
    }
    let error = reply.as_object_mut().unwrap();
    error.remove("type");
    error.remove("id");
    json!({"error":error})
}

#[test]
fn path_stat_matches_separate_queries_and_never_hides_a_failed_resolution() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    #[cfg(windows)]
    let root = dunce::simplified(&root).to_owned();
    let inner = root.join("inner");
    std::fs::create_dir(&inner).unwrap();
    std::fs::write(root.join("file"), b"text").unwrap();
    let mut peer = Peer::open();
    assert!(
        peer.hello(1)["value"]["capabilities"]
            .as_array()
            .unwrap()
            .contains(&json!("fs.pathStat"))
    );
    let mut id = 1;
    let mut request = |op: &str, params: Value| {
        id += 1;
        peer.send(json!({"type":"request","id":id,"op":op,"params":params}));
        peer.receive()
    };
    let missing = root.join("missing");
    let items = vec![
        (&root, root.join("file")),
        (&root, inner.clone()),
        (&root, root.clone()),
        (&root, missing.clone()),
        (&root, missing.join("tail")),
        (&root, root.join("file").join("child")),
        (&root, "relative".into()),
        (&inner, root.join("file")),
    ];
    // A separate binding avoids an unused mut on Windows.
    #[cfg(unix)]
    let items = {
        let mut items = items;
        for (name, target) in [("link", "file"), ("dangling", "gone"), ("loop", "loop")] {
            std::os::unix::fs::symlink(target, root.join(name)).unwrap();
            items.push((&root, root.join(name)));
        }
        items
    };
    for mode in ["realpath", "targetPath"] {
        for (root, path) in &items {
            let params = json!({"root":root,"path":path,"mode":mode});
            let combined = request("fs.pathStat", params.clone());
            let resolved = request("fs.path", params);
            assert_eq!(combined["type"], resolved["type"], "{mode} {path:?}");
            let mut expected = outcome(resolved);
            if let Some(target) = expected.get("path").cloned() {
                let no_follow = mode == "targetPath";
                let params = json!({"root":root,"path":target,"noFollow":no_follow});
                expected = outcome(request("fs.stat", params));
                expected["path"] = target;
            }
            assert_eq!(outcome(combined), expected, "{mode} {path:?}");
        }
    }
    let mut query = |path: &Path, mode: &str| {
        request("fs.pathStat", json!({"root":root,"path":path,"mode":mode}))
    };
    let absent = query(&missing, "targetPath");
    assert_eq!(absent["value"]["path"], json!(missing));
    assert_eq!(absent["value"]["error"]["code"], "ENOENT");
    #[cfg(unix)]
    {
        let dangling = query(&root.join("dangling"), "targetPath");
        assert_eq!(dangling["type"], "error");
        assert_eq!(dangling["code"], "ENOENT");
    }
    assert_eq!(query(&root, "resourcePath")["code"], "EINVAL");
}

#[test]
fn target_batch_matches_single_queries_and_fails_whole_only_on_shape_or_size() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    #[cfg(windows)]
    let root = dunce::simplified(&root).to_owned();
    let inner = root.join("inner");
    std::fs::create_dir(&inner).unwrap();
    std::fs::write(root.join("file"), b"").unwrap();
    let mut peer = Peer::open();
    assert!(
        peer.hello(1)["value"]["capabilities"]
            .as_array()
            .unwrap()
            .contains(&json!("fs.targetPaths"))
    );
    let mut id = 1;
    let mut request = |op: &str, params: Value| {
        id += 1;
        peer.send(json!({"type":"request","id":id,"op":op,"params":params}));
        peer.receive()
    };
    let item = |path: &Path| json!({"root":root,"path":path});
    let file = item(&root.join("file"));
    let items = vec![
        file.clone(),
        json!({"root":inner,"path":root.join("file")}),
        item(&root.join("missing").join("tail")),
        item(&root.join("file").join("child")),
        item(Path::new("relative")),
        json!({"root":inner,"path":inner}),
        file.clone(),
    ];
    #[cfg(unix)]
    let items = {
        let mut items = items;
        for (name, target) in [("link", "file"), ("dangling", "gone"), ("loop", "loop")] {
            std::os::unix::fs::symlink(target, root.join(name)).unwrap();
            items.push(item(&root.join(name)));
        }
        items
    };
    let single: Vec<Value> = items
        .iter()
        .map(|item| {
            let mut params = item.clone();
            params["mode"] = json!("targetPath");
            outcome(request("fs.path", params))
        })
        .collect();
    assert_eq!(single[0]["path"], file["path"]);
    assert_eq!(single[1]["error"]["origin"], "constraint");
    assert_eq!(single[4]["error"]["code"], "EINVAL");
    let batch = request("fs.targetPaths", json!({"items":items}));
    assert_eq!(batch["value"], json!({"results":single}));

    for bad in [
        json!({}),
        json!({"items":[]}),
        json!({"items":vec![file.clone(); 17]}),
        json!({"items":[file.clone(), {"root":root}]}),
        json!({"items":[{"root":root,"path":1}]}),
    ] {
        assert_eq!(request("fs.targetPaths", bad)["code"], "EINVAL");
    }

    // Escaped control characters make a reply far larger than its request.
    #[cfg(unix)]
    {
        let deep = (0..3).fold(root.clone(), |dir, _| dir.join("\u{1}".repeat(255)));
        std::fs::create_dir_all(&deep).unwrap();
        std::os::unix::fs::symlink(&deep, root.join("deep")).unwrap();
        let link = item(&root.join("deep"));
        let large = request("fs.targetPaths", json!({"items":vec![link.clone(); 16]}));
        assert_eq!(large["code"], "LIMIT_EXCEEDED");
        let half = request("fs.targetPaths", json!({"items":vec![link; 8]}));
        assert_eq!(
            half["value"]["results"],
            json!(vec![json!({"path":deep}); 8])
        );
    }
    let full = request("fs.targetPaths", json!({"items":vec![file; 16]}));
    assert_eq!(full["value"]["results"].as_array().unwrap().len(), 16);
}

#[test]
fn snapshot_is_linux_only_and_never_replaces_static_read() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().canonicalize().unwrap().join("cpuinfo");
    std::fs::write(&file, b"").unwrap();
    let mut peer = Peer::open();
    let hello = peer.hello(1);
    let caps = hello["value"]["capabilities"].as_array().unwrap();
    assert_eq!(
        caps.contains(&json!("fs.readSnapshot")),
        cfg!(target_os = "linux")
    );
    peer.send(
        json!({"type":"request","id":2,"op":"fs.readSnapshot","params":{
            "root":file,"path":file,"expectedDeviceInode":{"dev":"1","ino":"2"},
            "startLine":1,"lineLimit":5
        }}),
    );
    assert_eq!(peer.receive()["code"], "UNSUPPORTED");
    peer.send(json!({"type":"request","id":3,"op":"fs.read","params":{
        "root":file,"path":file,"mode":"lines","startLine":1,"lineLimit":5,"byteLimit":51200
    }}));
    let empty = peer.receive();
    assert_eq!(empty["id"], 3);
    assert_eq!(empty["value"]["sizeBytes"], 0);
    assert_eq!(empty["value"]["eof"], true);
    assert_eq!(empty["value"]["version"][2], "0");
}

#[cfg(target_os = "linux")]
#[test]
fn snapshot_checks_identity_and_real_cpu_lines_on_one_channel() {
    use std::os::unix::fs::MetadataExt;
    let file = "/proc/cpuinfo";
    let meta = std::fs::metadata(file).unwrap();
    let mut params = json!({"root":file,"path":file,"startLine":1,"lineLimit":1,
        "expectedDeviceInode":{"dev":meta.dev().to_string(),"ino":"0"}});
    let mut peer = Peer::open();
    peer.hello(1);
    peer.send(json!({"type":"request","id":2,"op":"fs.readSnapshot","params":params}));
    assert_eq!(peer.receive()["code"], "VERSION_CONFLICT");
    params["expectedDeviceInode"]["ino"] = json!(meta.ino().to_string());
    params["cursor"] = json!("old");
    peer.send(json!({"type":"request","id":3,"op":"fs.readSnapshot","params":params}));
    assert_eq!(peer.receive()["code"], "EINVAL");
    params.as_object_mut().unwrap().remove("cursor");
    peer.send(json!({"type":"request","id":4,"op":"fs.readSnapshot","params":params}));
    let chunk = peer.receive();
    assert_eq!(chunk["id"], 4);
    assert_eq!(chunk["kind"], "fileChunk");
    let bytes = STANDARD
        .decode(chunk["data"]["base64"].as_str().unwrap())
        .unwrap();
    assert!(!bytes.is_empty());
    let direct = std::fs::read_to_string(file).unwrap();
    assert_eq!(
        String::from_utf8(bytes.clone()).unwrap().split(':').next(),
        direct.split(':').next()
    );
    let receipt = peer.receive();
    assert_eq!(receipt["id"], 4);
    assert_eq!(receipt["value"]["sizeBytes"], bytes.len());
    assert_eq!(receipt["value"]["stopReason"], "lineLimit");
    assert!(receipt["value"].get("version").is_none());
}
