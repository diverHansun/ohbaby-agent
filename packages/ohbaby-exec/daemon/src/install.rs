//! Local installation operations run before supervision and Tokio.
mod identity;
mod record;

use record::{Entry, Transaction};
use serde::{Deserialize, Serialize};

use std::env;
use std::fs::{self, File, TryLockError};
use std::io::{self, Read, Result};
use std::path::{Path, PathBuf};

const PROGRAM: &str = if cfg!(windows) {
    "ohbaby-exec.exe"
} else {
    "ohbaby-exec"
};

fn invalid() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "Invalid executor installation")
}

fn hex(value: &str, size: usize) -> bool {
    value.len() == size
        && value
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}

// Reject links within the installation, including Windows directory junctions.
fn present(path: &Path, directory: bool) -> Result<bool> {
    let meta = match fs::symlink_metadata(path) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(false),
        result => result?,
    };
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(invalid());
        }
    }
    if (directory && meta.is_dir()) || (!directory && meta.is_file()) {
        Ok(true)
    } else {
        Err(invalid())
    }
}

fn decode<T: serde::de::DeserializeOwned>(input: impl Read, limit: u64) -> Result<T> {
    let mut bytes = Vec::new();
    input.take(limit + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > limit {
        return Err(invalid());
    }
    // Serde can decode a positional array as a struct. Require named objects,
    // then deserialize the original bytes so duplicate fields still fail.
    let shape: serde_json::Value = serde_json::from_slice(&bytes)?;
    if !shape.is_object()
        || ["current", "previous", "candidate"]
            .iter()
            .any(|key| shape[key].is_array())
    {
        return Err(invalid());
    }
    drop(shape);
    Ok(serde_json::from_slice(&bytes)?)
}

fn exclusive(file: File, path: &Path) -> Result<Option<File>> {
    match file.try_lock() {
        Ok(()) => {
            identity::lock(&file, path)?;
            Ok(Some(file))
        }
        Err(TryLockError::WouldBlock) => Ok(None),
        Err(TryLockError::Error(e)) => Err(e),
    }
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
enum Action {
    Publish {
        // Every nullable field must be explicitly supplied. Omission must
        // never be interpreted as "observed no current/previous copy".
        #[serde(deserialize_with = "Option::deserialize")]
        current: Option<String>,
        #[serde(deserialize_with = "Option::deserialize")]
        previous: Option<String>,
        candidate: Entry,
        #[serde(deserialize_with = "Option::deserialize")]
        keep: Option<String>,
    },
    Collect {
        id: String,
    },
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
enum Status {
    Ok,
    Changed,
    Busy,
}

struct Replica<'a> {
    root: &'a Path,
    id: &'a str,
}

impl Replica<'_> {
    fn directory(&self) -> PathBuf {
        self.root.join("copies").join(self.id)
    }

    fn lock_path(&self) -> PathBuf {
        self.root.join("locks").join(format!("{}.lock", self.id))
    }

    fn verify(&self, usage: &File) -> Result<()> {
        identity::lock(usage, &self.lock_path())?;
        let dir = self.directory();
        let path = dir.join(PROGRAM);
        if !present(&self.root.join("copies"), true)?
            || !present(&dir, true)?
            || !present(&path, false)?
            || (!cfg!(windows) && env::current_exe()?.canonicalize()? != path.canonicalize()?)
        {
            return Err(invalid());
        }
        identity::executable(&File::open(path)?)
    }

    fn transaction(&self, usage: &File) -> Result<Option<Transaction>> {
        let Some(tx) = Transaction::begin(self.root)? else {
            return Ok(None);
        };
        self.verify(usage)?;
        Ok(Some(tx))
    }

    fn register_fallback(&self, usage: &File) -> Result<()> {
        let Some(mut tx) = self.transaction(usage)? else {
            // The host can retry this private copy only before this process
            // has attempted registration or begun the execution protocol.
            std::process::exit(46);
        };
        tx.record.pending_cleanup.push(self.id.into());
        // Validation rejects duplicate ids, including current and previous.
        tx.commit()
    }

    fn collect(&self, usage: &File, id: &str) -> Result<Status> {
        if !hex(id, 32) || id == self.id {
            return Err(invalid());
        }
        let Some(mut tx) = self.transaction(usage)? else {
            return Ok(Status::Busy);
        };
        // A valid record never lists the current or previous id as pending.
        if !tx.record.pending_cleanup.iter().any(|item| item == id) {
            return Ok(Status::Changed);
        }

        let target = Replica {
            root: self.root,
            id,
        };
        let original = target.directory();
        let retired = self.root.join("copies").join(format!(".deleting-{id}"));
        let path = target.lock_path();
        if present(&path, false)? {
            // Shared users may themselves be trying to register a fallback.
            // Never wait for them under the installation lock.
            let Some(guard) = exclusive(File::open(&path)?, &path)? else {
                return Ok(Status::Busy);
            };
            if present(&original, true)? {
                if present(&retired, true)? {
                    return Err(invalid());
                }
                fs::rename(&original, &retired)?;
            }
            drop(tx);

            // A failed delete or interrupted collector leaves the registration
            // and the lock in place. Never recursively delete unknown files.
            if present(&retired, true)? {
                let file = retired.join(PROGRAM);
                if present(&file, false)? {
                    fs::remove_file(file)?;
                }
                fs::remove_dir(&retired)?;
            }

            let Some(latest) = self.transaction(usage)? else {
                return Ok(Status::Busy);
            };
            tx = latest;
            if !tx.record.pending_cleanup.iter().any(|item| item == id) {
                return Ok(Status::Changed);
            }
            if present(&original, true)? || present(&retired, true)? {
                return Err(invalid());
            }
            identity::lock(&guard, &path)?;
            drop(guard);
            fs::remove_file(&path)?;
        } else if present(&original, true)? || present(&retired, true)? {
            // Without an existing lock we cannot establish non-use.
            return Err(invalid());
        }
        // Also handles an interruption after unlinking the lock.
        tx.record.pending_cleanup.retain(|item| item != id);
        tx.commit()?;
        Ok(Status::Ok)
    }

    fn maintain(&self, usage: &File, action: Action) -> Result<Status> {
        match action {
            Action::Collect { id } => {
                // Windows may still deny renaming an image directory just after
                // its last process exits. Drop both locks before each delay and
                // recheck the record and identities on the next attempt.
                #[cfg(windows)]
                for ms in [10, 30, 60] {
                    use windows_sys::Win32::Foundation::{
                        ERROR_ACCESS_DENIED, ERROR_SHARING_VIOLATION,
                    };
                    match self.collect(usage, &id) {
                        Err(e)
                            if matches!(
                                e.raw_os_error().map(|n| n as u32),
                                Some(ERROR_ACCESS_DENIED | ERROR_SHARING_VIOLATION)
                            ) =>
                        {
                            std::thread::sleep(std::time::Duration::from_millis(ms));
                        }
                        result => return result,
                    }
                }
                self.collect(usage, &id)
            }
            Action::Publish {
                current,
                previous,
                candidate,
                keep,
            } => {
                if candidate.id != self.id
                    || candidate.version != env!("CARGO_PKG_VERSION")
                    || [&current, &previous, &keep]
                        .into_iter()
                        .flatten()
                        .any(|id| !hex(id, 32))
                {
                    return Err(invalid());
                }
                let Some(mut tx) = self.transaction(usage)? else {
                    return Ok(Status::Busy);
                };
                let record = &mut tx.record;
                if record.current.as_ref().map(|c| &c.id) != current.as_ref()
                    || record.previous.as_ref().map(|c| &c.id) != previous.as_ref()
                {
                    return Ok(Status::Changed);
                }
                if keep.is_some() && keep != current && keep != previous
                    || current.as_deref() == Some(self.id)
                    || previous.as_deref() == Some(self.id)
                {
                    return Err(invalid());
                }
                for old in [record.current.replace(candidate), record.previous.take()]
                    .into_iter()
                    .flatten()
                {
                    if Some(&old.id) == keep.as_ref() {
                        record.previous = Some(old);
                    } else {
                        record.pending_cleanup.push(old.id);
                    }
                }
                tx.commit()?;
                Ok(Status::Ok)
            }
        }
    }
}

pub fn run(execute: fn(Option<&Path>) -> Result<()>) -> Result<()> {
    let args = env::args_os().skip(1).collect::<Vec<_>>();
    if args.is_empty() {
        return execute(None);
    }
    let (mode, root, id, fallback) = match args.as_slice() {
        [mode, root, id] if mode == "--managed" || mode == "--maintain" => (mode, root, id, false),
        [mode, root, id, flag] if mode == "--managed" && flag == "--fallback" => {
            (mode, root, id, true)
        }
        _ => return Err(invalid()),
    };
    let root = Path::new(root);
    let id = id.to_str().filter(|id| hex(id, 32)).ok_or_else(invalid)?;
    if !root.is_absolute() || !present(&root.join("locks"), true)? {
        return Err(invalid());
    }
    let copy = Replica { root, id };
    let path = copy.lock_path();
    if !present(&path, false)? {
        return Err(invalid());
    }
    // The host creates this file exactly once. Never reopen a retired id by
    // creating a lock. File::open is close-on-exec, but survives fork. Neither
    // side may explicitly unlock the shared open file description on Linux.
    let usage = File::open(&path)?;
    usage.lock_shared()?;
    copy.verify(&usage)?;
    if mode == "--maintain" {
        let action = decode(io::stdin().lock(), 64 * 1024)?;
        let status = copy.maintain(&usage, action)?;
        println!("{}", serde_json::json!({ "status": status }));
        return Ok(());
    }
    if fallback {
        copy.register_fallback(&usage)?;
    }
    execute(root.parent())
}
