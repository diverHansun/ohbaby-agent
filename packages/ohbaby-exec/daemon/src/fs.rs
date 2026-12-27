use crate::{Error, Request, Result, paths};
use serde_json::{Value, json};
use std::fs::{self, File, Metadata};
use std::path::{Path, PathBuf};

pub type Version = [String; 5];

#[derive(serde::Deserialize, serde::Serialize, PartialEq)]
pub struct Identity {
    pub dev: String,
    pub ino: String,
}

impl Identity {
    // Directory timestamps change when we add a child or stage a file.
    pub fn directory(path: &Path) -> Result<Self> {
        let meta = path.symlink_metadata()?;
        if !meta.is_dir() {
            return Err(Error::new("VERSION_CONFLICT", "Write directory changed"));
        }
        #[cfg(unix)]
        let [dev, ino, ..] = unix_version(&meta)?;
        #[cfg(windows)]
        let [dev, ino, ..] = windows_parent_version(path)?;
        if ino == "0" {
            return Err(Error::new("UNSUPPORTED", "Directory identity unavailable"));
        }
        Ok(Self { dev, ino })
    }

    pub fn check_child(&self, root: &Path, path: &Path, resolved: &Path) -> Result<()> {
        let path = paths::normalized(path);
        if path.parent() != Some(paths::normalized(root)) {
            return Err(Error::invalid());
        }
        if path != paths::normalized(resolved) || *self != Self::directory(root)? {
            return Err(Error::new(
                "VERSION_CONFLICT",
                "Write directory or target changed",
            ));
        }
        Ok(())
    }

    pub fn check(&self, file: &File) -> Result<()> {
        let actual = opened_version(file)?;
        if self.dev != actual[0] || self.ino != actual[1] {
            return Err(Error::new("VERSION_CONFLICT", "Read target changed"));
        }
        Ok(())
    }
}

pub fn opened_version(file: &File) -> Result<Version> {
    #[cfg(unix)]
    {
        unix_version(&file.metadata()?)
    }
    #[cfg(windows)]
    {
        win_version(file)
    }
}

pub fn version(path: &Path, meta: &Metadata) -> Result<Version> {
    #[cfg(unix)]
    {
        let _ = path;
        unix_version(meta)
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
        };
        let flags = FILE_FLAG_BACKUP_SEMANTICS
            | if meta.is_symlink() {
                FILE_FLAG_OPEN_REPARSE_POINT
            } else {
                0
            };
        win_version(
            &File::options()
                .access_mode(windows_sys::Win32::Storage::FileSystem::FILE_READ_ATTRIBUTES)
                .custom_flags(flags)
                .open(path)?,
        )
    }
}

#[cfg(unix)]
fn unix_version(meta: &Metadata) -> Result<Version> {
    use std::os::unix::fs::MetadataExt;
    let nanos =
        |secs: i64, ns: i64| (i128::from(secs) * 1_000_000_000 + i128::from(ns)).to_string();
    Ok([
        meta.dev().to_string(),
        meta.ino().to_string(),
        meta.len().to_string(),
        nanos(meta.mtime(), meta.mtime_nsec()),
        nanos(meta.ctime(), meta.ctime_nsec()),
    ])
}

// The protocol carries a 64-bit index. ReFS requires 128 bits, and FAT
// directory entries do not have a stable index. A network share can also
// report NTFS, so check the device backing this particular open handle.
#[cfg(any(windows, test))]
fn local_ntfs(path: &[u16], filesystem: &[u16]) -> bool {
    filesystem
        .iter()
        .copied()
        .take(5)
        .eq("NTFS\0".encode_utf16())
        && String::from_utf16_lossy(path)
            .strip_prefix(r"\Device\HarddiskVolume")
            .and_then(|tail| tail.split_once('\\'))
            .is_some_and(|(id, _)| !id.is_empty() && id.bytes().all(|b| b.is_ascii_digit()))
}

