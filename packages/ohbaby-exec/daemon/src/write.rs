use crate::fs::{Identity, Version, opened_version, version};
use crate::{Error, Request, Result, paths};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::fs::{self, File, OpenOptions, TryLockError};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use tempfile::{Builder, NamedTempFile};
use tokio::sync::mpsc;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Upload {
    root: PathBuf,
    path: PathBuf,
    previous: Option<Version>,
    parent_identity: Option<Identity>,
    size_bytes: u64,
    mode: Option<u32>,
}

pub fn run(ctx: &Request, params: Value, chunks: mpsc::Receiver<Vec<u8>>) -> Result<Value> {
    // An explicit malformed identity must not select the legacy write path.
    if params.get("parentIdentity").is_some_and(Value::is_null) {
        return Err(Error::invalid());
    }
    let upload: Upload = serde_json::from_value(params).map_err(|_| Error::invalid())?;
    ctx.check()?;
    let target = paths::target(&upload.root, &upload.path)?;
    let mut temp = upload.stage(&target)?;
    let Some(parent) = &upload.parent_identity else {
        return upload.receive(ctx, &target, temp, chunks);
    };
    // NamedTempFile normally unlinks by name on drop. After a parent swap
    // that name may belong to a different directory and a different file.
    temp.disable_cleanup(true);
    let path = temp.path().to_owned();
    let unconfirmed = || {
        Error::new(
            "STAGE_CLEANUP_UNCONFIRMED",
            "Upload stopped. Temporary file cleanup could not be confirmed.",
        )
    };
    let id = opened_version(temp.as_file()).map_err(|_| unconfirmed())?;
    upload.receive(ctx, &target, temp, chunks).map_err(|error| {
        if Identity::directory(&upload.root).is_ok_and(|dir| &dir == parent)
            && inspect(&path).is_ok_and(|v| v[..2] == id[..2])
            && fs::remove_file(&path).is_ok()
        {
            error
        } else {
            unconfirmed()
        }
    })
}

fn conflict() -> Error {
    Error::new("VERSION_CONFLICT", "Write target changed before commit")
}

impl Upload {
    fn stage(&self, target: &Path) -> Result<NamedTempFile> {
        // mkdir is a separate authorized request. Never recreate a missing root.
        let parent = target.parent().ok_or_else(Error::invalid)?;
        let parent = paths::existing(&self.root, parent)?;
        if let Some(expected) = &self.parent_identity {
            expected.check_child(&self.root, &self.path, target)?;
            if let Some(previous) = &self.previous {
                if &inspect(target)? != previous {
                    return Err(conflict());
                }
            } else if target.try_exists()? {
                return Err(conflict());
            }
        }
        let mut builder = Builder::new();
        builder.prefix(".ohbaby-tmp-");
        #[cfg(unix)]
        if self.previous.is_none() && self.mode.is_none() {
            use std::os::unix::fs::PermissionsExt;
            // Match open("wx") for new files, including the account's umask.
            builder.permissions(fs::Permissions::from_mode(0o666));
        }
        Ok(builder.tempfile_in(parent)?)
    }

    fn receive(
        &self,
        ctx: &Request,
        target: &Path,
        mut temp: NamedTempFile,
        mut chunks: mpsc::Receiver<Vec<u8>>,
    ) -> Result<Value> {
        let mut written = 0;
        while written < self.size_bytes {
            ctx.check()?;
            let block = chunks.blocking_recv().ok_or_else(Error::cancelled)?;
            ctx.check()?;
            let n = block.len() as u64;
            if n == 0 || n > self.size_bytes - written {
                return Err(Error::invalid());
            }
            temp.write_all(&block)?;
            written += n;
            if written < self.size_bytes {
                ctx.progress(written)?;
            }
        }
        ctx.check()?;
        let dir = account_home()?.join(".ohbaby/execute/commit-locks");
        self.publish(target, temp, &dir, || ctx.check())
    }

