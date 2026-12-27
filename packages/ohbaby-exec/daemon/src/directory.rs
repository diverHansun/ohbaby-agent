//! Traverse relative to an already verified directory. A pathname may be moved
//! and put back while a request is in flight, including during ignore loading.
use crate::{Request, Result, fs::Identity};
pub use rustix::fs::FileType;
use rustix::fs::{AtFlags, Dir, Mode, OFlags, openat, statat};
use std::{
    ffi::{OsStr, OsString},
    fs::File,
    io,
    os::unix::{
        ffi::OsStrExt,
        fs::{MetadataExt, OpenOptionsExt},
    },
    path::Path,
};

pub type ReadIdentity = Identity;
#[derive(Clone, Copy)]
pub struct Listing;

pub fn open(path: &Path, expected: Option<&Identity>) -> Result<(File, Listing)> {
    let dir = File::options()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    if let Some(id) = expected {
        id.check(&dir)?;
    }
    Ok((dir, Listing))
}

pub struct Entry {
    pub name: OsString,
    pub kind: FileType,
    dev: u64,
    ino: u64,
}

impl Entry {
    pub fn at(dir: &File, name: &OsStr) -> io::Result<Self> {
        let stat = statat(dir, name, AtFlags::SYMLINK_NOFOLLOW).map_err(io::Error::from)?;
        Ok(Entry {
            name: name.to_owned(),
            kind: FileType::from_raw_mode(stat.st_mode),
            #[cfg(target_os = "macos")]
            dev: stat.st_dev as u64,
            #[cfg(not(target_os = "macos"))]
            dev: stat.st_dev,
            ino: stat.st_ino,
        })
    }

    pub fn open(&self, parent: &File) -> io::Result<File> {
        let mut flags = OFlags::RDONLY | OFlags::NONBLOCK | OFlags::CLOEXEC | OFlags::NOFOLLOW;
        if self.kind == FileType::Directory {
            flags |= OFlags::DIRECTORY;
        }
        let file = File::from(openat(parent, self.name.as_os_str(), flags, Mode::empty())?);
        let meta = file.metadata()?;
        if meta.dev() != self.dev || meta.ino() != self.ino || !(meta.is_file() || meta.is_dir()) {
            return Err(io::Error::other("Search entry changed"));
        }
        Ok(file)
    }
}

pub fn entries(
    ctx: &Request,
    dir: &File,
    _listing: Listing,
    mut visit: impl FnMut(&OsStr, FileType, Option<Entry>) -> Result<()>,
) -> Result<()> {
    // Each opened directory is enumerated once. A dup also works when the
    // account can read names but cannot reopen "." inside this directory.
    for item in Dir::new(dir.try_clone()?).map_err(io::Error::from)? {
        ctx.check()?;
        let entry = item.map_err(io::Error::from)?;
        let name = OsStr::from_bytes(entry.file_name().to_bytes());
        if name == "." || name == ".." {
            continue;
        }
        visit(name, entry.file_type(), None)?;
    }
    Ok(())
}

#[test]
fn keeps_the_open_directory_during_a_swap_and_never_follows_children() {
    use std::fs;
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("selected");
    let old = temp.path().join("old");
    fs::create_dir(&path).unwrap();
    fs::write(path.join("item"), "approved").unwrap();
    let (dir, listing) = open(&path, None).unwrap();
    let version = crate::fs::opened_version(&dir).unwrap();
    let id = Identity {
        dev: version[0].clone(),
        ino: version[1].clone(),
    };
    fs::rename(&path, &old).unwrap();
    fs::create_dir(&path).unwrap();
    fs::write(path.join("item"), "substitute").unwrap();
    assert!(open(&path, Some(&id)).is_err());
    let (ctx, _rx) = Request::test_channel();
    let mut seen = vec![];
    entries(&ctx, &dir, listing, |name, _, _| {
        let entry = Entry::at(&dir, name)?;
        seen.push(io::read_to_string(entry.open(&dir)?)?);
        fs::remove_file(old.join("item"))?;
        std::os::unix::fs::symlink(path.join("item"), old.join("item"))?;
        assert!(entry.open(&dir).is_err());
        Ok(())
    })
    .unwrap();
    fs::remove_dir_all(&path).unwrap();
    fs::rename(&old, &path).unwrap();
    assert_eq!(seen, ["approved"]);
}