#[cfg(windows)]
fn windows_parent_version(path: &Path) -> Result<Version> {
    use std::os::windows::{
        fs::{MetadataExt, OpenOptionsExt},
        io::AsRawHandle,
    };
    use std::ptr::null_mut;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
        FILE_READ_ATTRIBUTES, GetFinalPathNameByHandleW, GetVolumeInformationByHandleW,
        VOLUME_NAME_NT,
    };
    let file = File::options()
        .access_mode(FILE_READ_ATTRIBUTES)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)?;
    let meta = file.metadata()?;
    if !meta.is_dir() || meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Err(Error::new("VERSION_CONFLICT", "Write directory changed"));
    }
    let handle = file.as_raw_handle();
    let mut name = vec![0u16; 32768];
    let mut filesystem = [0u16; 32];
    // SAFETY: file owns the handle throughout both calls and each output
    // buffer has the requested capacity in UTF-16 code units.
    let (n, ok) = unsafe {
        (
            GetFinalPathNameByHandleW(handle, name.as_mut_ptr(), name.len() as u32, VOLUME_NAME_NT),
            GetVolumeInformationByHandleW(
                handle,
                null_mut(),
                0,
                null_mut(),
                null_mut(),
                null_mut(),
                filesystem.as_mut_ptr(),
                filesystem.len() as u32,
            ),
        )
    };
    if ok == 0
        || !name
            .get(..n as usize)
            .is_some_and(|path| local_ntfs(path, &filesystem))
    {
        return Err(Error::new(
            "PARENT_IDENTITY_UNAVAILABLE",
            "Expected a local NTFS directory",
        ));
    }
    win_version(&file)
}

#[test]
fn cross_root_windows_parent_requires_a_known_local_ntfs_device() {
    let supported = |path: &str, fs: &str| {
        local_ntfs(
            &path.encode_utf16().collect::<Vec<_>>(),
            &fs.encode_utf16().collect::<Vec<_>>(),
        )
    };
    let volume = r"\Device\HarddiskVolume12\";
    assert!(supported(volume, "NTFS\0"));
    assert!(supported(
        &format!("{volume}nested\\{}", "x".repeat(300)),
        "NTFS\0"
    ));
    for fs in ["ReFS\0", "FAT32\0", "exFAT\0", "", "NTFS", "NTFSX\0"] {
        assert!(!supported(volume, fs));
    }
    for path in [
        "",
        r"\Device\Mup\host\share",
        r"\Device\HarddiskVolume\",
        r"\Device\HarddiskVolume2x\",
    ] {
        assert!(!supported(path, "NTFS\0"));
    }
}

#[cfg(windows)]
fn win_version(file: &File) -> Result<Version> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, FILE_BASIC_INFO, FileBasicInfo, GetFileInformationByHandle,
        GetFileInformationByHandleEx,
    };
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    let mut basic = FILE_BASIC_INFO::default();
    // Both structures are fixed-size outputs owned by this stack frame.
    let handle = file.as_raw_handle();
    unsafe {
        if GetFileInformationByHandle(handle, &mut info) == 0
            || GetFileInformationByHandleEx(
                handle,
                FileBasicInfo,
                (&raw mut basic).cast(),
                size_of::<FILE_BASIC_INFO>() as u32,
            ) == 0
        {
            return Err(std::io::Error::last_os_error().into());
        }
    }
    let nanos = |v: i64| ((i128::from(v) - 116444736000000000) * 100).to_string();
    let pair = |high: u32, low: u32| ((u64::from(high) << 32) | u64::from(low)).to_string();
    Ok([
        info.dwVolumeSerialNumber.to_string(),
        pair(info.nFileIndexHigh, info.nFileIndexLow),
        pair(info.nFileSizeHigh, info.nFileSizeLow),
        nanos(basic.LastWriteTime),
        nanos(basic.ChangeTime),
    ])
}

fn kind(ty: fs::FileType) -> &'static str {
    if ty.is_file() {
        "file"
    } else if ty.is_dir() {
        "directory"
    } else if ty.is_symlink() {
        "symlink"
    } else {
        "other"
    }
}

fn entry_name<'a>(name: &'a std::ffi::OsStr, skipped: &mut u64) -> Option<&'a str> {
    let name = name.to_str();
    if name.is_none() {
        *skipped += 1;
    }
    name
}