    fn publish(
        &self,
        target: &Path,
        mut temp: NamedTempFile,
        lock_dir: &Path,
        check: impl Fn() -> Result<()>,
    ) -> Result<Value> {
        temp.flush()?;
        let id = opened_version(temp.as_file())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = if self.previous.is_some() {
                let mode = target_metadata(target)?.permissions().mode();
                // A replacement may have a different owner or group. Never
                // silently discard special bits or copy them to a new inode.
                if mode & 0o7000 != 0 {
                    return Err(Error::new(
                        "UNSUPPORTED",
                        "Special file mode requires manual replacement",
                    ));
                }
                Some(mode)
            } else {
                self.mode
            };
            if let Some(mode) = mode {
                temp.as_file()
                    .set_permissions(fs::Permissions::from_mode(mode & 0o777))?;
            }
        }
        #[cfg(windows)]
        if self.previous.is_none() && self.mode.is_some_and(|mode| mode & 0o222 == 0) {
            return Err(Error::new(
                "UNSUPPORTED",
                "Read-only creation is unavailable",
            ));
        }

        // Surface deferred write errors before publishing, outside the lock.
        temp.as_file().sync_all()?;
        // Windows updates mtime on closing the last write handle.
        let temp = temp.into_temp_path();
        let lock = commit_lock(lock_dir, target, &check)?;
        check()?;
        let resolved = paths::target(&self.root, &self.path)?;
        if let Some(expected) = &self.parent_identity {
            expected.check_child(&self.root, &self.path, &resolved)?;
        }
        if resolved != target {
            return Err(conflict());
        }
        let staged = inspect(&temp)?;
        if id[..3] != staged[..3] || staged[2] != self.size_bytes.to_string() {
            return Err(conflict());
        }
        if let Some(expected) = &self.previous {
            if &inspect(target)? != expected {
                return Err(conflict());
            }
            check()?;
            temp.persist(target)
        } else {
            check()?;
            temp.persist_noclobber(target)
        }
        .map_err(|err| err.error)?;
        drop(lock);

        // The publish succeeded. ctime may change on rename. A later writer's
        // version must never be reported as ours, nor may cancellation undo it.
        if let Ok(current) = inspect(target)
            && current[..4] == staged[..4]
        {
            return Ok(json!({"sizeBytes":self.size_bytes, "version":current}));
        }
        Ok(json!({
            "sizeBytes":self.size_bytes,
            "version":staged,
            "metadataWarning":"Change committed, post-write metadata unavailable."
        }))
    }
}

fn target_metadata(path: &Path) -> Result<fs::Metadata> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_file() => Ok(meta),
        Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e.into()),
        _ => Err(conflict()),
    }
}

fn inspect(path: &Path) -> Result<Version> {
    version(path, &target_metadata(path)?)
}

// Lock a stable name, never the inode being replaced. Keep the file after
// unlock so two waiters cannot end up locking two different inodes.
fn commit_lock(dir: &Path, target: &Path, check: impl Fn() -> Result<()>) -> Result<File> {
    let key = Sha256::digest(paths::key(target)?.as_bytes());
    let mut directory = fs::DirBuilder::new();
    let mut options = OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
        directory.mode(0o700);
        options.mode(0o600).custom_flags(libc::O_NOFOLLOW);
    }
    directory.recursive(true).create(dir)?;
    let file = options
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(dir.join(format!("{key:x}.lock")))?;
    let start = Instant::now();
    loop {
        check()?;
        if start.elapsed() >= Duration::from_secs(1) {
            return Err(Error::new("BUSY", "Timed out waiting for file commit"));
        }
        match file.try_lock() {
            Ok(()) => return Ok(file),
            Err(TryLockError::Error(e)) => return Err(e.into()),
            Err(TryLockError::WouldBlock) => std::thread::sleep(Duration::from_millis(10)),
        }
    }
}

// Two host processes can use different HOME or OHBABY_HOME. Only the OS
// account, without any environment override, defines their shared lock root.
#[cfg(unix)]
pub(crate) fn account_home() -> Result<PathBuf> {
    use std::ffi::{CStr, OsStr};
    use std::os::unix::ffi::OsStrExt;
    let mut buf = vec![0u8; 16 * 1024];
    loop {
        let mut entry = std::mem::MaybeUninit::uninit();
        let mut result = std::ptr::null_mut();
        // getpwuid_r fills entry and points its string fields into buf.
        // Copy the path out while the buffer and entry are both alive.
        unsafe {
            let status = libc::getpwuid_r(
                libc::geteuid(),
                entry.as_mut_ptr(),
                buf.as_mut_ptr().cast(),
                buf.len(),
                &mut result,
            );
            if status == libc::ERANGE && buf.len() < 1024 * 1024 {
                buf.resize(buf.len() * 2, 0);
                continue;
            }
            if status == 0 && !result.is_null() && !(*result).pw_dir.is_null() {
                let home = CStr::from_ptr((*result).pw_dir);
                let home = PathBuf::from(OsStr::from_bytes(home.to_bytes()));
                if home.is_absolute() {
                    return Ok(home);
                }
            }
        }
        return Err(Error::new("EACCES", "Cannot determine account home"));
    }
}

