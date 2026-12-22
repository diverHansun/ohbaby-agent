//! Local installation operations run before supervision and Tokio.
mod identity;

use std::env;
use std::fs::{self, File};
use std::io::{self, Result};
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
            || env::current_exe()?.canonicalize()? != path.canonicalize()?
        {
            return Err(invalid());
        }
        identity::executable(&File::open(path)?)
    }
}

pub fn run(execute: fn() -> Result<()>) -> Result<()> {
    let args = env::args_os().skip(1).collect::<Vec<_>>();
    if args.is_empty() {
        return execute();
    }
    let [mode, root, id] = args.as_slice() else {
        return Err(invalid());
    };
    let root = Path::new(root);
    let id = id.to_str().filter(|id| hex(id, 32)).ok_or_else(invalid)?;
    if mode != "--managed" || !root.is_absolute() || !present(&root.join("locks"), true)? {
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
    execute()
}