#[cfg(all(unix, test))]
#[test]
fn invalid_name_does_not_replace_or_hide_its_neighbors() {
    use std::{ffi::OsStr, os::unix::ffi::OsStrExt};

    let mut skipped = 0;
    let names = [OsStr::from_bytes(b"bad\xff"), OsStr::new("ok")];
    let shown: Vec<_> = names
        .into_iter()
        .filter_map(|n| entry_name(n, &mut skipped))
        .collect();
    assert_eq!(shown, ["ok"]);
    assert_eq!(skipped, 1);
}

fn list(
    ctx: &Request,
    dir: &Path,
    expected: Option<&crate::directory::ReadIdentity>,
) -> Result<Value> {
    let mut count = 0u64;
    let mut skipped = 0u64;
    let mut batch = Vec::new();
    let mut bytes = 0;
    let mut send = |name: &std::ffi::OsStr, kind: &str| -> Result<()> {
        // Never invent a lossy path that could select a different file.
        let Some(name) = entry_name(name, &mut skipped) else {
            return Ok(());
        };
        let record = json!({"name":name,"kind":kind});
        let len = record.to_string().len() + 1;
        if bytes + len > crate::protocol::SEND_LIMIT - 128 && !batch.is_empty() {
            ctx.blocking_event("entries", json!({"entries":batch}))?;
            batch.clear();
            bytes = 0;
        }
        batch.push(record);
        bytes += len;
        count += 1;
        Ok(())
    };
    use crate::directory::FileType;
    let (file, listing) = crate::directory::open(dir, expected)?;
    crate::directory::entries(ctx, &file, listing, |name, kind, _| {
        // Listing requires read permission on the directory, but need
        // not require search permission on every entry.
        let kind = if kind == FileType::Unknown {
            match crate::directory::Entry::at(&file, name) {
                Ok(entry) => entry.kind,
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(()),
                Err(err) if err.kind() == std::io::ErrorKind::PermissionDenied => FileType::Unknown,
                Err(err) => return Err(err.into()),
            }
        } else {
            kind
        };
        send(
            name,
            match kind {
                FileType::RegularFile => "file",
                FileType::Directory => "directory",
                FileType::Symlink => "symlink",
                _ => "other",
            },
        )
    })?;
    if !batch.is_empty() {
        ctx.blocking_event("entries", json!({"entries":batch}))?;
    }
    Ok(json!({"count":count,"skipped":skipped}))
}

fn target_path(root: &Path, path: &Path) -> Result<Value> {
    Ok(json!({"path":paths::text(&paths::target(root, path)?)?}))
}

fn stat(root: &Path, path: &Path, no_follow: bool) -> Result<Value> {
    let (path, meta) = if no_follow && root != path {
        paths::check(root, path)?;
        let parent = paths::existing(root, path.parent().ok_or_else(Error::invalid)?)?;
        let path = parent.join(path.file_name().ok_or_else(Error::invalid)?);
        let meta = path.symlink_metadata()?;
        (path, meta)
    } else {
        let path = paths::existing(root, path)?;
        let meta = path.metadata()?;
        (path, meta)
    };
    Ok(json!({"kind":kind(meta.file_type()),"version":version(&path,&meta)?}))
}

// The same answers as fs.path and then fs.stat on its result. A path that does
// not resolve fails the request. A later failure is reported beside the path,
// so a dangling link is never mistaken for a missing target.
fn path_stat(ctx: &Request, root: &Path, path: &Path, mode: Option<&str>) -> Result<Value> {
    let (target, no_follow) = match mode {
        Some("realpath") => (paths::existing(root, path)?, false),
        Some("targetPath") => (paths::target(root, path)?, true),
        _ => return Err(Error::invalid()),
    };
    let target = paths::text(&target)?;
    ctx.check()?;
    let mut reply = stat(root, Path::new(target), no_follow)
        .unwrap_or_else(|error| json!({"error":error.fields()}));
    reply["path"] = json!(target);
    Ok(reply)
}

const MAX_TARGET_PATHS: usize = 16;

#[derive(serde::Deserialize)]
struct TargetItem {
    root: PathBuf,
    path: PathBuf,
}