#[cfg(windows)]
pub(crate) fn account_home() -> Result<PathBuf> {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt;
    use std::ptr::null_mut;
    use windows_sys::Win32::System::Com::CoTaskMemFree;
    use windows_sys::Win32::UI::Shell::{FOLDERID_Profile, SHGetKnownFolderPath};
    let mut ptr = null_mut();
    // The shell allocates the returned NUL-terminated string. Release it
    // even when the query fails.
    let mut home = PathBuf::new();
    unsafe {
        if SHGetKnownFolderPath(&FOLDERID_Profile, 0, null_mut(), &mut ptr) >= 0 && !ptr.is_null() {
            let mut n = 0;
            while *ptr.add(n) != 0 {
                n += 1;
            }
            home = OsString::from_wide(std::slice::from_raw_parts(ptr, n)).into();
        }
        CoTaskMemFree(ptr.cast());
    }
    if home.is_absolute() {
        Ok(home)
    } else {
        Err(Error::new("EACCES", "Cannot determine account home"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;
    use tempfile::tempdir;

    fn upload(root: &Path, path: &Path) -> Upload {
        Upload {
            root: root.to_owned(),
            path: path.to_owned(),
            size_bytes: 3,
            mode: Some(0o640),
            previous: None,
            parent_identity: None,
        }
    }

    fn write(upload: &Upload, locks: &Path) -> Result<Value> {
        let target = paths::target(&upload.root, &upload.path)?;
        let mut tmp = upload.stage(&target)?;
        tmp.write_all(b"new")?;
        upload.publish(&target, tmp, locks, || Ok(()))
    }

    #[test]
    fn exclusive_create_and_version_checked_replace() {
        let dir = tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let target = root.join("file");
        let locks = root.join("locks");
        let mut input = upload(&root, &target);
        let created = write(&input, &locks).unwrap();
        assert_eq!(created["version"], json!(inspect(&target).unwrap()));
        assert_eq!(write(&input, &locks).unwrap_err().code, "EEXIST");
        input.previous = Some(inspect(&target).unwrap());
        input.mode = Some(0o600);
        let replaced = write(&input, &locks).unwrap();
        assert_eq!(replaced["version"], json!(inspect(&target).unwrap()));
        assert_eq!(write(&input, &locks).unwrap_err().code, "VERSION_CONFLICT");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&target).unwrap().permissions().mode() & 0o777,
                0o640
            );
        }
        fs::remove_file(&target).unwrap();
        assert_eq!(write(&input, &locks).unwrap_err().code, "VERSION_CONFLICT");
        assert_eq!(fs::read_dir(&root).unwrap().count(), 1);
    }

    #[test]
    fn bound_upload_checks_parent_target_and_previous_before_staging() {
        let dir = tempdir().unwrap();
        let base = dir.path().canonicalize().unwrap();
        let root = base.join("parent");
        let target = root.join("file");
        let locks = base.join("locks");
        fs::create_dir(&root).unwrap();
        let mut input = upload(&root, &target);
        input.parent_identity = Some(Identity::directory(&root).unwrap());
        write(&input, &locks).unwrap();
        assert_eq!(input.stage(&target).unwrap_err().code, "VERSION_CONFLICT");
        input.previous = Some(inspect(&target).unwrap());
        write(&input, &locks).unwrap();
        assert_eq!(input.stage(&target).unwrap_err().code, "VERSION_CONFLICT");
        let nested = root.join("nested");
        fs::create_dir(&nested).unwrap();
        input.path = nested.join("file");
        assert_eq!(input.stage(&input.path).unwrap_err().code, "EINVAL");
        #[cfg(unix)]
        {
            input.path = root.join("alias");
            std::os::unix::fs::symlink(&target, &input.path).unwrap();
            input.previous = Some(inspect(&target).unwrap());
            assert_eq!(input.stage(&target).unwrap_err().code, "VERSION_CONFLICT");
        }

        // Keep the same file inode under a new directory of the same name.
        let old = base.join("old");
        fs::rename(&root, &old).unwrap();
        fs::create_dir(&root).unwrap();
        fs::rename(old.join("file"), &target).unwrap();
        let mut params = json!({"root":root,"path":target,"previous":inspect(&target).unwrap(),
            "parentIdentity":input.parent_identity,"sizeBytes":3});
        let rejected = |params| {
            let (ctx, _out) = Request::test_channel();
            let (_, rx) = mpsc::channel(1);
            run(&ctx, params, rx).unwrap_err().code
        };
        assert_eq!(rejected(params.clone()), "VERSION_CONFLICT");
        params["parentIdentity"] = Value::Null;
        assert_eq!(rejected(params), "EINVAL");
        assert_eq!(fs::read(&target).unwrap(), b"new");
    }

    #[test]
    fn bound_publish_checks_parent_under_lock_even_if_stage_moves_with_it() {
        let dir = tempdir().unwrap();
        let base = dir.path().canonicalize().unwrap();
        let root = base.join("parent");
        let old = base.join("old");
        let target = root.join("file");
        fs::create_dir(&root).unwrap();
        let mut input = upload(&root, &target);
        input.parent_identity = Some(Identity::directory(&root).unwrap());
        let mut tmp = input.stage(&target).unwrap();
        tmp.write_all(b"new").unwrap();
        let name = tmp.path().file_name().unwrap().to_owned();
        let once = Cell::new(false);
        let result = input.publish(&target, tmp, &base.join("locks"), || {
            // First check precedes try_lock, second is inside the lock.
            if once.replace(true) && !old.exists() {
                fs::rename(&root, &old)?;
                fs::create_dir(&root)?;
                fs::rename(old.join(&name), root.join(&name))?;
            }
            Ok(())
        });
        assert_eq!(result.unwrap_err().code, "VERSION_CONFLICT");
        assert!(!target.exists());
        assert!(!old.join("file").exists());
    }

    #[cfg(unix)]
    #[test]
    fn cancelled_bound_upload_does_not_unlink_a_substitute_on_cleanup() {
        let dir = tempdir().unwrap();
        let base = dir.path().canonicalize().unwrap();
        let root = base.join("parent");
        let old = base.join("old");
        fs::create_dir(&root).unwrap();
        let params = json!({"root":root,"path":root.join("file"), "sizeBytes":3,
            "parentIdentity":Identity::directory(&root).unwrap()});
        let (ctx, mut out) = Request::test_channel();
        let (tx, rx) = mpsc::channel(1);
        tx.blocking_send(vec![1]).unwrap();
        std::thread::scope(|scope| {
            let worker = scope.spawn(move || run(&ctx, params, rx));
            out.blocking_recv().unwrap();
            let name = root
                .read_dir()
                .unwrap()
                .next()
                .unwrap()
                .unwrap()
                .file_name();
            fs::rename(&root, &old).unwrap();
            fs::create_dir(&root).unwrap();
            let substitute = root.join(&name);
            fs::write(&substitute, b"unrelated").unwrap();
            drop(tx);
            let error = worker.join().unwrap().unwrap_err();
            assert_eq!(fs::read(&substitute).unwrap(), b"unrelated");
            assert_eq!(fs::read(old.join(name)).unwrap(), [1]);
            assert_eq!(error.code, "STAGE_CLEANUP_UNCONFIRMED");
        });
    }

    #[cfg(unix)]
    #[test]
    fn special_mode_is_neither_copied_nor_silently_removed() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let target = root.join("file");
        fs::write(&target, "old").unwrap();
        fs::set_permissions(&target, fs::Permissions::from_mode(0o2755)).unwrap();
        let mut input = upload(&root, &target);
        input.previous = Some(inspect(&target).unwrap());
        assert_eq!(
            write(&input, &root.join("locks")).unwrap_err().code,
            "UNSUPPORTED"
        );
        assert_eq!(fs::read(&target).unwrap(), b"old");
        assert_eq!(
            fs::metadata(&target).unwrap().permissions().mode() & 0o7777,
            0o2755
        );
    }

    #[test]
    fn cancel_while_locked_drops_stage_and_keeps_the_file() {
        let dir = tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let target = root.join("file");
        fs::write(&target, "old").unwrap();
        let locks = root.join("locks");
        let held = commit_lock(&locks, &target, || Ok(())).unwrap();
        let mut input = upload(&root, &target);
        input.previous = Some(inspect(&target).unwrap());
        let mut tmp = input.stage(&target).unwrap();
        tmp.write_all(b"new").unwrap();
        let tmp_path = tmp.path().to_owned();
        let once = Cell::new(false);
        let result = input.publish(&target, tmp, &locks, || {
            if once.replace(true) {
                Err(Error::cancelled())
            } else {
                Ok(())
            }
        });
        assert_eq!(result.unwrap_err().code, "CANCELLED");
        assert!(!tmp_path.exists());
        assert_eq!(fs::read(&target).unwrap(), b"old");
        drop(held);
        write(&input, &locks).unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"new");
    }

    #[test]
    fn timed_out_writer_never_skips_the_lock() {
        let dir = tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let target = root.join("busy");
        let locks = root.join("locks");
        let lock = commit_lock(&locks, &target, || Ok(())).unwrap();
        // A different file can commit immediately while this name is locked.
        write(&upload(&root, &root.join("other")), &locks).unwrap();
        let result = write(&upload(&root, &target), &locks);
        assert_eq!(result.unwrap_err().code, "BUSY");
        assert!(!target.exists());
        drop(lock);
        write(&upload(&root, &target), &locks).unwrap();
    }

    #[test]
    fn interrupted_upload_acknowledges_only_written_bytes_and_drops_stage() {
        let dir = tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let path = root.join("file");
        for bound in [false, true] {
            let (ctx, mut output) = Request::test_channel();
            let (tx, rx) = mpsc::channel(1);
            tx.blocking_send(b"ab".to_vec()).unwrap();
            drop(tx);
            let mut params = json!({"root":root, "path":path, "sizeBytes":3});
            if bound {
                params["parentIdentity"] = json!(Identity::directory(&root).unwrap());
            }
            assert_eq!(run(&ctx, params, rx).unwrap_err().code, "CANCELLED");
            let frame = output.try_recv().unwrap();
            let message: Value = serde_json::from_slice(&frame[4..]).unwrap();
            assert_eq!(message["kind"], "writeProgress");
            assert_eq!(message["data"]["writtenBytes"], 2);
            assert_eq!(fs::read_dir(&root).unwrap().count(), 0);
        }
    }

    #[cfg(unix)]
    #[test]
    fn path_redirected_during_upload_does_not_replace_either_target() {
        use std::os::unix::fs::symlink;
        let dir = tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let target = root.join("first");
        let other = root.join("second");
        let alias = root.join("link");
        fs::write(&target, "first").unwrap();
        fs::write(&other, "second").unwrap();
        symlink(&target, &alias).unwrap();
        let mut input = upload(&root, &alias);
        input.previous = Some(inspect(&target).unwrap());
        let mut tmp = input.stage(&target).unwrap();
        tmp.write_all(b"new").unwrap();
        fs::remove_file(&alias).unwrap();
        symlink(&other, &alias).unwrap();
        let error = input
            .publish(&target, tmp, &root.join("locks"), || Ok(()))
            .unwrap_err();
        assert_eq!(error.code, "VERSION_CONFLICT");
        assert_eq!(fs::read(target).unwrap(), b"first");
        assert_eq!(fs::read(other).unwrap(), b"second");
    }

    #[test]
    fn concurrent_commits_of_one_version_have_a_single_winner() {
        let dir = tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let target = root.join("file");
        let locks = root.join("locks");
        fs::write(&target, "old").unwrap();
        let mut input = upload(&root, &target);
        input.previous = Some(inspect(&target).unwrap());
        let ready = std::sync::Barrier::new(2);
        let apply = || {
            let mut tmp = input.stage(&target).unwrap();
            tmp.write_all(b"new").unwrap();
            ready.wait();
            input.publish(&target, tmp, &locks, || Ok(()))
        };
        std::thread::scope(|s| {
            let first = s.spawn(apply);
            let second = s.spawn(apply);
            let results = [first.join().unwrap(), second.join().unwrap()];
            assert_eq!(results.iter().filter(|r| r.is_ok()).count(), 1);
            assert_eq!(
                results.into_iter().find_map(Result::err).unwrap().code,
                "VERSION_CONFLICT"
            );
        });
    }
}