// Each item keeps its own root and failure. Only a cancelled or malformed
// request, or a reply over the frame budget, fails the batch as a whole.
fn target_paths(ctx: &Request, mut params: Value) -> Result<Value> {
    let items: Vec<TargetItem> =
        serde_json::from_value(params["items"].take()).map_err(|_| Error::invalid())?;
    if !(1..=MAX_TARGET_PATHS).contains(&items.len()) {
        return Err(Error::invalid());
    }
    let mut results = Vec::with_capacity(items.len());
    for TargetItem { root, path } in items {
        ctx.check()?;
        results.push(
            target_path(&root, &path).unwrap_or_else(|error| json!({"error":error.fields()})),
        );
    }
    Ok(json!({"results":results}))
}

#[cfg(all(unix, test))]
#[test]
fn target_batch_stops_when_cancelled() {
    let (ctx, _rx) = Request::test_channel();
    let params = json!({"items":[{"root":"/","path":"/"}]});
    let reply = run(&ctx, "fs.targetPaths", params.clone()).unwrap();
    assert_eq!(reply, json!({"results":[{"path":"/"}]}));
    ctx.cancel_for_test();
    let error = run(&ctx, "fs.targetPaths", params).unwrap_err();
    assert_eq!(error.code, "CANCELLED");
}

pub fn run(ctx: &Request, op: &str, params: Value) -> Result<Value> {
    if op == "fs.targetPaths" {
        return target_paths(ctx, params);
    }
    let root = Path::new(params["root"].as_str().ok_or_else(Error::invalid)?);
    let path = Path::new(params["path"].as_str().ok_or_else(Error::invalid)?);
    let flag = |key: &str| match params.get(key) {
        None => Ok(false),
        Some(v) => v.as_bool().ok_or_else(Error::invalid),
    };
    match op {
        "fs.path" => {
            let path = match params["mode"].as_str() {
                Some("realpath") => paths::existing(root, path)?,
                Some("targetPath") => return target_path(root, path),
                Some("resourcePath") => {
                    return Ok(json!({"path":paths::key(&paths::target(root,path)?)?}));
                }
                _ => return Err(Error::invalid()),
            };
            Ok(json!({"path":paths::text(&path)?}))
        }
        "fs.stat" => stat(root, path, flag("noFollow")?),
        "fs.pathStat" => path_stat(ctx, root, path, params["mode"].as_str()),
        "fs.mkdir" => {
            let target = paths::target(root, path)?;
            let recursive = flag("recursive")?;
            if let Some(value) = params.get("parentIdentity") {
                if recursive {
                    return Err(Error::invalid());
                }
                let parent: Identity =
                    serde_json::from_value(value.clone()).map_err(|_| Error::invalid())?;
                parent.check_child(root, path, &target)?;
                ctx.check()?;
                fs::create_dir(&target)?;
                let child = Identity::directory(&target)?;
                parent.check_child(root, path, &paths::existing(root, path)?)?;
                return Ok(json!({"path":paths::text(&target)?, "identity":child}));
            }
            if recursive {
                let base = paths::canonical_root(root)?;
                let mut current = base.clone();
                for name in target.strip_prefix(&base).map_err(|_| Error::invalid())? {
                    ctx.check()?;
                    current.push(name);
                    match fs::create_dir(&current) {
                        Ok(()) => (),
                        Err(e)
                            if e.kind() == std::io::ErrorKind::AlreadyExists
                                && current.is_dir() => {}
                        Err(e) => return Err(e.into()),
                    }
                    if paths::existing(root, &current)? != current {
                        return Err(Error::constraint("Directory changed"));
                    }
                }
            } else {
                ctx.check()?;
                fs::create_dir(target)?;
            }
            Ok(json!({}))
        }
        "fs.readdir" => {
            let expected = params
                .get("expectedDeviceInode")
                .map(|value| serde_json::from_value(value.clone()).map_err(|_| Error::invalid()))
                .transpose()?;
            let dir = paths::existing(root, path)?;
            if expected.is_some()
                && (path != root || paths::normalized(&dir) != paths::normalized(path))
            {
                return Err(Error::constraint("Directory changed"));
            }
            list(ctx, &dir, expected.as_ref())
        }
        "fs.read" => crate::read_file::run(ctx, params),
        _ => Err(Error::invalid()),
    }
}
